// Run with: node --test tests/js
import test from "node:test";
import assert from "node:assert/strict";
import {
  timeDomain, frequencyDomain, dfaAlpha1, breathingFromAcc, cadence, isArtifact, motion,
} from "../../src/polarh10/dashboard/static/hrv.js";

function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
}
function gauss(r) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

test("time domain matches hand calculation", () => {
  const td = timeDomain([800, 810, 790, 820, 800]);
  assert.ok(Math.abs(td.rmssd - Math.sqrt(450)) < 1e-9);
  assert.ok(Math.abs(td.meanRR - 804) < 1e-9);
  assert.ok(Math.abs(td.sdnn - Math.sqrt(130)) < 1e-9); // var = 520/4
  assert.equal(td.nn50, 0);
  assert.equal(td.pnn20, 25);
});

test("spectrum finds a 0.25 Hz (RSA) oscillation in HF", () => {
  const t = [], rr = [];
  let bt = 0;
  for (let i = 0; i < 400; i++) {
    const v = 900 + 40 * Math.sin(2 * Math.PI * 0.25 * bt);
    bt += v / 1000;
    t.push(bt);
    rr.push(v);
  }
  const fd = frequencyDomain(t, rr);
  assert.ok(Math.abs(fd.hfPeak - 0.25) < 0.01, `hf peak ${fd.hfPeak}`);
  assert.ok(fd.hf > 10 * fd.lf, `hf ${fd.hf} lf ${fd.lf}`);
  // sinusoid variance is A^2/2 = 800 ms^2
  assert.ok(Math.abs(fd.total - 800) / 800 < 0.15, `total ${fd.total}`);
});

test("DFA a1: white noise ~0.5, integrated noise ~1.5", () => {
  const r = rng(42);
  const white = Array.from({ length: 600 }, () => 800 + 30 * gauss(r));
  let acc = 0;
  const brown = Array.from({ length: 600 }, () => (acc += 5 * gauss(r), 800 + acc));
  const a = dfaAlpha1(white), b = dfaAlpha1(brown);
  assert.ok(a > 0.35 && a < 0.65, `white ${a}`);
  assert.ok(b > 1.3 && b < 1.7, `brown ${b}`);
});

test("breathing rate from chest motion", () => {
  const fs = 100, r = rng(1);
  const s = [];
  for (let i = 0; i < fs * 40; i++) {
    const t = i / fs;
    s.push([-980 + gauss(r) * 3, 60 + gauss(r) * 3, 150 + 12 * Math.sin(2 * Math.PI * (15 / 60) * t) + gauss(r) * 3]);
  }
  const b = breathingFromAcc(s, fs);
  assert.ok(b && Math.abs(b.bpm - 15) <= 0.5, JSON.stringify(b));
});

test("cadence from walking-like magnitude", () => {
  const fs = 200;
  const mags = Array.from({ length: fs * 10 }, (_, i) => 1000 + 300 * Math.sin(2 * Math.PI * 1.8 * (i / fs)));
  const c = cadence(mags, fs);
  assert.ok(Math.abs(c - 108) < 8, `cadence ${c}`);
});

test("artifact detection", () => {
  const clean = [800, 805, 795, 810, 800, 790];
  assert.equal(isArtifact(805, clean), false);
  assert.equal(isArtifact(500, clean), true);
  assert.equal(isArtifact(2500, []), true);
});

test("upright posture from gravity on -X", () => {
  const m = motion(Array.from({ length: 200 }, () => [-990, 50, 120]), 100);
  assert.equal(m.posture, "Upright");
  assert.ok(m.tilt < 10);
  assert.equal(m.activity, "Still");
});

test("artifact check recovers after a real heart-rate change", () => {
  // HR drops from ~120 to ~95 bpm: RR jumps from 500 to 630 ms
  const recent = [];
  const flags = [];
  for (const rr of [...Array(10).fill(500), ...Array(12).fill(630)]) {
    flags.push(isArtifact(rr, recent));
    recent.push(rr);
    if (recent.length > 9) recent.shift();
  }
  // a few beats flagged at the step, then accepted again
  assert.ok(flags.slice(-6).every((f) => f === false), JSON.stringify(flags));
});
