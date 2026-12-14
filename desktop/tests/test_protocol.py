import struct

import pytest

from polarh10 import protocol as p
from polarh10.protocol import ControlPointOp, MeasurementType, SettingType


def test_heart_rate_with_rr_and_contact():
    hr = p.parse_heart_rate(bytes([0x16, 60, 0x00, 0x04, 0x00, 0x02]))
    assert hr.bpm == 60
    assert hr.contact is True
    assert hr.rr_ms == pytest.approx([1000.0, 500.0])


def test_heart_rate_uint16_no_contact_support():
    hr = p.parse_heart_rate(bytes([0x01, 0x2C, 0x01]))
    assert hr.bpm == 300
    assert hr.contact is None
    assert hr.rr_ms == []


def test_h10_start_commands_match_known_bytes():
    ecg = p.build_command(
        ControlPointOp.REQUEST_MEASUREMENT_START,
        MeasurementType.ECG,
        p.serialize_settings({SettingType.SAMPLE_RATE: 130, SettingType.RESOLUTION: 14}),
    )
    assert ecg.hex() == "0200000182000101" + "0e00"
    acc = p.build_command(
        ControlPointOp.REQUEST_MEASUREMENT_START,
        MeasurementType.ACC,
        p.serialize_settings(
            {SettingType.SAMPLE_RATE: 200, SettingType.RESOLUTION: 16, SettingType.RANGE: 8}
        ),
    )
    assert acc.hex() == "02020001c8000101100002010800"


def test_features_h10():
    assert p.parse_features(bytes([0x0F, 0x05, 0x00])) == [MeasurementType.ECG, MeasurementType.ACC]


def test_control_point_response_and_settings():
    # ACC settings reply: rates 25/50/100/200, resolution 16, ranges 2/4/8
    params = bytes.fromhex("000419003200640" + "0c800" + "01011000" + "0203020004000800")
    raw = bytes([0xF0, 0x01, 0x02, 0x00, 0x00]) + params
    resp = p.parse_control_point_response(raw)
    assert resp.ok and not resp.more
    s = p.parse_settings(resp.parameters)
    assert s[SettingType.SAMPLE_RATE] == [25, 50, 100, 200]
    assert s[SettingType.RESOLUTION] == [16]
    assert s[SettingType.RANGE] == [2, 4, 8]
    assert p.max_settings(s) == {
        SettingType.SAMPLE_RATE: 200,
        SettingType.RESOLUTION: 16,
        SettingType.RANGE: 8,
    }


def test_error_response():
    resp = p.parse_control_point_response(bytes([0xF0, 0x02, 0x00, 0x06]))
    assert not resp.ok and resp.status_name == "ALREADY_IN_STATE"


def test_factor_setting_is_float():
    s = p.parse_settings(bytes([0x05, 0x01]) + struct.pack("<f", 0.24414))
    assert s[SettingType.FACTOR][0] == pytest.approx(0.24414, rel=1e-5)


def _frame(mtype, ts, ftype, content):
    return bytes([mtype]) + ts.to_bytes(8, "little") + bytes([ftype]) + content


def test_ecg_frame_decode_and_timestamps():
    values = [-100, 0, 250, -8_388_608]
    content = b"".join(v.to_bytes(3, "little", signed=True) for v in values)
    ts = 10_000_000_000
    frame = p.parse_data_frame(_frame(0, ts, 0x00, content))
    samples = p.decode_ecg(frame, previous_ts=0, sample_rate=130)
    assert [s.microvolts for s in samples] == values
    assert samples[-1].timestamp_ns == ts
    step = 1e9 / 130
    assert samples[0].timestamp_ns == round(ts - 3 * step)

    # With a previous frame timestamp, the gap is split evenly
    nxt = p.decode_ecg(p.parse_data_frame(_frame(0, ts + 400, 0x00, content)), ts, 130)
    assert [s.timestamp_ns for s in nxt] == [ts + 100, ts + 200, ts + 300, ts + 400]


def test_acc_raw_16bit():
    xyz = [(1, -2, 1000), (-1000, 32767, -32768)]
    content = b"".join(struct.pack("<hhh", *t) for t in xyz)
    frame = p.parse_data_frame(_frame(2, 5_000_000_000, 0x01, content))
    samples = p.decode_acc(frame, 0, 200)
    assert [(s.x_mg, s.y_mg, s.z_mg) for s in samples] == xyz


def _encode_delta(samples, resolution, delta_bits):
    """Reference encoder: one ref sample + one block of fixed-width deltas."""
    ref_bytes = (resolution + 7) // 8
    out = b"".join(v.to_bytes(ref_bytes, "little", signed=True) for v in samples[0])
    packed, bit = 0, 0
    for prev, cur in zip(samples, samples[1:]):
        for a, b in zip(prev, cur):
            packed |= ((b - a) & ((1 << delta_bits) - 1)) << bit
            bit += delta_bits
    count = len(samples) - 1
    out += bytes([delta_bits, count]) + packed.to_bytes((bit + 7) // 8, "little")
    return out


def test_delta_frames_roundtrip():
    samples = [[10, -20, 1000], [12, -25, 990], [5, -25, 1001], [5, -18, 1001]]
    content = _encode_delta(samples, 16, 6)
    assert p.parse_delta_frames(content, 3, 16) == samples


def test_acc_compressed_type1_applies_factor():
    samples = [[100, 200, 300], [104, 196, 300]]
    content = _encode_delta(samples, 16, 4)
    frame = p.parse_data_frame(_frame(2, 9_000_000_000, 0x81, content))
    out = p.decode_acc(frame, 0, 52, factor=0.5)
    assert [(s.x_mg, s.y_mg, s.z_mg) for s in out] == [(50, 100, 150), (52, 98, 150)]


def test_short_frame_rejected():
    with pytest.raises(p.PmdError):
        p.parse_data_frame(b"\x00\x01")
