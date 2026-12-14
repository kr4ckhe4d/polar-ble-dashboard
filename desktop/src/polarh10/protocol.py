"""Pure-Python implementation of the Polar H10 BLE protocols.

Nothing in this module touches Bluetooth: it only builds commands and parses
bytes, so it can be unit-tested without a sensor. The layouts follow the
official Polar BLE SDK (Android `BlePMDClient`, `PmdDataFrame`, `PmdSetting`,
`EcgData`, `AccData`, `PmdTimeStampUtils`).
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Dict, List, Optional, Sequence, Tuple

# --------------------------------------------------------------------------
# GATT UUIDs
# --------------------------------------------------------------------------


def _uuid16(short: int) -> str:
    return f"0000{short:04x}-0000-1000-8000-00805f9b34fb"


HR_SERVICE = _uuid16(0x180D)
HR_MEASUREMENT = _uuid16(0x2A37)
BATTERY_LEVEL = _uuid16(0x2A19)

DEVICE_INFO_CHARS = {
    "manufacturer": _uuid16(0x2A29),
    "model": _uuid16(0x2A24),
    "serial": _uuid16(0x2A25),
    "hardware": _uuid16(0x2A27),
    "firmware": _uuid16(0x2A26),
    "software": _uuid16(0x2A28),
}

# Polar Measurement Data (PMD) service
PMD_SERVICE = "fb005c80-02e7-f387-1cad-8acd2d8df0c8"
PMD_CONTROL_POINT = "fb005c81-02e7-f387-1cad-8acd2d8df0c8"
PMD_DATA = "fb005c82-02e7-f387-1cad-8acd2d8df0c8"

# Polar sensor timestamps count nanoseconds from 2000-01-01T00:00:00 UTC.
POLAR_EPOCH_OFFSET_NS = 946_684_800 * 1_000_000_000


class PmdError(Exception):
    """Raised when the sensor rejects a PMD command or sends bad data."""


# --------------------------------------------------------------------------
# Enums
# --------------------------------------------------------------------------


class MeasurementType(IntEnum):
    ECG = 0
    PPG = 1
    ACC = 2
    PPI = 3
    GYRO = 5
    MAGNETOMETER = 6
    SKIN_TEMP = 7
    SDK_MODE = 9
    LOCATION = 10
    PRESSURE = 11
    TEMPERATURE = 12
    OFFLINE_RECORDING = 13
    OFFLINE_HR = 14


class ControlPointOp(IntEnum):
    GET_MEASUREMENT_SETTINGS = 0x01
    REQUEST_MEASUREMENT_START = 0x02
    STOP_MEASUREMENT = 0x03
    GET_SDK_MODE_SETTINGS = 0x04
    GET_MEASUREMENT_STATUS = 0x05


class SettingType(IntEnum):
    SAMPLE_RATE = 0
    RESOLUTION = 1
    RANGE = 2
    RANGE_MILLIUNIT = 3
    CHANNELS = 4
    FACTOR = 5
    SECURITY = 6


SETTING_FIELD_SIZE = {
    SettingType.SAMPLE_RATE: 2,
    SettingType.RESOLUTION: 2,
    SettingType.RANGE: 2,
    SettingType.RANGE_MILLIUNIT: 4,
    SettingType.CHANNELS: 1,
    SettingType.FACTOR: 4,
    SettingType.SECURITY: 16,
}

RESPONSE_CODES = {
    0: "SUCCESS",
    1: "INVALID_OP_CODE",
    2: "INVALID_MEASUREMENT_TYPE",
    3: "NOT_SUPPORTED",
    4: "INVALID_LENGTH",
    5: "INVALID_PARAMETER",
    6: "ALREADY_IN_STATE",
    7: "INVALID_RESOLUTION",
    8: "INVALID_SAMPLE_RATE",
    9: "INVALID_RANGE",
    10: "INVALID_MTU",
    11: "INVALID_NUMBER_OF_CHANNELS",
    12: "INVALID_STATE",
    13: "DEVICE_IN_CHARGER",
    14: "DISK_FULL",
}
STATUS_ALREADY_IN_STATE = 6

CONTROL_POINT_RESPONSE = 0xF0
CONTROL_POINT_FEATURE = 0x0F
DEVICE_STOPPED_MEASUREMENT = 0x01  # unsolicited CP notification from sensor


# --------------------------------------------------------------------------
# Heart rate (standard Bluetooth Heart Rate Measurement, 0x2A37)
# --------------------------------------------------------------------------


@dataclass
class HeartRate:
    bpm: int
    rr_ms: List[float] = field(default_factory=list)
    contact: Optional[bool] = None  # None if the sensor doesn't report contact
    energy_kj: Optional[int] = None


def parse_heart_rate(data: bytes) -> HeartRate:
    if len(data) < 2:
        raise PmdError(f"heart rate packet too short: {data.hex()}")
    flags = data[0]
    offset = 1
    if flags & 0x01:
        bpm = int.from_bytes(data[offset : offset + 2], "little")
        offset += 2
    else:
        bpm = data[offset]
        offset += 1

    contact = bool(flags & 0x02) if flags & 0x04 else None

    energy = None
    if flags & 0x08:
        energy = int.from_bytes(data[offset : offset + 2], "little")
        offset += 2

    rr: List[float] = []
    if flags & 0x10:
        while offset + 1 < len(data):
            raw = int.from_bytes(data[offset : offset + 2], "little")
            rr.append(raw * 1000.0 / 1024.0)  # 1/1024 s units -> ms
            offset += 2
    return HeartRate(bpm=bpm, rr_ms=rr, contact=contact, energy_kj=energy)


# --------------------------------------------------------------------------
# Control point
# --------------------------------------------------------------------------


def parse_features(data: bytes) -> List[MeasurementType]:
    """Parse a read of the PMD control point (which streams it supports)."""
    if len(data) < 2 or data[0] != CONTROL_POINT_FEATURE:
        raise PmdError(f"unexpected PMD feature data: {data.hex()}")
    bits1 = data[1]
    bits2 = data[2] if len(data) > 2 else 0
    mapping1 = {
        0x01: MeasurementType.ECG,
        0x02: MeasurementType.PPG,
        0x04: MeasurementType.ACC,
        0x08: MeasurementType.PPI,
        0x20: MeasurementType.GYRO,
        0x40: MeasurementType.MAGNETOMETER,
        0x80: MeasurementType.SKIN_TEMP,
    }
    mapping2 = {
        0x02: MeasurementType.SDK_MODE,
        0x04: MeasurementType.LOCATION,
        0x08: MeasurementType.PRESSURE,
        0x10: MeasurementType.TEMPERATURE,
        0x20: MeasurementType.OFFLINE_RECORDING,
        0x40: MeasurementType.OFFLINE_HR,
    }
    out = [t for bit, t in mapping1.items() if bits1 & bit]
    out += [t for bit, t in mapping2.items() if bits2 & bit]
    return out


@dataclass
class ControlPointResponse:
    op_code: int
    measurement_type: int
    status: int
    more: bool
    parameters: bytes

    @property
    def ok(self) -> bool:
        return self.status == 0

    @property
    def status_name(self) -> str:
        return RESPONSE_CODES.get(self.status, f"UNKNOWN({self.status})")


def parse_control_point_response(data: bytes) -> ControlPointResponse:
    if len(data) < 4 or data[0] != CONTROL_POINT_RESPONSE:
        raise PmdError(f"not a PMD control point response: {data.hex()}")
    status = data[3]
    more = status == 0 and len(data) > 4 and data[4] != 0
    params = bytes(data[5:]) if status == 0 and len(data) > 5 else b""
    return ControlPointResponse(data[1], data[2], status, more, params)


def build_command(op: ControlPointOp, measurement: MeasurementType, settings: bytes = b"") -> bytes:
    return bytes([int(op), int(measurement)]) + settings


def serialize_settings(selected: Dict[SettingType, int]) -> bytes:
    """Encode chosen settings as [type, count=1, value(LE)...] triples."""
    out = bytearray()
    for key, value in selected.items():
        if key == SettingType.FACTOR:
            continue  # response-only
        size = SETTING_FIELD_SIZE[key]
        out += bytes([int(key), 1]) + int(value).to_bytes(size, "little", signed=False)
    return bytes(out)


def parse_settings(data: bytes) -> Dict[SettingType, List[float]]:
    """Parse a settings TLV blob (available settings or start response)."""
    result: Dict[SettingType, List[float]] = {}
    offset = 0
    if len(data) <= 1:
        return result
    while offset + 1 < len(data):
        key = SettingType(data[offset])
        count = data[offset + 1]
        offset += 2
        size = SETTING_FIELD_SIZE[key]
        values: List[float] = []
        for _ in range(count):
            raw = data[offset : offset + size]
            if len(raw) < size:
                raise PmdError(f"truncated setting {key.name}: {data.hex()}")
            if key == SettingType.FACTOR:
                values.append(struct.unpack("<f", raw)[0])
            else:
                values.append(int.from_bytes(raw, "little"))
            offset += size
        result[key] = values
    return result


# --------------------------------------------------------------------------
# Data frames
# --------------------------------------------------------------------------


@dataclass
class DataFrame:
    measurement_type: int
    timestamp_ns: int  # sensor clock, timestamp of the LAST sample in the frame
    frame_type: int
    compressed: bool
    content: bytes


def parse_data_frame(data: bytes) -> DataFrame:
    if len(data) < 10:
        raise PmdError(f"PMD data frame too short ({len(data)} bytes)")
    return DataFrame(
        measurement_type=data[0] & 0x3F,
        timestamp_ns=int.from_bytes(data[1:9], "little"),
        frame_type=data[9] & 0x7F,
        compressed=bool(data[9] & 0x80),
        content=bytes(data[10:]),
    )


def _signed(value: int, bits: int) -> int:
    if value & (1 << (bits - 1)):
        value -= 1 << bits
    return value


def parse_delta_frames(content: bytes, channels: int, resolution: int) -> List[List[int]]:
    """Decode Polar's delta-compressed sample blocks.

    Layout: one reference sample (channels * ceil(resolution/8) bytes, signed),
    followed by blocks of [delta_bits:u8][sample_count:u8][bit-packed deltas],
    where deltas are LSB-first signed integers added to the previous sample.
    """
    ref_bytes = math.ceil(resolution / 8)
    offset = channels * ref_bytes
    if len(content) < offset:
        raise PmdError("compressed frame shorter than its reference sample")
    previous = [
        _signed(int.from_bytes(content[i * ref_bytes : (i + 1) * ref_bytes], "little"), resolution)
        for i in range(channels)
    ]
    samples = [previous]
    while offset + 1 < len(content):
        delta_bits = content[offset]
        count = content[offset + 1]
        offset += 2
        total_bits = delta_bits * count * channels
        length = math.ceil(total_bits / 8)
        packed = int.from_bytes(content[offset : offset + length], "little")
        offset += length
        if delta_bits == 0:
            for _ in range(count):
                samples.append(list(samples[-1]))
            continue
        mask = (1 << delta_bits) - 1
        bit = 0
        for _ in range(count):
            nxt = []
            for ch in range(channels):
                delta = _signed((packed >> bit) & mask, delta_bits)
                bit += delta_bits
                nxt.append(samples[-1][ch] + delta)
            samples.append(nxt)
    return samples


def sample_timestamps(
    frame_ts: int, previous_ts: int, count: int, sample_rate: int
) -> List[int]:
    """Spread a frame's timestamp across its samples (mirrors the SDK logic).

    The frame timestamp belongs to the last sample. If the previous frame's
    timestamp is known, the gap between frames is divided evenly; otherwise
    the nominal sample rate is used.
    """
    if count <= 0:
        return []
    if previous_ts and frame_ts > previous_ts:
        delta = (frame_ts - previous_ts) / count
        start = previous_ts + delta
    else:
        delta = 1e9 / sample_rate if sample_rate > 0 else 0.0
        start = frame_ts - delta * (count - 1)
    return [int(round(start + delta * i)) for i in range(count - 1)] + [frame_ts]


@dataclass
class EcgSample:
    timestamp_ns: int
    microvolts: int


@dataclass
class AccSample:
    timestamp_ns: int
    x_mg: int
    y_mg: int
    z_mg: int


def decode_ecg(frame: DataFrame, previous_ts: int, sample_rate: int) -> List[EcgSample]:
    if frame.compressed:
        raise PmdError(f"compressed ECG frame type {frame.frame_type} not supported")
    c = frame.content
    if frame.frame_type != 0 or len(c) == 0 or len(c) % 3:
        raise PmdError(f"unsupported ECG frame type {frame.frame_type} / size {len(c)}")
    values = [_signed(int.from_bytes(c[i : i + 3], "little"), 24) for i in range(0, len(c), 3)]
    ts = sample_timestamps(frame.timestamp_ns, previous_ts, len(values), sample_rate)
    return [EcgSample(t, v) for t, v in zip(ts, values)]


def decode_acc(
    frame: DataFrame, previous_ts: int, sample_rate: int, factor: float = 1.0
) -> List[AccSample]:
    c = frame.content
    if frame.compressed:
        if frame.frame_type == 0:
            raw = parse_delta_frames(c, 3, 16)
            scale = factor * 1000.0  # this variant arrives in G
        elif frame.frame_type == 1:
            raw = parse_delta_frames(c, 3, 16)
            scale = factor
        else:
            raise PmdError(f"compressed ACC frame type {frame.frame_type} not supported")
        triples = [[int(v * scale) for v in s] for s in raw] if scale != 1.0 else raw
    else:
        width = {0: 1, 1: 2, 2: 3}.get(frame.frame_type)
        if width is None or len(c) == 0 or len(c) % (3 * width):
            raise PmdError(f"unsupported ACC frame type {frame.frame_type} / size {len(c)}")
        vals = [_signed(int.from_bytes(c[i : i + width], "little"), width * 8) for i in range(0, len(c), width)]
        triples = [vals[i : i + 3] for i in range(0, len(vals), 3)]
    ts = sample_timestamps(frame.timestamp_ns, previous_ts, len(triples), sample_rate)
    return [AccSample(t, s[0], s[1], s[2]) for t, s in zip(ts, triples)]


def polar_ns_to_unix_ns(ns: int) -> int:
    """Convert a sensor timestamp to Unix epoch ns (only meaningful if the
    sensor clock has been set; the H10 often runs from an arbitrary origin)."""
    return ns + POLAR_EPOCH_OFFSET_NS


def describe_settings(settings: Dict[SettingType, Sequence[float]]) -> str:
    units = {
        SettingType.SAMPLE_RATE: "Hz",
        SettingType.RESOLUTION: "bit",
        SettingType.RANGE: "G",
    }
    parts = []
    for key, values in settings.items():
        vals = ", ".join(f"{v:g}" for v in sorted(values))
        parts.append(f"{key.name.lower()}: {vals} {units.get(key, '')}".rstrip())
    return "; ".join(parts) if parts else "(none)"


def max_settings(available: Dict[SettingType, Sequence[float]]) -> Dict[SettingType, int]:
    return {k: int(max(v)) for k, v in available.items() if k != SettingType.FACTOR and v}


SettingsMap = Dict[SettingType, int]
FrameKey = Tuple[int, int]
