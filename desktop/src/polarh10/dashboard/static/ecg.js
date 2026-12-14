// Sweeping ECG monitor on a millimetre grid, with streaming R-peak detection.

import { Surface, css } from "./charts.js";

const PX_PER_MM = 4; // CSS pixels per "paper" millimetre
const GAINS = [2.5, 5, 10, 20, 40]; // mm per mV

export class EcgMonitor {
  constructor(gridCanvas, traceCanvas, { onBeat } = {}) {
    this.grid = new Surface(gridCanvas, () => this.redrawGrid());
    this.trace = new Surface(traceCanvas, () => this.resetTrace());
    this.onBeat = onBeat;
    this.fs = 130;
    this.speed = 25; // mm/s
    this.gainSetting = "auto";
    this.gain = 10; // mm/mV in use
    this.center = 0; // µV at the vertical centre
    this.filter = true;
    this.showPeaks = true;
    this.paused = false;

    // playout queue (display values) and absolute sample indices
    this.queue = [];
    this.total = 0; // samples received
    this.marks = new Set();
    this.budget = 0;
    this.buffering = true;
    this.lastFrame = performance.now();
    this.cursorX = 0;
    this.lastY = null;
    this.lastValue = null;

    // display baseline filter
    this.base = null;
    // recent display values for auto gain / centering (~4 s)
    this.recent = [];

    // R-peak detector state
    this.det = {
      base: null, hist: [], ints: [], intSum: 0, peakLevel: 0, init: [],
      lastR: -1e9, prevRIndex: null, searchEnd: null, crossAt: null, above: false,
    };

    this.redrawGrid();
    this.timer = setInterval(() => this.autoScale(), 1000);
    requestAnimationFrame((t) => this.frame(t));
  }

  // ---- input --------------------------------------------------------------

  push(values, fs) {
    if (fs && fs !== this.fs) this.fs = fs;
    const a = 1 / (this.fs * 0.8); // ~0.8 s baseline time constant
    for (const raw of values) {
      if (this.base === null) this.base = raw;
      this.base += a * (raw - this.base);
      const v = this.filter ? raw - this.base : raw;
      this.queue.push(v);
      this.recent.push(v);
      this.detect(raw);
      this.total++;
      this.lastValue = raw;
    }
    const maxRecent = Math.round(this.fs * 4);
    if (this.recent.length > maxRecent) this.recent.splice(0, this.recent.length - maxRecent);
    if (this.paused && this.queue.length > this.fs * 60) this.queue.splice(0, this.queue.length - this.fs * 60);
  }

  detect(raw) {
    // Pan–Tompkins style: high-pass, derivative, square, moving-window integral, adaptive threshold.
    const d = this.det;
    const fs = this.fs;
    if (d.base === null) d.base = raw;
    d.base += (raw - d.base) / (fs * 0.15);
    const hp = raw - d.base;
    d.hist.push(hp);
    if (d.hist.length > Math.round(fs * 0.4)) d.hist.shift();
    const n = d.hist.length;
    const deriv = n >= 3 ? d.hist[n - 1] - d.hist[n - 3] : 0;
    const e = deriv * deriv;
    d.ints.push(e);
    d.intSum += e;
    const win = Math.round(fs * 0.1);
    if (d.ints.length > win) d.intSum -= d.ints.shift();
    const integ = d.intSum / win;

    const idx = this.total;
    if (idx < fs * 2) {
      d.init.push(integ);
      if (idx === Math.round(fs * 2) - 1) d.peakLevel = Math.max(...d.init) * 0.6;
      return;
    }
    const thr = d.peakLevel * 0.3;

    if (d.searchEnd !== null && idx >= d.searchEnd) {
      // locate the R peak: largest |hp| in the recent history
      let best = 0, bestK = 0;
      const look = Math.min(d.hist.length, Math.round(fs * 0.2));
      for (let k = 0; k < look; k++) {
        const v = Math.abs(d.hist[d.hist.length - 1 - k]);
        if (v > best) { best = v; bestK = k; }
      }
      const rIndex = idx - bestK;
      d.peakLevel = 0.875 * d.peakLevel + 0.125 * d.searchPeak;
      d.searchEnd = null;
      if (rIndex - d.lastR > fs * 0.25) {
        if (d.prevRIndex !== null && this.onBeat) {
          const rr = ((rIndex - d.prevRIndex) / fs) * 1000;
          if (rr > 250 && rr < 2500) this.onBeat(rr);
        }
        d.prevRIndex = rIndex;
        d.lastR = rIndex;
        this.marks.add(rIndex);
      }
    }
    if (d.searchEnd !== null) d.searchPeak = Math.max(d.searchPeak, integ);

    if (!d.above && integ > thr && idx - d.lastR > fs * 0.25 && d.searchEnd === null) {
      d.searchEnd = idx + Math.round(fs * 0.08);
      d.searchPeak = integ;
    }
    d.above = integ > thr;
    // slow decay so the detector recovers if amplitude drops
    d.peakLevel *= 0.9995;
  }

  // ---- scaling ------------------------------------------------------------

  setSpeed(mmps) { this.speed = mmps; this.resetTrace(); this.redrawGrid(); }
  setGain(g) { this.gainSetting = g; if (g !== "auto") this.gain = +g; this.redrawGrid(); }
  setFilter(on) { this.filter = on; this.recent = []; }

  autoScale() {
    if (this.recent.length < this.fs) return;
    let lo = Infinity, hi = -Infinity, sum = 0;
    for (const v of this.recent) { if (v < lo) lo = v; if (v > hi) hi = v; sum += v; }
    const mean = sum / this.recent.length;
    // centre between the mean and the mid-range so tall R waves stay on screen
    this.center = this.filter ? (hi + lo) / 2 * 0.6 : (mean + (hi + lo) / 2) / 2;
    if (this.gainSetting === "auto") {
      const heightMm = this.trace.h / PX_PER_MM;
      const p2pMv = Math.max(0.2, (hi - lo) / 1000);
      const ideal = (heightMm * 0.62) / p2pMv;
      let g = GAINS[0];
      for (const c of GAINS) if (c <= ideal) g = c;
      if (g !== this.gain) { this.gain = g; this.redrawGrid(); }
    }
  }

  scaleLabel() {
    return `${this.speed} mm/s · ${this.gain} mm/mV${this.gainSetting === "auto" ? " (auto)" : ""}`;
  }

  // ---- drawing ------------------------------------------------------------

  redrawGrid() {
    const s = this.grid;
    if (!s || !s.w) return;
    const ctx = s.ctx;
    ctx.fillStyle = "#07130d";
    ctx.fillRect(0, 0, s.w, s.h);
    const minor = "rgba(57, 226, 138, 0.06)";
    const major = "rgba(57, 226, 138, 0.15)";
    for (let mm = 0, x = 0; x <= s.w; mm++, x = mm * PX_PER_MM) {
      ctx.fillStyle = mm % 5 === 0 ? major : minor;
      ctx.fillRect(Math.round(x), 0, 1, s.h);
    }
    const mid = s.h / 2;
    for (let mm = 0; mm * PX_PER_MM <= s.h / 2; mm++) {
      ctx.fillStyle = mm % 5 === 0 ? major : minor;
      ctx.fillRect(0, Math.round(mid - mm * PX_PER_MM), s.w, 1);
      ctx.fillRect(0, Math.round(mid + mm * PX_PER_MM), s.w, 1);
    }
    // 1 mV calibration pulse (0.2 s wide)
    const h = this.gain * PX_PER_MM;
    const w = 0.2 * this.speed * PX_PER_MM;
    const x0 = 8, base = s.h - 22;
    ctx.strokeStyle = "rgba(57, 226, 138, 0.55)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x0 - 6, base);
    ctx.lineTo(x0, base);
    ctx.lineTo(x0, base - h);
    ctx.lineTo(x0 + w, base - h);
    ctx.lineTo(x0 + w, base);
    ctx.lineTo(x0 + w + 6, base);
    ctx.stroke();
    ctx.fillStyle = "rgba(159, 220, 188, 0.8)";
    ctx.font = "11px -apple-system, sans-serif";
    ctx.fillText("1 mV", x0 + w + 10, base - h + 10);
  }

  resetTrace() {
    if (!this.trace || !this.trace.w) return;
    this.trace.clear();
    this.cursorX = 0;
    this.lastY = null;
  }

  frame(now) {
    requestAnimationFrame((t) => this.frame(t));
    const dt = Math.min(250, now - this.lastFrame);
    this.lastFrame = now;
    if (this.paused) return;

    const fs = this.fs;
    // Way behind (e.g. the tab was in the background): skip ahead instead of
    // redrawing several sweeps in one frame.
    if (this.queue.length > fs * 2.5) {
      this.queue.splice(0, this.queue.length - Math.round(fs * 1.2));
      this.budget = 0;
    }
    const q = this.queue.length;
    // H10 frames arrive in ~0.56 s bursts and the R-peak detector needs ~0.1 s
    // of look-ahead, so play out about 1 s behind live.
    const holdback = Math.round(fs * 0.3);
    if (this.buffering) {
      if (q < fs * 1.2) return;
      this.buffering = false;
      this.budget = 0;
    }
    if (q <= holdback) { this.buffering = true; return; }
    this.budget += (dt / 1000) * fs;
    let n = Math.min(q - holdback, Math.floor(this.budget));
    if (n <= 0) return;
    this.budget -= n;

    const s = this.trace;
    const ctx = s.ctx;
    const step = (this.speed * PX_PER_MM) / fs;
    const pxPerUv = (this.gain * PX_PER_MM) / 1000;
    const mid = s.h / 2;
    const yOf = (v) => Math.max(2, Math.min(s.h - 2, mid - (v - this.center) * pxPerUv));
    const gap = 18;
    const color = css("--ecg");
    const firstIndex = this.total - q;
    const peaks = [];

    ctx.lineWidth = 1.6;
    ctx.lineJoin = "round";
    ctx.strokeStyle = color;
    ctx.beginPath();
    let x = this.cursorX;
    let y = this.lastY;
    if (y !== null) ctx.moveTo(x, y);
    for (let i = 0; i < n; i++) {
      const v = this.queue[i];
      let nx = x + step;
      const ny = yOf(v);
      if (nx >= s.w) {
        ctx.stroke();
        ctx.beginPath();
        nx = 0;
        ctx.moveTo(0, ny);
      }
      ctx.clearRect(nx + 2, 0, gap, s.h);
      if (nx + 2 + gap > s.w) ctx.clearRect(0, 0, nx + 2 + gap - s.w, s.h);
      if (y === null) ctx.moveTo(nx, ny);
      else ctx.lineTo(nx, ny);
      if (this.showPeaks && this.marks.has(firstIndex + i)) peaks.push([nx, ny]);
      x = nx;
      y = ny;
    }
    ctx.stroke();
    this.queue.splice(0, n);
    this.cursorX = x;
    this.lastY = y;

    // drop marks that have scrolled past
    if (this.marks.size > 64) {
      const cutoff = this.total - this.queue.length;
      for (const k of this.marks) if (k < cutoff) this.marks.delete(k);
    }

    ctx.fillStyle = "rgba(228, 235, 242, 0.85)";
    for (const [px, py] of peaks) {
      const ty = Math.max(10, py - 12);
      ctx.beginPath();
      ctx.moveTo(px - 4, ty - 7);
      ctx.lineTo(px + 4, ty - 7);
      ctx.lineTo(px, ty - 1);
      ctx.closePath();
      ctx.fill();
    }
  }

  setPaused(p) {
    this.paused = p;
    if (!p) {
      // resume live: drop the backlog
      const keep = Math.round(this.fs * 1.0);
      if (this.queue.length > keep) this.queue.splice(0, this.queue.length - keep);
      this.budget = 0;
    }
  }
}
