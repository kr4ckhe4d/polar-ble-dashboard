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
