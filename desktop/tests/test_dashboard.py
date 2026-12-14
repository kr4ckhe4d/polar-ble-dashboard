import asyncio
import json
import time

from aiohttp.test_utils import TestClient, TestServer

from polarh10.dashboard.server import Dashboard


def test_dashboard_demo_streams_and_records(tmp_path):
    async def run():
        dash = Dashboard(demo=True, record_dir=tmp_path)
        async with TestClient(TestServer(dash.make_app())) as client:
            page = await client.get("/")
            assert page.status == 200 and "Polar H10" in await page.text()
            for asset in ("app.js", "ecg.js", "hrv.js", "charts.js", "style.css"):
                assert (await client.get(f"/static/{asset}")).status == 200

            ws = await client.ws_connect("/ws")
            hello = json.loads((await ws.receive()).data)
            assert hello["type"] == "hello"
            await ws.send_str(json.dumps({"cmd": "record", "on": True}))
            await ws.send_str(json.dumps({"cmd": "marker", "label": "test"}))

            seen, ecg_samples = set(), 0
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline and not {"hr", "ecg", "acc", "stats", "marker"} <= seen:
                msg = json.loads((await asyncio.wait_for(ws.receive(), 5)).data)
                seen.add(msg["type"])
                if msg["type"] == "ecg":
                    ecg_samples += len(msg["v"])
                    assert msg["fs"] == 130
                if msg["type"] == "acc":
                    assert all(len(s) == 3 for s in msg["v"])
            assert {"hr", "ecg", "acc", "stats", "marker"} <= seen, seen
            assert ecg_samples >= 73

            await ws.send_str(json.dumps({"cmd": "record", "on": False}))
            await asyncio.sleep(0.2)
            await ws.close()

        sessions = list(tmp_path.glob("session-*"))
        assert len(sessions) == 1
        files = {p.name: p.read_text().splitlines() for p in sessions[0].iterdir()}
        assert set(files) == {"hr.csv", "rr.csv", "ecg.csv", "acc.csv", "markers.csv"}
        assert len(files["ecg.csv"]) > 1 and files["markers.csv"][1].endswith(",test")

    asyncio.run(run())


# --------------------------------------------------------------------------
# Reconnect behaviour, with a fake strap in place of Bluetooth
# --------------------------------------------------------------------------

import types

import polarh10.device
import polarh10.dashboard.server as server


class FakeH10:
    """Stands in for PolarH10. ``plan`` says what each successive connection does."""

    plan = []
    made = []

    def __init__(self, device, disconnected=None):
        self.cb = disconnected
        self.is_connected = False
        self.behaviour = FakeH10.plan[min(len(FakeH10.made), len(FakeH10.plan) - 1)]
        self.connected_at = None
        self.disconnects = 0
        FakeH10.made.append(self)

    def _drop(self):
        if self.is_connected:
            self.is_connected = False
            self.cb()

    async def connect(self):
        self.is_connected = True
        self.connected_at = time.monotonic()

    async def device_info(self):
        if self.behaviour == "drop_during_setup":
            self._drop()
            raise RuntimeError("Service Discovery has not been performed yet")
        return {"firmware": "5.0.0"}

    async def battery_level(self):
        return 90

    async def supported_measurements(self):
        return [types.SimpleNamespace(name="ECG"), types.SimpleNamespace(name="ACC")]

    async def start_heart_rate(self, cb):
        pass

    async def start_ecg(self, cb, sample_rate):
        pass

    async def start_acc(self, cb, sample_rate, range_g):
        if self.behaviour == "drop_soon":
            asyncio.get_running_loop().call_later(0.05, self._drop)

    async def disconnect(self):
        self.disconnects += 1
        self.is_connected = False


def _fake_strap(monkeypatch, plan):
    FakeH10.plan, FakeH10.made = plan, []
    monkeypatch.setattr(polarh10.device, "PolarH10", FakeH10)

    async def find(self):
        return types.SimpleNamespace(name="Polar H10 FAKE0001", address="fake"), -50

    monkeypatch.setattr(Dashboard, "_find", find)
    monkeypatch.setattr(server, "RECONNECT_BASE_S", 0.05)
    monkeypatch.setattr(server, "RECONNECT_STEP_S", 0.1)
    monkeypatch.setattr(server, "RECONNECT_MAX_S", 1.0)
    monkeypatch.setattr(server, "STABLE_AFTER_S", 5.0)


async def _stop(dash, task):
    dash._stopping = True
    dash.want_connected = False
    dash.kick()
    await asyncio.wait_for(task, 2)


def test_reconnects_after_link_drops_during_setup(tmp_path, monkeypatch):
    _fake_strap(monkeypatch, ["drop_during_setup", "stay"])

    async def run():
        dash = Dashboard(record_dir=tmp_path)
        task = asyncio.ensure_future(dash.supervise())
        deadline = time.monotonic() + 3
        while not (dash.state == "connected" and len(FakeH10.made) == 2) and time.monotonic() < deadline:
            await asyncio.sleep(0.02)
        assert dash.state == "connected" and len(FakeH10.made) == 2
        errors = [e["msg"] for e in dash.events if e["level"] == "error"]
        assert len(errors) == 1 and "dropped the connection while streams were starting" in errors[0]
        assert "Service Discovery" not in errors[0]
        await _stop(dash, task)
        assert FakeH10.made[1].disconnects == 1  # disconnected cleanly on stop

    asyncio.run(run())


def test_backoff_grows_while_link_keeps_dropping(tmp_path, monkeypatch):
    _fake_strap(monkeypatch, ["drop_soon"])

    async def run():
        dash = Dashboard(record_dir=tmp_path)
        task = asyncio.ensure_future(dash.supervise())
        deadline = time.monotonic() + 4
        while len(FakeH10.made) < 5 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        await _stop(dash, task)
        starts = [h.connected_at for h in FakeH10.made[:5]]
        assert len(starts) == 5
        # each connection lives ~0.05 s, then waits 0.05, 0.15, 0.25, 0.35 s
        waits = [b - a - 0.05 for a, b in zip(starts, starts[1:])]
        expected = [0.05, 0.15, 0.25, 0.35]
        for got, want in zip(waits, expected):
            assert got >= want * 0.8, (waits, expected)
        assert waits == sorted(waits), waits
        drops = [e["msg"] for e in dash.events if e["msg"] == "Sensor disconnected"]
        assert len(drops) >= 4

    asyncio.run(run())
