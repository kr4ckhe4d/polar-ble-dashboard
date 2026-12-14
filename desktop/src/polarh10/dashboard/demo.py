"""Simulated H10 for trying the dashboard without a strap (`--demo`).

Produces a synthetic PQRST ECG with respiratory sinus arrhythmia, matching
RR intervals and heart rate, occasional ectopic beats, and accelerometer
data with breathing movement and bouts of walking.
"""

from __future__ import annotations

import asyncio
import math
import random
import time
from typing import List, Tuple

from ..protocol import AccSample, EcgSample, HeartRate

# (offset from R peak in s, amplitude in uV, width in s)
WAVES: List[Tuple[float, float, float]] = [
    (-0.20, 120.0, 0.025),  # P
    (-0.035, -140.0, 0.010),  # Q
    (0.0, 1250.0, 0.011),  # R
    (0.035, -330.0, 0.012),  # S
    (0.26, 310.0, 0.045),  # T
]

BREATH_HZ = 0.23  # ~14 breaths/min


class DemoSensor:
    def __init__(self, dash, seed: int = 7):
        self.dash = dash
        self.rng = random.Random(seed)
        self.t0 = time.monotonic()
        self.beats: List[float] = [0.3]
        self.rr_pending: List[float] = []
        self.ecg_t = 0.0
        self.acc_t = 0.0
        self.ecg_buf: List[EcgSample] = []
        self.acc_buf: List[AccSample] = []
        self.next_hr = 1.0
        self.ectopic_next = False

    # -- physiology ---------------------------------------------------------

    def walking(self, t: float) -> float:
        """0..1 intensity: a 40 s walk every 2 minutes."""
        phase = t % 120.0
        if 60.0 <= phase < 100.0:
            ramp = min(1.0, (phase - 60.0) / 4.0, (100.0 - phase) / 4.0)
            return max(0.0, ramp)
        return 0.0

    def base_hr(self, t: float) -> float:
        return 64.0 + 6.0 * math.sin(2 * math.pi * t / 300.0) + 38.0 * self._smoothed_walk(t)

    def _smoothed_walk(self, t: float) -> float:
        # HR lags exercise: average intensity over the previous 20 s
        return sum(self.walking(t - k) for k in range(0, 20, 2)) / 10.0

    def _schedule_beats(self, until: float) -> None:
        while self.beats[-1] < until:
            last = self.beats[-1]
            rr = 60.0 / self.base_hr(last)
            rr += 0.045 * math.sin(2 * math.pi * BREATH_HZ * last) * (1 - self._smoothed_walk(last))
            rr += self.rng.gauss(0, 0.012)
            if self.ectopic_next:
                rr *= 1.35  # compensatory pause
                self.ectopic_next = False
            elif self.rng.random() < 0.004:
                rr *= 0.62  # premature beat
                self.ectopic_next = True
            self.beats.append(last + rr)
            self.rr_pending.append(rr * 1000.0)

    def ecg_value(self, t: float) -> float:
        v = 0.0
        for b in reversed(self.beats):
            dt = t - b
            if dt > 0.6:
                break
            if dt < -0.3:
                continue
            for off, amp, width in WAVES:
                x = (dt - off) / width
                v += amp * math.exp(-0.5 * x * x)
        v += 60.0 * math.sin(2 * math.pi * BREATH_HZ * t)  # baseline wander
        v += self.rng.gauss(0, 9.0)
        walk = self.walking(t)
        if walk:
            v += walk * 55.0 * math.sin(2 * math.pi * 1.8 * t) + self.rng.gauss(0, 25.0 * walk)
        return v

    def acc_value(self, t: float) -> Tuple[int, int, int]:
        breath = math.sin(2 * math.pi * BREATH_HZ * t)
        walk = self.walking(t)
        step = 2 * math.pi * 1.8 * t
        x = -975 + 6 * breath + walk * (260 * math.sin(step) + 90 * math.sin(2 * step))
        y = 70 + 3 * breath + walk * 110 * math.sin(step / 2)
        z = 160 + 14 * breath + walk * 120 * math.cos(step)
        noise = 4 + 30 * walk
        return (
            int(x + self.rng.gauss(0, noise)),
            int(y + self.rng.gauss(0, noise)),
            int(z + self.rng.gauss(0, noise)),
        )

    # -- streaming ----------------------------------------------------------

    async def run(self) -> None:
        ecg_dt = 1.0 / 130.0
        while True:
            await asyncio.sleep(0.05)
            now = time.monotonic() - self.t0
            self._schedule_beats(now + 1.0)
            acc_dt = 1.0 / self.dash.acc_rate

            while self.ecg_t + ecg_dt <= now:
                self.ecg_t += ecg_dt
                ns = int(self.ecg_t * 1e9) + 10**12
                self.ecg_buf.append(EcgSample(ns, int(self.ecg_value(self.ecg_t))))
                if len(self.ecg_buf) >= 73:  # same frame size as a real H10
                    self.dash.on_ecg(self.ecg_buf)
                    self.ecg_buf = []

            frame = max(1, int(36 * self.dash.acc_rate / 200))
            while self.acc_t + acc_dt <= now:
                self.acc_t += acc_dt
                ns = int(self.acc_t * 1e9) + 10**12
                x, y, z = self.acc_value(self.acc_t)
                self.acc_buf.append(AccSample(ns, x, y, z))
                if len(self.acc_buf) >= frame:
                    self.dash.on_acc(self.acc_buf)
                    self.acc_buf = []

            if now >= self.next_hr:
                self.next_hr += 1.0
                done = [b for b in self.beats if b <= now]
                rr_now: List[float] = []
                # RR values for beats that completed since the last HR packet
                while self.rr_pending and len(self.beats) - len(self.rr_pending) < len(done):
                    rr_now.append(self.rr_pending.pop(0))
                recent = [b2 - b1 for b1, b2 in zip(done[:-1], done[1:])][-5:]
                bpm = int(round(60.0 / (sum(recent) / len(recent)))) if recent else 60
                self.dash.on_hr(HeartRate(bpm=bpm, rr_ms=rr_now, contact=True))
