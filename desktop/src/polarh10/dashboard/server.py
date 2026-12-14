"""Live web dashboard for the Polar H10.

One process does everything: it keeps a Bluetooth link to the strap
(reconnecting if it drops), records to CSV on request, and pushes every
sample to any browser connected over a WebSocket. The page itself (in
``static/``) does the drawing and the HRV maths.
"""

from __future__ import annotations

import asyncio
import csv
import json
import logging
import time
import webbrowser
from collections import deque
from pathlib import Path
from typing import Any, Deque, Dict, List, Optional, Set, Tuple

from aiohttp import WSCloseCode, WSMsgType, web

from ..protocol import AccSample, EcgSample, HeartRate, MeasurementType

STATIC = Path(__file__).parent / "static"
log = logging.getLogger(__name__)

ACC_RATES = (25, 50, 100, 200)
ACC_RANGES = (2, 4, 8)
ECG_RATE = 130
# A link that stays up at least this long counts as a good session, so the
# reconnect back-off starts again from the shortest delay afterwards.
STABLE_AFTER_S = 30.0
# Wait before reconnect attempt n (0-based): base + n * step seconds, capped.
RECONNECT_BASE_S = 2.0
RECONNECT_STEP_S = 3.0
RECONNECT_MAX_S = 15.0


def now_ms() -> float:
    return time.time() * 1000.0


# --------------------------------------------------------------------------
# Browser fan-out
# --------------------------------------------------------------------------


class Client:
    """One browser tab. Messages queue per client so a slow tab can't stall the sensor."""

    def __init__(self, ws: web.WebSocketResponse):
        self.ws = ws
        self.queue: "asyncio.Queue[str]" = asyncio.Queue(maxsize=4000)
        self.dropped = 0

    def send(self, data: str) -> None:
        try:
            self.queue.put_nowait(data)
        except asyncio.QueueFull:
            self.dropped += 1

    async def pump(self) -> None:
        while True:
            data = await self.queue.get()
            await self.ws.send_str(data)


# --------------------------------------------------------------------------
# CSV recording
# --------------------------------------------------------------------------


class Recorder:
    HEADERS = {
        "hr": ["host_time", "bpm", "rr_ms", "contact"],
        "rr": ["host_time", "rr_ms"],
        "ecg": ["host_time", "sensor_ns", "microvolts"],
        "acc": ["host_time", "sensor_ns", "x_mg", "y_mg", "z_mg"],
        "markers": ["host_time", "label"],
    }

    def __init__(self, root: Path):
        self.root = root
        self.folder: Optional[Path] = None
        self.started: Optional[float] = None
        self._files: Dict[str, Any] = {}
        self._writers: Dict[str, Any] = {}
        self.rows: Dict[str, int] = {}

    @property
    def on(self) -> bool:
        return self.folder is not None

    def start(self) -> Path:
        if self.on:
            return self.folder  # type: ignore[return-value]
        folder = self.root / time.strftime("session-%Y%m%d-%H%M%S")
        folder.mkdir(parents=True, exist_ok=True)
        for kind, header in self.HEADERS.items():
            f = open(folder / f"{kind}.csv", "w", newline="")
            w = csv.writer(f)
            w.writerow(header)
            self._files[kind], self._writers[kind] = f, w
            self.rows[kind] = 0
        self.folder, self.started = folder, time.time()
        return folder

    def stop(self) -> Optional[Path]:
        folder = self.folder
        for f in self._files.values():
            f.close()
        self._files, self._writers, self.folder, self.started = {}, {}, None, None
        return folder

    def _write(self, kind: str, rows: List[list]) -> None:
        if self.on:
            self._writers[kind].writerows(rows)
            self.rows[kind] += len(rows)

    def hr(self, t: float, hr: HeartRate) -> None:
        host = f"{t / 1000:.3f}"
        self._write("hr", [[host, hr.bpm, " ".join(f"{r:.1f}" for r in hr.rr_ms), hr.contact]])
        self._write("rr", [[host, f"{r:.1f}"] for r in hr.rr_ms])

    def ecg(self, t: float, samples: List[EcgSample]) -> None:
        host = f"{t / 1000:.3f}"
        self._write("ecg", [[host, s.timestamp_ns, s.microvolts] for s in samples])

    def acc(self, t: float, samples: List[AccSample]) -> None:
        host = f"{t / 1000:.3f}"
        self._write("acc", [[host, s.timestamp_ns, s.x_mg, s.y_mg, s.z_mg] for s in samples])

    def marker(self, t: float, label: str) -> None:
        self._write("markers", [[f"{t / 1000:.3f}", label]])

    def flush(self) -> None:
        for f in self._files.values():
            f.flush()

    def info(self) -> Dict[str, Any]:
        return {
            "on": self.on,
            "folder": str(self.folder) if self.folder else None,
            "started": self.started,
            "rows": dict(self.rows) if self.on else {},
        }


# --------------------------------------------------------------------------
# The dashboard core
# --------------------------------------------------------------------------


class Dashboard:
    def __init__(
        self,
        target: Optional[str] = None,
        record_dir: Path = Path("recordings"),
        demo: bool = False,
        acc_rate: int = 200,
        acc_range: int = 8,
    ):
        self.target = target
        self.demo = demo
        self.acc_rate = acc_rate
        self.acc_range = acc_range
        self.recorder = Recorder(record_dir)
        self.clients: Set[Client] = set()
        self.hr_history: Deque[dict] = deque(maxlen=4 * 3600)  # ~4 h at 1 Hz
        self.events: Deque[dict] = deque(maxlen=300)
        self.markers: List[dict] = []
        self.state = "idle"
        self.device: Dict[str, Any] = {}
        self.want_connected = True
        self.started = time.time()
        self.connected_since: Optional[float] = None
        self.counts = {"ecg": 0, "acc": 0, "hr": 0, "ecg_frames": 0, "acc_frames": 0}
        self._rate_marks: Deque[Tuple[float, int, int]] = deque(maxlen=11)
        self._kick: Optional[asyncio.Event] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self.h10 = None  # PolarH10 while connected
        self._tasks: List[asyncio.Task] = []
        self._stopping = False

    # ---- messaging --------------------------------------------------------

    def broadcast(self, msg: dict) -> None:
        if not self.clients:
            return
        data = json.dumps(msg, separators=(",", ":"))
        for c in list(self.clients):
            c.send(data)

    def event(self, level: str, text: str) -> None:
        evt = {"type": "log", "t": now_ms(), "level": level, "msg": text}
        self.events.append(evt)
        self.broadcast(evt)
        getattr(log, "warning" if level == "warn" else level, log.info)(text)

    def status_msg(self) -> dict:
        return {
            "type": "status",
            "state": self.state,
            "demo": self.demo,
            "target": self.target,
            "want_connected": self.want_connected,
            "device": self.device,
            "connected_since": self.connected_since,
            "acc": {"rate": self.acc_rate, "range": self.acc_range},
            "ecg": {"rate": ECG_RATE},
            "recording": self.recorder.info(),
        }

    def set_state(self, state: str, **device: Any) -> None:
        self.state = state
        if device:
            self.device.update(device)
        self.broadcast(self.status_msg())

    def hello_msg(self) -> dict:
        return {
            "type": "hello",
            "server_time": now_ms(),
            "server_started": self.started * 1000,
            "status": self.status_msg(),
            "hr_history": list(self.hr_history),
            "events": list(self.events),
            "markers": self.markers,
        }

    # ---- sensor callbacks (shared by real sensor and demo) ----------------

    def on_hr(self, hr: HeartRate) -> None:
        t = now_ms()
        self.counts["hr"] += 1
        msg = {
            "type": "hr",
            "t": t,
            "bpm": hr.bpm,
            "rr": [round(r, 2) for r in hr.rr_ms],
            "contact": hr.contact,
        }
        self.hr_history.append(msg)
        self.broadcast(msg)
        self.recorder.hr(t, hr)

    def on_ecg(self, samples: List[EcgSample]) -> None:
        if not samples:
            return
        t = now_ms()
        self.counts["ecg"] += len(samples)
        self.counts["ecg_frames"] += 1
        self.broadcast(
            {
                "type": "ecg",
                "t": t,
                "ts": samples[-1].timestamp_ns / 1e6,
                "fs": ECG_RATE,
                "v": [s.microvolts for s in samples],
            }
        )
        self.recorder.ecg(t, samples)

    def on_acc(self, samples: List[AccSample]) -> None:
        if not samples:
            return
        t = now_ms()
        self.counts["acc"] += len(samples)
        self.counts["acc_frames"] += 1
        self.broadcast(
            {
                "type": "acc",
                "t": t,
                "ts": samples[-1].timestamp_ns / 1e6,
                "fs": self.acc_rate,
                "v": [[s.x_mg, s.y_mg, s.z_mg] for s in samples],
            }
        )
        self.recorder.acc(t, samples)

    # ---- commands from the browser ---------------------------------------

    def kick(self) -> None:
        """Wake the connection supervisor (safe from any thread)."""
        if self._loop and self._kick:
            self._loop.call_soon_threadsafe(self._kick.set)

    async def handle_command(self, msg: dict) -> None:
        cmd = msg.get("cmd")
        if cmd == "connect":
            new_target = (msg.get("device") or "").strip() or self.target
            if new_target != self.target and self.h10 is not None:
                self.event("info", f"Switching to {new_target}")
            self.target = new_target
            self.want_connected = True
            self.kick()
        elif cmd == "disconnect":
            self.want_connected = False
            self.kick()
        elif cmd == "scan":
            asyncio.ensure_future(self.scan())
        elif cmd == "record":
            if msg.get("on"):
                folder = self.recorder.start()
                self.event("info", f"Recording to {folder}")
            else:
                folder = self.recorder.stop()
                if folder:
                    self.event("info", f"Recording saved in {folder}")
            self.broadcast(self.status_msg())
        elif cmd == "marker":
            t = now_ms()
            label = str(msg.get("label") or f"Marker {len(self.markers) + 1}")[:80]
            marker = {"type": "marker", "t": t, "label": label}
            self.markers.append(marker)
            self.recorder.marker(t, label)
            self.broadcast(marker)
            self.event("info", f"Marker: {label}")
        elif cmd == "acc_settings":
            rate, rng = int(msg.get("rate", self.acc_rate)), int(msg.get("range", self.acc_range))
            if rate not in ACC_RATES or rng not in ACC_RANGES:
                self.event("warn", f"Unsupported ACC setting {rate} Hz / {rng} G")
                return
            self.acc_rate, self.acc_range = rate, rng
            await self.restart_acc()
            self.broadcast(self.status_msg())

    async def restart_acc(self) -> None:
        h10 = self.h10
        if h10 is None or self.demo:
            if self.demo:
                self.event("info", f"ACC set to {self.acc_rate} Hz, ±{self.acc_range} G")
            return
        try:
            await h10.stop(MeasurementType.ACC)
            await h10.start_acc(self.on_acc, sample_rate=self.acc_rate, range_g=self.acc_range)
            self.event("info", f"ACC restarted at {self.acc_rate} Hz, ±{self.acc_range} G")
        except Exception as exc:
            self.event("error", f"ACC restart failed: {exc}")

    async def scan(self) -> None:
        if self.demo:
            self.broadcast({"type": "scan", "devices": [{"name": "Polar H10 DEMO0001", "address": "demo", "rssi": -50}]})
            return
        from bleak import BleakScanner

        self.event("info", "Scanning for Polar devices…")
        try:
            found = await BleakScanner.discover(timeout=6.0, return_adv=True)
        except Exception as exc:
            self.event("error", f"Scan failed: {exc}")
            return
        devices = [
            {"name": d.name or adv.local_name, "address": d.address, "rssi": adv.rssi}
            for d, adv in found.values()
            if (d.name or adv.local_name or "").lower().startswith("polar")
        ]
        devices.sort(key=lambda d: -(d["rssi"] or -999))
        self.broadcast({"type": "scan", "devices": devices})
        self.event("info", f"Scan found {len(devices)} Polar device(s)")

    # ---- connection supervisor -------------------------------------------

    async def _wait_kick(self, timeout: Optional[float], also: Optional[asyncio.Event] = None) -> None:
        """Sleep until a browser command kicks us, ``also`` is set, or ``timeout`` passes."""
        assert self._kick is not None
        waiters = [asyncio.ensure_future(self._kick.wait())]
        if also is not None:
            waiters.append(asyncio.ensure_future(also.wait()))
        try:
            await asyncio.wait(waiters, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for w in waiters:
                w.cancel()
        self._kick.clear()

    async def _find(self) -> Tuple[Any, Optional[int]]:
        from bleak import BleakScanner

        ident = (self.target or "").strip().lower()
        rssi: Dict[str, int] = {}

        def match(d, adv) -> bool:
            name = (d.name or adv.local_name or "").lower()
            ok = (
                name.startswith("polar h10")
                if not ident
                else d.address.lower() == ident or (name.startswith("polar") and name.endswith(ident))
            )
            if ok:
                rssi["v"] = adv.rssi
            return ok

        device = await BleakScanner.find_device_by_filter(match, timeout=12.0)
        return device, rssi.get("v")

    async def supervise(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._kick = asyncio.Event()
        attempt = 0
        while not self._stopping:
            if not self.want_connected:
                self.set_state("disconnected")
                await self._wait_kick(None)
                continue
            try:
                if self.demo:
                    await self._run_demo()
                else:
                    await self._run_sensor()
                stable = (
                    self.connected_since is not None
                    and now_ms() - self.connected_since >= STABLE_AFTER_S * 1000
                )
                # a link that drops again within seconds is treated like a failure
                attempt = 0 if stable else attempt + 1
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                attempt += 1
                self.event("error", f"{type(exc).__name__}: {exc}")
            self.h10 = None
            self.connected_since = None
            if self.want_connected and not self._stopping:
                delay = min(RECONNECT_BASE_S + (attempt - 1) * RECONNECT_STEP_S, RECONNECT_MAX_S)
                delay = max(delay, RECONNECT_BASE_S)
                self.set_state("reconnecting")
                self.event("info", f"Reconnecting in {delay:g}s…")
                await self._wait_kick(delay)

    async def _run_sensor(self) -> None:
        from ..device import PolarH10

        self.set_state("scanning")
        self.event("info", f"Looking for {self.target or 'a Polar H10'}…")
        device, rssi = await self._find()
        if device is None:
            raise RuntimeError(
                "Sensor not found: wear the strap with wet electrodes and close other apps using it"
            )
        self.device = {"name": device.name, "address": device.address, "rssi": rssi}
        self.set_state("connecting")
        self.event("info", f"Connecting to {device.name} (RSSI {rssi} dBm)")
        # Set when this connection drops. It is separate from the command kick, so a
        # drop can't cut short the back-off delay before the next attempt.
        lost = asyncio.Event()
        loop = asyncio.get_running_loop()
        h10 = PolarH10(device, disconnected=lambda: loop.call_soon_threadsafe(lost.set))
        await h10.connect()
        connected_target = self.target
        try:
            try:
                info = await h10.device_info()
                battery = await h10.battery_level()
                features = [m.name for m in await h10.supported_measurements()]
                self.h10 = h10
                self.connected_since = now_ms()
                self.set_state("connected", info=info, battery=battery, features=features)
                self.event("info", f"Connected · firmware {info.get('firmware', '?')} · battery {battery}%")
                await h10.start_heart_rate(self.on_hr)
                await h10.start_ecg(self.on_ecg, sample_rate=ECG_RATE)
                await h10.start_acc(self.on_acc, sample_rate=self.acc_rate, range_g=self.acc_range)
            except Exception as exc:
                if h10.is_connected:
                    raise
                # Bleak's own message here ("Service Discovery has not been performed
                # yet" and similar) only means the link went away mid-setup.
                raise ConnectionError(
                    "the strap dropped the connection while streams were starting "
                    "(weak signal or out of range); will try again"
                ) from exc
            self.event("info", f"Streaming HR, ECG {ECG_RATE} Hz, ACC {self.acc_rate} Hz ±{self.acc_range} G")
            last_battery = time.monotonic()
            while (
                h10.is_connected
                and not lost.is_set()
                and self.want_connected
                and self.target == connected_target
            ):
                await self._wait_kick(5.0, also=lost)
                if h10.is_connected and time.monotonic() - last_battery > 60:
                    last_battery = time.monotonic()
                    try:
                        self.device["battery"] = await h10.battery_level()
                        self.broadcast(self.status_msg())
                    except Exception:
                        pass
            if lost.is_set() or not h10.is_connected:
                self.event("warn", "Sensor disconnected")
        finally:
            self.h10 = None
            if h10.is_connected:
                await h10.disconnect()
                self.event("info", "Disconnected")

    async def _run_demo(self) -> None:
        from .demo import DemoSensor

        self.device = {"name": "Polar H10 DEMO0001", "address": "demo", "rssi": -48}
        self.set_state("connecting")
        await asyncio.sleep(0.4)
        demo = DemoSensor(self)
        self.connected_since = now_ms()
        self.set_state(
            "connected",
            info={
                "manufacturer": "Polar Electro Oy (simulated)",
                "model": "H10",
                "serial": "DEMO0001",
                "firmware": "5.0.0",
                "hardware": "demo",
                "software": "demo",
            },
            battery=87,
            features=["ECG", "ACC"],
        )
        self.event("info", "Demo mode: streaming simulated data")
        task = asyncio.ensure_future(demo.run())
        try:
            while self.want_connected and not task.done():
                await self._wait_kick(1.0)
            if task.done() and not task.cancelled() and task.exception():
                raise task.exception()  # type: ignore[misc]
        finally:
            if not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    # ---- periodic stats ----------------------------------------------------

    async def stats_loop(self) -> None:
        while True:
            await asyncio.sleep(1.0)
            # average over the last ~10 s: H10 frames arrive in bursts
            nowm = time.monotonic()
            self._rate_marks.append((nowm, self.counts["ecg"], self.counts["acc"]))
            t, ecg0, acc0 = self._rate_marks[0]
            dt = nowm - t
            ecg_hz = (self.counts["ecg"] - ecg0) / dt if dt > 0 else 0.0
            acc_hz = (self.counts["acc"] - acc0) / dt if dt > 0 else 0.0
            self.recorder.flush()
            errors = len(self.h10.errors) if self.h10 is not None else 0
            self.broadcast(
                {
                    "type": "stats",
                    "t": now_ms(),
                    "ecg_hz": round(ecg_hz, 1),
                    "acc_hz": round(acc_hz, 1),
                    "counts": self.counts,
                    "parse_errors": errors,
                    "clients": len(self.clients),
                    "dropped": sum(c.dropped for c in self.clients),
                    "recording": self.recorder.info(),
                }
            )

    # ---- web app -----------------------------------------------------------

    async def ws_handler(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20)
        await ws.prepare(request)
        client = Client(ws)
        client.send(json.dumps(self.hello_msg(), separators=(",", ":")))
        self.clients.add(client)
        pump = asyncio.ensure_future(client.pump())
        try:
            async for msg in ws:
                if msg.type == WSMsgType.TEXT:
                    try:
                        await self.handle_command(json.loads(msg.data))
                    except Exception as exc:
                        self.event("error", f"Command failed: {exc}")
                elif msg.type == WSMsgType.ERROR:
                    break
        finally:
            self.clients.discard(client)
            pump.cancel()
        return ws

    async def index(self, _request: web.Request) -> web.FileResponse:
        return web.FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})

    def make_app(self) -> web.Application:
        app = web.Application()
        app.router.add_get("/", self.index)
        app.router.add_get("/ws", self.ws_handler)
        app.router.add_static("/static/", STATIC, append_version=False)

        async def on_startup(_app):
            self._tasks = [
                asyncio.ensure_future(self.supervise()),
                asyncio.ensure_future(self.stats_loop()),
            ]

        async def on_shutdown(_app):
            # Runs before aiohttp waits for open requests to finish. Browser tabs hold
            # their WebSocket open for good, so close them or shutdown stalls.
            self._stopping = True
            self.want_connected = False
            self.kick()
            for client in list(self.clients):
                await client.ws.close(code=WSCloseCode.GOING_AWAY, message=b"server shutting down")

        async def on_cleanup(_app):
            self._stopping = True
            self.want_connected = False
            self.kick()
            # let the supervisor stop the streams and disconnect the strap cleanly
            if self._tasks:
                await asyncio.wait(self._tasks[:1], timeout=5.0)
            for task in self._tasks:
                task.cancel()
            for task in self._tasks:
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            self.recorder.stop()

        app.on_startup.append(on_startup)
        app.on_shutdown.append(on_shutdown)
        app.on_cleanup.append(on_cleanup)
        return app


async def serve(
    host: str = "127.0.0.1",
    port: int = 8765,
    open_browser: bool = True,
    **kwargs: Any,
) -> None:
    dash = Dashboard(**kwargs)
    # A short grace period: on_shutdown closes the WebSockets, so nothing should need it.
    runner = web.AppRunner(dash.make_app(), shutdown_timeout=3.0)
    await runner.setup()
    site = web.TCPSite(runner, host, port)
    await site.start()
    url = f"http://{'localhost' if host in ('127.0.0.1', '0.0.0.0') else host}:{port}/"
    print(f"Dashboard running at {url}  (Ctrl+C to stop)")
    if open_browser:
        webbrowser.open(url)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()
