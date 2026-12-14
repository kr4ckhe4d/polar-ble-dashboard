// Heart-rate-variability and motion analytics. Pure functions: no DOM.
// RR inputs are in milliseconds; beat times in seconds.

export const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

export function std(a, ddof = 1) {
  if (a.length <= ddof) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / (a.length - ddof));
}

export function median(a) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Flag implausible RR values: outside 300–2000 ms, or more than `tol` away
 * from the median of the previous beats (ectopic or missed beats).
 * `previous` must hold ALL recent beats, flagged or not: comparing only with
 * accepted beats would lock up after a genuine fast change in heart rate.
 */
export function isArtifact(rr, previous, tol = 0.2) {
  if (rr < 300 || rr > 2000) return true;
  if (previous.length < 5) return false;
  const m = median(previous.slice(-9));
  return Math.abs(rr - m) > tol * m;
}

/** Time-domain and Poincaré metrics (Task Force 1996 definitions). */
export function timeDomain(rr) {
  const n = rr.length;
  if (n < 3) return null;
  const diffs = [];
  for (let i = 1; i < n; i++) diffs.push(rr[i] - rr[i - 1]);
  const sdnn = std(rr);
  const rmssd = Math.sqrt(mean(diffs.map((d) => d * d)));
  const sdsd = std(diffs);
  const nn50 = diffs.filter((d) => Math.abs(d) > 50).length;
  const nn20 = diffs.filter((d) => Math.abs(d) > 20).length;
  const hrs = rr.map((v) => 60000 / v);
  const sd1 = Math.sqrt(0.5) * sdsd;
  const sd2sq = 2 * sdnn * sdnn - 0.5 * sdsd * sdsd;
  const sd2 = sd2sq > 0 ? Math.sqrt(sd2sq) : NaN;

  // HRV triangular index: total beats / height of 1/128 s histogram
  const bin = 1000 / 128;
  const counts = new Map();
  for (const v of rr) {
    const k = Math.floor(v / bin);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const tri = n / Math.max(...counts.values());

  // Baevsky stress index with 50 ms bins: AMo / (2 · Mo · MxDMn)
  const counts50 = new Map();
  for (const v of rr) {
    const k = Math.floor(v / 50);
    counts50.set(k, (counts50.get(k) || 0) + 1);
  }
  let modeK = 0, modeC = -1;
  for (const [k, c] of counts50) if (c > modeC) { modeC = c; modeK = k; }
  const mo = ((modeK + 0.5) * 50) / 1000; // s
  const amo = (modeC / n) * 100; // %
  const mxdmn = (Math.max(...rr) - Math.min(...rr)) / 1000; // s
  const stress = mxdmn > 0 ? amo / (2 * mo * mxdmn) : NaN;

  return {
    n,
    meanRR: mean(rr),
    medianRR: median(rr),
    sdnn,
    rmssd,
    lnRmssd: Math.log(rmssd),
    sdsd,
    nn50,
    pnn50: (nn50 / diffs.length) * 100,
    pnn20: (nn20 / diffs.length) * 100,
    meanHR: mean(hrs),
    minHR: Math.min(...hrs),
    maxHR: Math.max(...hrs),
    sdHR: std(hrs),
    cvRR: (sdnn / mean(rr)) * 100,
    triangular: tri,
    stressIndex: stress,
    sd1,
    sd2,
    sd1sd2: sd1 / sd2,
    ellipseArea: Math.PI * sd1 * sd2,
  };
}

/**
 * Lomb–Scargle periodogram for unevenly sampled RR series.
 * Scaled so the spectrum integrates to the series variance (ms²),
 * which makes band powers comparable with FFT-based tools.
 */
export function lombScargle(t, y, freqs) {
  const n = t.length;
  const m = mean(y);
  const yc = y.map((v) => v - m);
  const variance = yc.reduce((s, v) => s + v * v, 0) / n;
  const p = new Float64Array(freqs.length);
  for (let k = 0; k < freqs.length; k++) {
    const w = 2 * Math.PI * freqs[k];
    let s2 = 0, c2 = 0;
    for (let i = 0; i < n; i++) {
      s2 += Math.sin(2 * w * t[i]);
      c2 += Math.cos(2 * w * t[i]);
    }
    const tau = Math.atan2(s2, c2) / (2 * w);
    let yc_cos = 0, yc_sin = 0, cc = 0, ss = 0;
    for (let i = 0; i < n; i++) {
      const a = w * (t[i] - tau);
      const c = Math.cos(a), s = Math.sin(a);
      yc_cos += yc[i] * c;
      yc_sin += yc[i] * s;
      cc += c * c;
      ss += s * s;
    }
    p[k] = 0.5 * ((yc_cos * yc_cos) / (cc || 1) + (yc_sin * yc_sin) / (ss || 1));
  }
  // normalise: integral of PSD over [0, fmax] equals variance
  const df = freqs.length > 1 ? freqs[1] - freqs[0] : 1;
  const area = p.reduce((s, v) => s + v, 0) * df;
  const scale = area > 0 ? variance / area : 0;
  return { power: Array.from(p, (v) => v * scale), variance };
}

export const BANDS = { vlf: [0.0033, 0.04], lf: [0.04, 0.15], hf: [0.15, 0.4] };

export function frequencyDomain(beatTimes, rr) {
  if (rr.length < 30) return null;
  const duration = beatTimes[beatTimes.length - 1] - beatTimes[0];
  if (duration < 60) return null;
  // detrend linearly so very slow drift doesn't swamp VLF/LF
  const n = rr.length;
  const tm = mean(beatTimes), ym = mean(rr);
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (beatTimes[i] - tm) * (rr[i] - ym);
    den += (beatTimes[i] - tm) ** 2;
  }
  const slope = den ? num / den : 0;
  const y = rr.map((v, i) => v - slope * (beatTimes[i] - tm));

  const freqs = [];
  for (let f = 0.0033; f <= 0.5; f += 0.0025) freqs.push(f);
  const { power } = lombScargle(beatTimes, y, freqs);
  const df = freqs[1] - freqs[0];
  const band = ([a, b]) => {
    let s = 0, peak = NaN, peakP = -1;
    for (let i = 0; i < freqs.length; i++) {
      if (freqs[i] >= a && freqs[i] < b) {
        s += power[i] * df;
        if (power[i] > peakP) { peakP = power[i]; peak = freqs[i]; }
      }
    }
    return { power: s, peak };
  };
  const vlf = band(BANDS.vlf), lf = band(BANDS.lf), hf = band(BANDS.hf);
  const total = vlf.power + lf.power + hf.power;
  return {
    freqs,
    power,
    duration,
    vlf: vlf.power,
    lf: lf.power,
    hf: hf.power,
    total,
    lfPeak: lf.peak,
    hfPeak: hf.peak,
    lfNu: (lf.power / (lf.power + hf.power)) * 100,
    hfNu: (hf.power / (lf.power + hf.power)) * 100,
    lfhf: lf.power / hf.power,
    reliableVlf: duration >= 250,
  };
}

/** Detrended fluctuation analysis, short-term exponent α1 (box sizes 4–16 beats). */
export function dfaAlpha1(rr, minBox = 4, maxBox = 16) {
  const n = rr.length;
  if (n < maxBox * 4) return NaN;
  const m = mean(rr);
  const y = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += rr[i] - m; y[i] = acc; }
  const logN = [], logF = [];
  for (let box = minBox; box <= maxBox; box++) {
    const boxes = Math.floor(n / box);
    if (boxes < 2) continue;
    let sum = 0;
    // forward and backward segmentation uses every beat
    for (const offset of [0, n - boxes * box]) {
      for (let b = 0; b < boxes; b++) {
        const s0 = offset + b * box;
        // linear fit in the box
        let sx = 0, sy = 0, sxx = 0, sxy = 0;
        for (let i = 0; i < box; i++) {
          const v = y[s0 + i];
          sx += i; sy += v; sxx += i * i; sxy += i * v;
        }
        const den = box * sxx - sx * sx;
        const a = den ? (box * sxy - sx * sy) / den : 0;
        const c = (sy - a * sx) / box;
        for (let i = 0; i < box; i++) {
          const r = y[s0 + i] - (a * i + c);
          sum += r * r;
        }
      }
    }
    const F = Math.sqrt(sum / (2 * boxes * box));
    if (F > 0) { logN.push(Math.log(box)); logF.push(Math.log(F)); }
  }
  if (logN.length < 3) return NaN;
  const mx = mean(logN), my = mean(logF);
  let num = 0, den = 0;
  for (let i = 0; i < logN.length; i++) {
    num += (logN[i] - mx) * (logF[i] - my);
    den += (logN[i] - mx) ** 2;
  }
  return num / den;
}

export function dfaZone(a) {
  if (!isFinite(a)) return { text: "Needs ~2 min of clean beats", cls: "" };
  if (a > 1.0) return { text: "Easy · well below aerobic threshold", cls: "good" };
  if (a > 0.75) return { text: "Below aerobic threshold (α1 > 0.75)", cls: "good" };
  if (a > 0.5) return { text: "Between aerobic & anaerobic thresholds", cls: "warn" };
  return { text: "Above anaerobic threshold (α1 < 0.5)", cls: "bad" };
}

/**
 * Breathing rate from chest movement. `samples` are [x,y,z] mG at `fs`.
 * Decimates to 5 Hz, then finds the strongest periodicity between 6 and
 * 40 breaths/min on any axis. Returns null if there's no clear peak.
 */
export function breathingFromAcc(samples, fs) {
  const step = Math.max(1, Math.round(fs / 5));
  const dfs = fs / step;
  const axes = [[], [], []];
  for (let i = 0; i + step <= samples.length; i += step) {
    for (let a = 0; a < 3; a++) {
      let s = 0;
      for (let k = 0; k < step; k++) s += samples[i + k][a];
      axes[a].push(s / step);
    }
  }
  const n = axes[0].length;
  if (n < dfs * 20) return null;
  let best = { power: 0 };
  for (const sig of axes) {
    // remove linear trend
    const tm = (n - 1) / 2, ym = mean(sig);
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) { num += (i - tm) * (sig[i] - ym); den += (i - tm) ** 2; }
    const slope = num / den;
    const y = sig.map((v, i) => v - ym - slope * (i - tm));
    const spec = [];
    for (let bpm = 6; bpm <= 40; bpm += 0.5) {
      const w = (2 * Math.PI * (bpm / 60)) / dfs;
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) { re += y[i] * Math.cos(w * i); im += y[i] * Math.sin(w * i); }
      spec.push({ bpm, p: re * re + im * im });
    }
    const avg = mean(spec.map((s) => s.p));
    const peak = spec.reduce((a, b) => (b.p > a.p ? b : a));
    const prominence = peak.p / avg;
    if (prominence > 4 && peak.p > best.power) best = { bpm: peak.bpm, power: peak.p, prominence };
  }
  return best.bpm ? best : null;
}

/** Posture & motion from a window of [x,y,z] mG samples. */
export function motion(samples, fs) {
  if (samples.length < fs) return null;
  let mx = 0, my = 0, mz = 0;
  const mags = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const [x, y, z] = samples[i];
    mx += x; my += y; mz += z;
    mags[i] = Math.sqrt(x * x + y * y + z * z);
  }
  const k = samples.length;
  mx /= k; my /= k; mz /= k;
  const g = Math.sqrt(mx * mx + my * my + mz * mz) || 1;
  // H10 worn upright reads about -1 g on X
  const tilt = (Math.acos(Math.max(-1, Math.min(1, -mx / g))) * 180) / Math.PI;
  const lean = (Math.asin(Math.max(-1, Math.min(1, mz / g))) * 180) / Math.PI;
  const side = (Math.asin(Math.max(-1, Math.min(1, my / g))) * 180) / Math.PI;
  const intensity = std(mags);
  let activity = "Still";
  if (intensity > 250) activity = "Vigorous";
  else if (intensity > 90) activity = "Moderate";
  else if (intensity > 25) activity = "Light";
  let posture = "Upright";
  if (tilt > 60) posture = "Lying";
  else if (tilt > 30) posture = "Reclined";
  return { mean: [mx, my, mz], g, tilt, lean, side, intensity, activity, posture, mags };
}

/** Step cadence (steps/min) from acceleration magnitude peaks. */
export function cadence(mags, fs) {
  if (mags.length < fs * 4) return null;
  const m = mean(mags);
  const sd = std(mags);
  if (sd < 60) return null;
  const thr = m + 0.6 * sd;
  const refractory = Math.round(fs * 0.25);
  let steps = 0, last = -refractory;
  for (let i = 1; i < mags.length - 1; i++) {
    if (mags[i] > thr && mags[i] >= mags[i - 1] && mags[i] > mags[i + 1] && i - last >= refractory) {
      steps++;
      last = i;
    }
  }
  return (steps / (mags.length / fs)) * 60;
}
