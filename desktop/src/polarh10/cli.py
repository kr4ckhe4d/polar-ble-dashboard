"""Command line tool: `polar-h10 scan | info | stream`."""

from __future__ import annotations

import argparse
import asyncio
import csv
import logging
import signal
import sys
import time
from pathlib import Path
from typing import List, Optional

from . import protocol as p
from .device import PolarH10, find_device, scan
from .protocol import AccSample, EcgSample, HeartRate, MeasurementType


async def cmd_scan(args) -> int:
    print(f"Scanning for {args.timeout:.0f}s ...")
    devices = await scan(timeout=args.timeout)
    if not devices:
        print("No Polar devices found. Wet the strap electrodes and wear it to wake the H10.")
        return 1
    for d in devices:
        print(f"  {d.name:<24} {d.address}")
    return 0


async def cmd_info(args) -> int:
    device = await find_device(args.device)
    async with PolarH10(device) as h10:
        print(f"{'Device:':<14}{device.name} ({h10.address})")
        for key, val in (await h10.device_info()).items():
            print(f"{key.capitalize() + ':':<14}{val}")
        print(f"{'Battery:':<14}{await h10.battery_level()}%")
        streams = await h10.supported_measurements()
        print(f"{'Streams:':<14}" + ", ".join(s.name for s in streams))
        for mtype in streams:
            if mtype in (MeasurementType.ECG, MeasurementType.ACC):
                settings = await h10.available_settings(mtype)
                print(f"  {mtype.name}: {p.describe_settings(settings)}")
    return 0


class CsvSink:
    def __init__(self, path: Path, header: List[str]):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(path, "w", newline="")
        self._writer = csv.writer(self._file)
        self._writer.writerow(header)
        self.path = path

    def write(self, rows) -> None:
        self._writer.writerows(rows)

    def flush(self) -> None:
        self._file.flush()

    def close(self) -> None:
        self._file.close()


async def cmd_stream(args) -> int:
    want_hr = args.hr or not (args.ecg or args.acc)
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:  # Windows
            pass

    sinks = {}
    if args.csv:
        out = Path(args.csv)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        if want_hr:
            sinks["hr"] = CsvSink(out / f"hr-{stamp}.csv", ["host_time", "bpm", "rr_ms", "contact"])
        if args.ecg:
            sinks["ecg"] = CsvSink(out / f"ecg-{stamp}.csv", ["host_time", "sensor_ns", "microvolts"])
        if args.acc:
            sinks["acc"] = CsvSink(out / f"acc-{stamp}.csv", ["host_time", "sensor_ns", "x_mg", "y_mg", "z_mg"])

    counts = {"ecg": 0, "acc": 0}
    last = {"hr": None, "ecg": None, "acc": None}

    def on_hr(hr: HeartRate) -> None:
        last["hr"] = hr
        if "hr" in sinks:
            rr = " ".join(f"{v:.1f}" for v in hr.rr_ms)
            sinks["hr"].write([[f"{time.time():.3f}", hr.bpm, rr, hr.contact]])

    def on_ecg(samples: List[EcgSample]) -> None:
        counts["ecg"] += len(samples)
        last["ecg"] = samples[-1]
        if "ecg" in sinks:
            now = f"{time.time():.3f}"
            sinks["ecg"].write([[now, s.timestamp_ns, s.microvolts] for s in samples])

    def on_acc(samples: List[AccSample]) -> None:
        counts["acc"] += len(samples)
        last["acc"] = samples[-1]
        if "acc" in sinks:
            now = f"{time.time():.3f}"
            sinks["acc"].write([[now, s.timestamp_ns, s.x_mg, s.y_mg, s.z_mg] for s in samples])

    device = await find_device(args.device)
    print(f"Connecting to {device.name} ...")
    try:
        async with PolarH10(device, disconnected=stop_event.set) as h10:
            print(f"Connected. Battery {await h10.battery_level()}%. Ctrl+C to stop.")
            if want_hr:
                await h10.start_heart_rate(on_hr)
            if args.ecg:
                await h10.start_ecg(on_ecg, sample_rate=args.ecg_rate)
            if args.acc:
                await h10.start_acc(on_acc, sample_rate=args.acc_rate, range_g=args.acc_range)

            started = time.monotonic()
            while not stop_event.is_set():
                try:
                    await asyncio.wait_for(stop_event.wait(), timeout=1.0)
                except asyncio.TimeoutError:
                    pass
                elapsed = time.monotonic() - started
                parts = [f"{elapsed:6.0f}s"]
                hr = last["hr"]
                if want_hr and hr:
                    rr = ",".join(f"{v:.0f}" for v in hr.rr_ms) or "-"
                    contact = {True: "", False: " (no contact)", None: ""}[hr.contact]
                    parts.append(f"HR {hr.bpm:3d} bpm  RR {rr} ms{contact}")
                if args.ecg and last["ecg"]:
                    parts.append(f"ECG {last['ecg'].microvolts:6d} uV ({counts['ecg'] / max(elapsed, 1e-9):.0f} Hz)")
                if args.acc and last["acc"]:
                    a = last["acc"]
                    parts.append(f"ACC {a.x_mg:5d},{a.y_mg:5d},{a.z_mg:5d} mG")
                print(" | ".join(parts), flush=True)
                for sink in sinks.values():
                    sink.flush()  # keep files current while recording
                if args.duration and elapsed >= args.duration:
                    break
            if not h10.is_connected:
                print("Sensor disconnected.")
    finally:
        for sink in sinks.values():
            sink.close()
            print(f"Saved {sink.path}")
    return 0


async def cmd_dashboard(args) -> int:
    from .dashboard.server import serve

    await serve(
        host=args.host,
        port=args.port,
        open_browser=not args.no_browser,
        target=args.device,
        record_dir=Path(args.record_dir),
        demo=args.demo,
        acc_rate=args.acc_rate,
        acc_range=args.acc_range,
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="polar-h10", description="Read a Polar H10 chest strap over Bluetooth LE."
    )
    parser.add_argument("-v", "--verbose", action="store_true", help="debug logging")
    sub = parser.add_subparsers(dest="command", required=True)

    s = sub.add_parser("scan", help="list nearby Polar devices")
    s.add_argument("--timeout", type=float, default=8.0)
    s.set_defaults(func=cmd_scan)

    dev_help = "BLE address, or the 8-char device ID printed on the sensor (default: first H10 found)"

    i = sub.add_parser("info", help="show device info, battery and supported stream settings")
    i.add_argument("-d", "--device", help=dev_help)
    i.set_defaults(func=cmd_info)

    st = sub.add_parser("stream", help="stream HR / ECG / accelerometer (HR if nothing chosen)")
    st.add_argument("-d", "--device", help=dev_help)
    st.add_argument("--hr", action="store_true", help="heart rate + RR intervals")
    st.add_argument("--ecg", action="store_true", help="raw ECG (microvolts)")
    st.add_argument("--acc", action="store_true", help="accelerometer (milli-G)")
    st.add_argument("--ecg-rate", type=int, default=130, help="ECG sample rate (H10: 130)")
    st.add_argument("--acc-rate", type=int, default=200, choices=[25, 50, 100, 200])
    st.add_argument("--acc-range", type=int, default=8, choices=[2, 4, 8], help="ACC range in G")
    st.add_argument("--csv", metavar="DIR", help="write CSV files into this folder")
    st.add_argument("--duration", type=float, help="stop after N seconds")
    st.set_defaults(func=cmd_stream)

    db = sub.add_parser("dashboard", help="live web dashboard in your browser")
    db.add_argument("-d", "--device", help=dev_help)
    db.add_argument("--port", type=int, default=8765)
    db.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to view from other devices on your network")
    db.add_argument("--no-browser", action="store_true", help="don't open a browser tab")
    db.add_argument("--record-dir", default="recordings", help="where the Record button saves sessions")
    db.add_argument("--acc-rate", type=int, default=200, choices=[25, 50, 100, 200])
    db.add_argument("--acc-range", type=int, default=8, choices=[2, 4, 8])
    db.add_argument("--demo", action="store_true", help="simulated sensor, no Bluetooth needed")
    db.set_defaults(func=cmd_dashboard)
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )
    try:
        return asyncio.run(args.func(args))
    except KeyboardInterrupt:
        return 130
    except p.PmdError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
