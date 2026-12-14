"""Async BLE client for the Polar H10, built on `bleak` (macOS, Windows, Linux)."""

from __future__ import annotations

import asyncio
import logging
from typing import Callable, Dict, List, Optional

from bleak import BleakClient, BleakScanner
from bleak.backends.device import BLEDevice

from . import protocol as p
from .protocol import (
    AccSample,
    ControlPointOp,
    ControlPointResponse,
    EcgSample,
    HeartRate,
    MeasurementType,
    PmdError,
    SettingType,
)

log = logging.getLogger(__name__)

HeartRateCallback = Callable[[HeartRate], None]
EcgCallback = Callable[[List[EcgSample]], None]
AccCallback = Callable[[List[AccSample]], None]

# Defaults that every H10 supports.
ECG_DEFAULTS = {SettingType.SAMPLE_RATE: 130, SettingType.RESOLUTION: 14}
ACC_DEFAULTS = {SettingType.SAMPLE_RATE: 200, SettingType.RESOLUTION: 16, SettingType.RANGE: 8}


async def scan(timeout: float = 8.0, name_filter: str = "Polar") -> List[BLEDevice]:
    """Find nearby Polar devices (an H10 advertises as 'Polar H10 XXXXXXXX')."""
    found = await BleakScanner.discover(timeout=timeout)
    return [d for d in found if d.name and name_filter.lower() in d.name.lower()]


async def find_device(identifier: Optional[str] = None, timeout: float = 10.0) -> BLEDevice:
    """Find a sensor by address, by device ID (e.g. 'A1B2C3D4'), or the first H10 seen."""
    ident = (identifier or "").strip().lower()

    def match(d: BLEDevice, _adv) -> bool:
        name = (d.name or "").lower()
        if not ident:
            return name.startswith("polar h10")
        return d.address.lower() == ident or (name.startswith("polar") and name.endswith(ident))

    device = await BleakScanner.find_device_by_filter(match, timeout=timeout)
    if device is None:
        what = f"'{identifier}'" if identifier else "any Polar H10"
        raise PmdError(
            f"Could not find {what}. Wear the strap (it sleeps when dry), and make sure "
            "it isn't connected to a phone or watch app."
        )
    return device


class PolarH10:
    """Connection to one Polar H10.

    Usage::

        async with PolarH10(device) as h10:
            await h10.start_heart_rate(print)
            await h10.start_ecg(lambda samples: ...)
            await asyncio.sleep(30)
    """

    def __init__(self, device: BLEDevice | str, disconnected: Optional[Callable[[], None]] = None):
        self._device = device
        self._client = BleakClient(device, disconnected_callback=self._on_disconnect)
        self._on_disconnected = disconnected
        self._cp_queue: Optional["asyncio.Queue[bytes]"] = None
        self._cp_lock: Optional[asyncio.Lock] = None
        self._pmd_notifying = False
        self._hr_cb: Optional[HeartRateCallback] = None
        self._ecg_cb: Optional[EcgCallback] = None
        self._acc_cb: Optional[AccCallback] = None
        self._active: Dict[int, Dict[SettingType, int]] = {}
        self._factors: Dict[int, float] = {}
        self._prev_ts: Dict[p.FrameKey, int] = {}
        self.errors: List[str] = []
        self._closing = False

    # ---- connection -------------------------------------------------------

    @property
    def address(self) -> str:
        return self._client.address

    @property
    def is_connected(self) -> bool:
        return self._client.is_connected

    async def connect(self) -> None:
        # Create loop-bound primitives inside the running loop (needed on Python 3.9).
        self._cp_queue = asyncio.Queue()
        self._cp_lock = asyncio.Lock()
        self._pmd_notifying = False
        self._closing = False
        await self._client.connect()
        log.info("connected to %s", self.address)

    async def disconnect(self) -> None:
        if not self._client.is_connected:
            return
        for mtype in list(self._active):
            try:
                await self.stop(MeasurementType(mtype))
            except Exception as exc:  # best effort on shutdown
                log.debug("stop %s failed: %s", mtype, exc)
        self._closing = True
        await self._client.disconnect()

    async def __aenter__(self) -> "PolarH10":
        await self.connect()
        return self

    async def __aexit__(self, *exc) -> None:
        await self.disconnect()

    def _on_disconnect(self, _client: BleakClient) -> None:
        if not self._closing:
            # whoever passed a callback reports the drop itself; avoid saying it twice
            (log.info if self._on_disconnected else log.warning)("sensor disconnected")
        self._active.clear()
        if self._on_disconnected:
            self._on_disconnected()

    # ---- simple reads ----------------------------------------------------

    async def battery_level(self) -> int:
        return (await self._client.read_gatt_char(p.BATTERY_LEVEL))[0]

    async def device_info(self) -> Dict[str, str]:
        info = {}
        for key, uuid in p.DEVICE_INFO_CHARS.items():
            try:
                raw = await self._client.read_gatt_char(uuid)
                info[key] = raw.decode("utf-8", "replace").strip("\x00 ")
            except Exception:
                pass
        return info

    # ---- heart rate -------------------------------------------------------

    async def start_heart_rate(self, callback: HeartRateCallback) -> None:
        self._hr_cb = callback
        await self._client.start_notify(p.HR_MEASUREMENT, self._handle_hr)

    async def stop_heart_rate(self) -> None:
        self._hr_cb = None
        await self._client.stop_notify(p.HR_MEASUREMENT)

    def _handle_hr(self, _char, data: bytearray) -> None:
        if self._hr_cb:
            try:
                self._hr_cb(p.parse_heart_rate(bytes(data)))
            except PmdError as exc:
                self.errors.append(str(exc))

    # ---- PMD (ECG / ACC) --------------------------------------------------

    async def _ensure_pmd(self) -> None:
        if self._pmd_notifying:
            return
        # Both the control point (indications) and data (notifications) must be
        # subscribed before any PMD command is accepted.
        await self._client.start_notify(p.PMD_CONTROL_POINT, self._handle_cp)
        await self._client.start_notify(p.PMD_DATA, self._handle_data)
        self._pmd_notifying = True

    def _handle_cp(self, _char, data: bytearray) -> None:
        data = bytes(data)
        if data and data[0] == p.CONTROL_POINT_RESPONSE:
            self._cp_queue.put_nowait(data)
        elif data and data[0] == p.DEVICE_STOPPED_MEASUREMENT:
            for mtype in data[1:]:
                self._active.pop(mtype & 0x3F, None)
            log.warning("sensor stopped measurement(s): %s", list(data[1:]))

    async def _command(self, payload: bytes, timeout: float = 10.0) -> ControlPointResponse:
        await self._ensure_pmd()
        async with self._cp_lock:
            while not self._cp_queue.empty():
                self._cp_queue.get_nowait()
            await self._client.write_gatt_char(p.PMD_CONTROL_POINT, payload, response=True)
            op = payload[0]

            async def next_response() -> ControlPointResponse:
                while True:
                    raw = await asyncio.wait_for(self._cp_queue.get(), timeout)
                    if len(raw) >= 2 and raw[1] == op:
                        return p.parse_control_point_response(raw)

            resp = await next_response()
            params = resp.parameters
            more = resp.more
            while more:  # long responses arrive as several indications
                nxt = await next_response()
                params += nxt.parameters
                more = nxt.more
            resp.parameters = params
            return resp

    async def supported_measurements(self) -> List[MeasurementType]:
        await self._ensure_pmd()
        return p.parse_features(bytes(await self._client.read_gatt_char(p.PMD_CONTROL_POINT)))

    async def available_settings(self, mtype: MeasurementType) -> Dict[SettingType, List[float]]:
        resp = await self._command(p.build_command(ControlPointOp.GET_MEASUREMENT_SETTINGS, mtype))
        if not resp.ok:
            raise PmdError(f"settings query for {mtype.name} failed: {resp.status_name}")
        return p.parse_settings(resp.parameters)

    async def start(self, mtype: MeasurementType, settings: Dict[SettingType, int]) -> None:
        payload = p.build_command(
            ControlPointOp.REQUEST_MEASUREMENT_START, mtype, p.serialize_settings(settings)
        )
        resp = await self._command(payload)
        if resp.status == p.STATUS_ALREADY_IN_STATE:
            # Left running by an earlier session: restart with our settings.
            await self.stop(mtype)
            resp = await self._command(payload)
        if not resp.ok:
            raise PmdError(f"start {mtype.name} {settings} failed: {resp.status_name}")
        factor = p.parse_settings(resp.parameters).get(SettingType.FACTOR)
        self._factors[int(mtype)] = float(factor[0]) if factor else 1.0
        self._active[int(mtype)] = dict(settings)
        for key in [k for k in self._prev_ts if k[0] == int(mtype)]:
            del self._prev_ts[key]

    async def stop(self, mtype: MeasurementType) -> None:
        self._active.pop(int(mtype), None)
        resp = await self._command(p.build_command(ControlPointOp.STOP_MEASUREMENT, mtype))
        if not resp.ok and resp.status != p.STATUS_ALREADY_IN_STATE:
            raise PmdError(f"stop {mtype.name} failed: {resp.status_name}")

    async def start_ecg(self, callback: EcgCallback, sample_rate: int = 130) -> None:
        self._ecg_cb = callback
        await self.start(MeasurementType.ECG, {**ECG_DEFAULTS, SettingType.SAMPLE_RATE: sample_rate})

    async def start_acc(
        self, callback: AccCallback, sample_rate: int = 200, range_g: int = 8
    ) -> None:
        self._acc_cb = callback
        await self.start(
            MeasurementType.ACC,
            {**ACC_DEFAULTS, SettingType.SAMPLE_RATE: sample_rate, SettingType.RANGE: range_g},
        )

    def _handle_data(self, _char, data: bytearray) -> None:
        try:
            frame = p.parse_data_frame(bytes(data))
            key = (frame.measurement_type, frame.frame_type)
            prev = self._prev_ts.get(key, 0)
            self._prev_ts[key] = frame.timestamp_ns
            rate = self._active.get(frame.measurement_type, {}).get(SettingType.SAMPLE_RATE, 0)
            if frame.measurement_type == MeasurementType.ECG and self._ecg_cb:
                self._ecg_cb(p.decode_ecg(frame, prev, rate))
            elif frame.measurement_type == MeasurementType.ACC and self._acc_cb:
                factor = self._factors.get(int(MeasurementType.ACC), 1.0)
                self._acc_cb(p.decode_acc(frame, prev, rate, factor))
        except PmdError as exc:
            log.warning("dropped PMD frame: %s", exc)
            self.errors.append(str(exc))
