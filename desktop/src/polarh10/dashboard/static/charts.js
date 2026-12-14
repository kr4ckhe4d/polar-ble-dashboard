// Small canvas charting helpers: crisp on HiDPI screens, no dependencies.

export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class Surface {
  constructor(canvas, onResize) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onResize = onResize;
    this.w = 0;
    this.h = 0;
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    if (w === this.w && h === this.h && this.dpr === dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // resizing wipes the canvas: repaint straight away instead of waiting for new data
    if (this.onResize) this.onResize(this);
    else if (this.redraw) this.redraw();
  }

  clear() {
    this.ctx.clearRect(0, 0, this.w, this.h);
  }
}

export function niceTicks(lo, hi, count = 5) {
  if (!isFinite(lo) || !isFinite(hi) || hi <= lo) return [lo];
  const span = hi - lo;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
  const ticks = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(+v.toFixed(10));
  return ticks;
}

export function extent(values, pad = 0.08, minSpan = 1) {
  let lo = Infinity, hi = -Infinity;
  for (const v of values) {
    if (v == null || !isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!isFinite(lo)) return [0, 1];
  if (hi - lo < minSpan) {
    const mid = (hi + lo) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }
  const p = (hi - lo) * pad;
  return [lo - p, hi + p];
}

export function fmtClock(ms, withSeconds = true) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
}

export function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Generic XY plot.
 * opt: { x:[x0,x1], y:[y0,y1], pad:{l,r,t,b}, xTicks, yTicks, xFmt, yFmt,
 *        bands:[{y0,y1,color}], xBands:[{x0,x1,color,label}], vlines:[{x,color,label}],
 *        series:[{xs,ys,color,width,dots,dotColors,area}], empty: "text" }
 */
export function plot(s, opt) {
  s.redraw = () => plot(s, opt);
  const ctx = s.ctx;
  s.clear();
  const pad = Object.assign({ l: 44, r: 10, t: 8, b: 22 }, opt.pad || {});
  const W = s.w - pad.l - pad.r;
  const H = s.h - pad.t - pad.b;
  if (W <= 10 || H <= 10) return null;
  const [x0, x1] = opt.x;
  const [y0, y1] = opt.y;
  const X = (v) => pad.l + ((v - x0) / (x1 - x0 || 1)) * W;
  const Y = (v) => pad.t + H - ((v - y0) / (y1 - y0 || 1)) * H;
  const grid = css("--line");
  const faint = css("--faint");

  ctx.save();
  ctx.font = "11px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";

  // horizontal bands (e.g. HR zones)
  for (const b of opt.bands || []) {
    const ya = Y(Math.min(Math.max(b.y1, y0), y1));
    const yb = Y(Math.max(Math.min(b.y0, y1), y0));
    if (yb > ya) {
      ctx.fillStyle = b.color;
      ctx.fillRect(pad.l, ya, W, yb - ya);
    }
  }
  // vertical bands (e.g. frequency bands)
  for (const b of opt.xBands || []) {
    const xa = X(Math.max(b.x0, x0)), xb = X(Math.min(b.x1, x1));
    if (xb > xa) {
      ctx.fillStyle = b.color;
      ctx.fillRect(xa, pad.t, xb - xa, H);
      if (b.label) {
        ctx.fillStyle = faint;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(b.label, xa + 4, pad.t + H - 6);
      }
    }
  }

  // grid + y labels
  ctx.strokeStyle = grid;
  ctx.lineWidth = 1;
  ctx.fillStyle = faint;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yFmt = opt.yFmt || ((v) => String(Math.round(v * 100) / 100));
  for (const v of opt.yTicks || niceTicks(y0, y1, Math.max(2, Math.floor(H / 40)))) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(pad.l + W, y);
    ctx.stroke();
    ctx.fillText(yFmt(v), pad.l - 6, y);
  }
  // x labels
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const xFmt = opt.xFmt || ((v) => String(Math.round(v * 100) / 100));
  const xt = opt.xTicks || niceTicks(x0, x1, Math.max(2, Math.floor(W / 90)));
  for (const v of xt) {
    const x = Math.round(X(v)) + 0.5;
    if (x < pad.l - 1 || x > pad.l + W + 1) continue;
    ctx.strokeStyle = grid;
    ctx.beginPath();
    ctx.moveTo(x, pad.t + H);
    ctx.lineTo(x, pad.t + H + 4);
    ctx.stroke();
    ctx.fillText(xFmt(v), x, pad.t + H + 6);
  }

  // clip plotting area
  ctx.beginPath();
  ctx.rect(pad.l, pad.t, W, H);
  ctx.clip();

  for (const v of opt.vlines || []) {
    const x = Math.round(X(v.x)) + 0.5;
    ctx.strokeStyle = v.color || faint;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, pad.t);
    ctx.lineTo(x, pad.t + H);
    ctx.stroke();
    ctx.setLineDash([]);
    if (v.label) {
      ctx.fillStyle = v.color || faint;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(v.label, x + 3, pad.t + 2);
    }
  }

  for (const sr of opt.series || []) drawSeries(ctx, sr, X, Y, W, x0, x1);

  ctx.restore();

  if (opt.empty) {
    ctx.save();
    ctx.fillStyle = faint;
    ctx.font = "12px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(opt.empty, pad.l + W / 2, pad.t + H / 2);
    ctx.restore();
  }
  return { X, Y, pad, W, H };
}

function drawSeries(ctx, sr, X, Y, W, x0, x1) {
  const { xs, ys } = sr;
  const n = xs.length;
  if (!n) return;
  // visible slice
  let a = 0, b = n - 1;
  while (a < n - 1 && xs[a + 1] < x0) a++;
  while (b > 0 && xs[b - 1] > x1) b--;

  if (sr.area) {
    ctx.fillStyle = sr.area;
    ctx.beginPath();
    ctx.moveTo(X(xs[a]), Y(sr.base ?? 0));
    for (let i = a; i <= b; i++) ctx.lineTo(X(xs[i]), Y(ys[i]));
    ctx.lineTo(X(xs[b]), Y(sr.base ?? 0));
    ctx.closePath();
    ctx.fill();
  }

  if (sr.width !== 0) {
    ctx.strokeStyle = sr.color;
    ctx.lineWidth = sr.width || 1.5;
    ctx.lineJoin = "round";
    ctx.beginPath();
    const count = b - a + 1;
    if (count > W * 2) {
      // min/max decimation per pixel column keeps spikes visible
      const perPx = count / W;
      for (let px = 0; px < W; px++) {
        const i0 = a + Math.floor(px * perPx), i1 = Math.min(b, a + Math.floor((px + 1) * perPx));
        let lo = Infinity, hi = -Infinity;
        for (let i = i0; i <= i1; i++) {
          const v = ys[i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        const x = X(xs[i0]);
        if (px === 0) ctx.moveTo(x, Y(lo));
        else ctx.lineTo(x, Y(lo));
        ctx.lineTo(x, Y(hi));
      }
    } else {
      let started = false;
      for (let i = a; i <= b; i++) {
        const y = ys[i];
        if (y == null || !isFinite(y)) { started = false; continue; }
        if (!started) { ctx.moveTo(X(xs[i]), Y(y)); started = true; }
        else ctx.lineTo(X(xs[i]), Y(y));
      }
    }
    ctx.stroke();
  }

  if (sr.dots) {
    const r = sr.dots;
    for (let i = a; i <= b; i++) {
      ctx.fillStyle = sr.dotColors ? sr.dotColors[i] : sr.color;
      ctx.beginPath();
      ctx.arc(X(xs[i]), Y(ys[i]), r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

/** Bar chart (histogram). bins: [{x0,x1,v}] */
export function bars(s, bins, opt) {
  s.redraw = () => bars(s, bins, opt);
  const res = plot(s, { ...opt, series: [] });
  if (!res) return;
  const { X, Y, pad, W, H } = res;
  const ctx = s.ctx;
  ctx.save();
  ctx.beginPath();
  ctx.rect(pad.l, pad.t, W, H);
  ctx.clip();
  for (const b of bins) {
    const xa = X(b.x0) + 1, xb = X(b.x1) - 1;
    const y = Y(b.v);
    ctx.fillStyle = b.color || opt.color;
    ctx.fillRect(xa, y, Math.max(1, xb - xa), Y(0) - y);
  }
  ctx.restore();
}
