import { Surface, plot, bars, extent, css, fmtClock, fmtDuration, niceTicks } from "./charts.js";
import { EcgMonitor } from "./ecg.js";
import {
  BANDS, breathingFromAcc, cadence, dfaAlpha1, dfaZone, frequencyDomain, isArtifact, mean, motion, timeDomain,
} from "./hrv.js";

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 0) => (v == null || !isFinite(v) ? "--" : v.toFixed(d));

// ------------------------------------------------------------------ settings

const settings = Object.assign(
  { age: null, maxHr: 190, restHr: 60, hrvWindow: 300, hrWindow: 300, accWindow: 10,
    ecgSpeed: 25, ecgGain: "auto", ecgFilter: true, ecgPeaks: true, accMode: 0, psdLog: 0 },
  JSON.parse(localStorage.getItem("h10-settings") || "{}"),
);
const saveSettings = () => localStorage.setItem("h10-settings", JSON.stringify(settings));

const ZONES = [
  { name: "Z1", lo: 0.5, hi: 0.6, color: "--z1", label: "Very light" },
  { name: "Z2", lo: 0.6, hi: 0.7, color: "--z2", label: "Light" },
  { name: "Z3", lo: 0.7, hi: 0.8, color: "--z3", label: "Moderate" },
  { name: "Z4", lo: 0.8, hi: 0.9, color: "--z4", label: "Hard" },
  { name: "Z5", lo: 0.9, hi: 1.01, color: "--z5", label: "Maximum" },
];
const zoneOf = (bpm) => {
  const p = bpm / settings.maxHr;
  for (let i = ZONES.length - 1; i >= 0; i--) if (p >= ZONES[i].lo) return i;
  return -1;
};

// --------------------------------------------------------------------- state

const S = {
  ws: null,
  clockOffset: 0, // server_time - Date.now()
  status: null,
  stats: null,
  hrT: [], hrV: [],
  lastHr: null, lastHrT: null, contact: null,
  hrSum: 0, hrCount: 0, hrMin: Infinity, hrMax: -Infinity,
  zoneSec: [0, 0, 0, 0, 0], belowSec: 0,
  beatT: [], beatRR: [], beatArt: [], clean: [], lastBeatT: null, beatsTotal: 0,
  accT: [], accX: [], accY: [], accZ: [], accM: [], accFs: 200,
  markers: [],
  ecgRR: null, ecgLastBeat: 0, ecgBeats: [], latency: null,
  analysis: {},
};

const now = () => Date.now() + S.clockOffset;

// --------------------------------------------------------------- ECG monitor

const ecg = new EcgMonitor($("ecgGrid"), $("ecgTrace"), {
  onBeat(rr) {
    S.ecgRR = rr;
    S.ecgLastBeat = performance.now();
    S.ecgBeats.push(now() / 1000);
    if (S.ecgBeats.length > 300) S.ecgBeats.splice(0, 100);
    const h = $("beatIcon");
    h.classList.add("beat");
    setTimeout(() => h.classList.remove("beat"), 120);
  },
});
ecg.setSpeed(settings.ecgSpeed);
ecg.setGain(settings.ecgGain);
ecg.setFilter(settings.ecgFilter);
ecg.showPeaks = settings.ecgPeaks;
$("ecgSpeed").value = String(settings.ecgSpeed);
$("ecgGain").value = String(settings.ecgGain);
$("ecgFilter").checked = settings.ecgFilter;
$("ecgPeaks").checked = settings.ecgPeaks;

$("ecgSpeed").onchange = (e) => { settings.ecgSpeed = +e.target.value; ecg.setSpeed(settings.ecgSpeed); saveSettings(); };
$("ecgGain").onchange = (e) => { settings.ecgGain = e.target.value; ecg.setGain(settings.ecgGain); saveSettings(); };
$("ecgFilter").onchange = (e) => { settings.ecgFilter = e.target.checked; ecg.setFilter(settings.ecgFilter); saveSettings(); };
$("ecgPeaks").onchange = (e) => { settings.ecgPeaks = e.target.checked; ecg.showPeaks = settings.ecgPeaks; saveSettings(); };
$("ecgPause").onclick = () => {
  ecg.setPaused(!ecg.paused);
  $("ecgPause").textContent = ecg.paused ? "Resume" : "Freeze";
};

// ------------------------------------------------------------------ charts

const charts = {
  hr: new Surface($("hrChart")),
  rr: new Surface($("rrChart")),
  poincare: new Surface($("poincareChart")),
  hist: new Surface($("histChart")),
  psd: new Surface($("psdChart")),
  acc: new Surface($("accChart")),
  level: new Surface($("levelChart")),
};

function segmented(id, key, after) {
  const el = $(id);
  for (const b of el.querySelectorAll("button")) {
    b.classList.toggle("on", +b.dataset.v === settings[key]);
    b.onclick = () => {
      settings[key] = +b.dataset.v;
      for (const o of el.querySelectorAll("button")) o.classList.toggle("on", o === b);
      saveSettings();
      if (after) after();
      drawFast();
    };
  }
}
segmented("hrWindow", "hrWindow");
segmented("accWindow", "accWindow");
segmented("accMode", "accMode");
segmented("psdScale", "psdLog", () => drawPsd());

// --------------------------------------------------------------- websocket

function send(obj) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
}

function connectWs() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  S.ws = ws;
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onclose = () => {
    setConn("offline", "Dashboard server offline: retrying…");
    setTimeout(connectWs, 1500);
  };
}

function handle(m) {
  switch (m.type) {
    case "hello": return onHello(m);
    case "status": return onStatus(m);
    case "hr": return ingestHr(m, true);
    case "ecg":
      S.latency = Math.max(0, now() - m.t);
      ecg.push(m.v, m.fs);
      return;
    case "acc": return ingestAcc(m);
    case "stats": S.stats = m; return;
    case "log": return addLog(m);
    case "marker": S.markers.push(m); return;
    case "scan": return showScan(m.devices);
  }
}

function resetData() {
  Object.assign(S, {
    hrT: [], hrV: [], lastHr: null, lastHrT: null, contact: null,
    hrSum: 0, hrCount: 0, hrMin: Infinity, hrMax: -Infinity,
    zoneSec: [0, 0, 0, 0, 0], belowSec: 0,
    beatT: [], beatRR: [], beatArt: [], clean: [], lastBeatT: null, beatsTotal: 0,
    markers: [],
  });
  $("log").innerHTML = "";
}

function onHello(m) {
  S.clockOffset = m.server_time - Date.now();
  resetData();
  for (const h of m.hr_history) ingestHr(h, false);
  for (const e of m.events) addLog(e);
  S.markers = [...m.markers];
  onStatus(m.status);
}

// ------------------------------------------------------------------ ingest

function ingestHr(m, live) {
  const t = m.t / 1000;
  if (S.lastHrT !== null && m.bpm > 0) {
    const dt = Math.min(2, Math.max(0, t - S.lastHrT));
    const z = zoneOf(m.bpm);
    if (z >= 0) S.zoneSec[z] += dt;
    else S.belowSec += dt;
  }
  S.lastHrT = t;
  if (m.bpm > 0) {
    S.hrT.push(t);
    S.hrV.push(m.bpm);
    S.lastHr = m.bpm;
    S.hrSum += m.bpm;
    S.hrCount++;
    S.hrMin = Math.min(S.hrMin, m.bpm);
    S.hrMax = Math.max(S.hrMax, m.bpm);
  }
  S.contact = m.contact;

  if (m.rr && m.rr.length) {
    const total = m.rr.reduce((a, b) => a + b, 0) / 1000;
    let start = t - total;
    // keep beat times continuous across packets when they line up
    if (S.lastBeatT !== null && Math.abs(start - S.lastBeatT) < 2.5) start = S.lastBeatT;
    let bt = start;
    for (const rr of m.rr) {
      bt += rr / 1000;
      const art = isArtifact(rr, S.clean);
      S.beatT.push(bt);
      S.beatRR.push(rr);
      S.beatArt.push(art);
      // reference for the artifact check: every recent plausible beat
      if (rr >= 300 && rr <= 2000) {
        S.clean.push(rr);
        if (S.clean.length > 9) S.clean.shift();
      }
      S.beatsTotal++;
    }
    S.lastBeatT = bt;
  }
  trim(S.hrT, [S.hrV], 4 * 3600);
  trim(S.beatT, [S.beatRR, S.beatArt], 4 * 3600);
  if (live) updateHrTiles();
}

function ingestAcc(m) {
  const n = m.v.length;
  const fs = m.fs;
  S.accFs = fs;
  const t = m.t / 1000;
  for (let i = 0; i < n; i++) {
    const [x, y, z] = m.v[i];
    S.accT.push(t - (n - 1 - i) / fs);
    S.accX.push(x);
    S.accY.push(y);
    S.accZ.push(z);
    S.accM.push(Math.sqrt(x * x + y * y + z * z));
  }
  trim(S.accT, [S.accX, S.accY, S.accZ, S.accM], 60);
}

function trim(times, others, keepSec) {
  if (!times.length) return;
  const cutoff = times[times.length - 1] - keepSec;
  if (times[0] >= cutoff) return;
  let k = 0;
  while (k < times.length && times[k] < cutoff) k++;
  if (k < 64 && k < times.length * 0.1) return; // batch the splices
  times.splice(0, k);
  for (const a of others) a.splice(0, k);
}

// ------------------------------------------------------------------ status

function setConn(state, text) {
  $("conn").dataset.state = state;
  $("connText").textContent = text;
}

function onStatus(st) {
  S.status = st;
  const d = st.device || {};
  const label = {
    idle: "Starting…",
    scanning: `Searching for ${st.target || "Polar H10"}…`,
    connecting: `Connecting to ${d.name || "sensor"}…`,
    connected: `${d.name || "Connected"}${st.demo ? " · demo" : ""}`,
    reconnecting: "Connection lost: reconnecting…",
    disconnected: "Disconnected",
  }[st.state] || st.state;
  setConn(st.state, label);
  $("metaBattery").textContent = d.battery != null ? `🔋 ${d.battery}%` : "";
  $("metaRssi").textContent = d.rssi != null ? `📶 ${d.rssi} dBm` : "";
  $("btnConnect").textContent = st.want_connected ? "Disconnect" : "Connect";
  const rec = st.recording || {};
  $("btnRecord").classList.toggle("on", !!rec.on);
  $("recText").textContent = rec.on ? "Stop" : "Record";
  $("recClock").hidden = !rec.on;
  $("recFolder").textContent = rec.on ? rec.folder.split("/").slice(-1)[0] : "";
  $("accInfo").textContent = `mG · ${st.acc.rate} Hz · ±${st.acc.range} G`;
  renderDevice();
}

// ------------------------------------------------------------------ controls

$("btnConnect").onclick = () => send({ cmd: S.status && S.status.want_connected ? "disconnect" : "connect" });
$("btnRecord").onclick = () => send({ cmd: "record", on: !(S.status && S.status.recording && S.status.recording.on) });
$("btnMarker").onclick = (e) => {
  const label = e.shiftKey ? prompt("Marker label") : null;
  send({ cmd: "marker", label: label || undefined });
};
$("btnScan").onclick = () => { $("scanList").innerHTML = `<span class="muted">Scanning…</span>`; send({ cmd: "scan" }); };
document.addEventListener("keydown", (e) => {
  if (e.target.matches("input, select, textarea") || e.metaKey || e.ctrlKey) return;
  if (e.key === "m" || e.key === "M") $("btnMarker").click();
  if (e.key === "r" || e.key === "R") $("btnRecord").click();
  if (e.key === " ") { e.preventDefault(); $("ecgPause").click(); }
});

function showScan(devices) {
  const el = $("scanList");
  if (!devices.length) { el.innerHTML = `<span class="muted">No Polar devices found</span>`; return; }
  el.innerHTML = "";
  for (const d of devices) {
    const row = document.createElement("div");
    row.className = "scan-item";
    row.innerHTML = `<div><div>${esc(d.name)}</div><div class="addr">${esc(d.address)} · ${d.rssi} dBm</div></div>`;
    const b = document.createElement("button");
    b.className = "btn btn-small";
    b.textContent = "Connect";
    b.onclick = () => send({ cmd: "connect", device: d.address });
    row.appendChild(b);
    el.appendChild(row);
  }
}

// settings dialog
const dlg = $("settingsDialog");
$("btnSettings").onclick = () => {
  $("setAge").value = settings.age || "";
  $("setMaxHr").value = settings.maxHr;
  $("setRestHr").value = settings.restHr;
  $("setHrvWindow").value = String(settings.hrvWindow);
  if (S.status) {
    $("setAccRate").value = String(S.status.acc.rate);
    $("setAccRange").value = String(S.status.acc.range);
  }
  dlg.showModal();
};
$("setAge").oninput = (e) => {
  const age = +e.target.value;
  if (age >= 10 && age <= 100) $("setMaxHr").value = Math.round(208 - 0.7 * age);
};
dlg.addEventListener("close", () => {
  if (dlg.returnValue !== "ok") return;
  settings.age = +$("setAge").value || null;
  settings.maxHr = +$("setMaxHr").value || settings.maxHr;
  settings.restHr = +$("setRestHr").value || settings.restHr;
  settings.hrvWindow = +$("setHrvWindow").value;
  saveSettings();
  const rate = +$("setAccRate").value, range = +$("setAccRange").value;
  if (S.status && (rate !== S.status.acc.rate || range !== S.status.acc.range)) {
    send({ cmd: "acc_settings", rate, range });
  }
  // zone times depend on max HR: recompute from history
  S.zoneSec = [0, 0, 0, 0, 0];
  S.belowSec = 0;
  for (let i = 1; i < S.hrT.length; i++) {
    const dt = Math.min(2, S.hrT[i] - S.hrT[i - 1]);
    const z = zoneOf(S.hrV[i]);
    if (z >= 0) S.zoneSec[z] += dt; else S.belowSec += dt;
  }
  analyse();
  drawFast();
});

// ------------------------------------------------------------------ log

function addLog(e) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="t">${fmtClock(e.t)}</span><span class="${e.level}">${esc(e.msg)}</span>`;
  const log = $("log");
  log.prepend(li);
  while (log.children.length > 150) log.lastChild.remove();
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// ------------------------------------------------------------------ tiles

function updateHrTiles() {
  $("hrValue").textContent = S.lastHr ?? "--";
  const z = S.lastHr ? zoneOf(S.lastHr) : -1;
  const chip = $("zoneChip");
  if (z >= 0) {
    chip.textContent = `${ZONES[z].name} · ${ZONES[z].label}`;
    chip.style.background = css(ZONES[z].color);
    chip.style.color = "#0a0e13";
  } else {
    chip.textContent = S.lastHr ? "Below Z1" : "Zone —";
    chip.style.background = "";
    chip.style.color = "";
  }
  $("hrRange").textContent = S.hrCount
    ? `min ${S.hrMin} · avg ${Math.round(S.hrSum / S.hrCount)} · max ${S.hrMax}`
    : "min — · avg — · max —";
  const pill = $("contactPill");
  pill.textContent = S.contact === false ? "no contact" : S.contact ? "skin contact" : "contact —";
  pill.className = "pill " + (S.contact === false ? "bad" : S.contact ? "ok" : "");
  $("ecgOverlay").hidden = S.contact !== false;

  const n = S.beatRR.length;
  if (n) {
    const rr = S.beatRR[n - 1];
    $("rrValue").textContent = Math.round(rr);
    $("instHr").textContent = Math.round(60000 / rr);
  }
  $("beatCount").textContent = `${S.beatsTotal.toLocaleString()} beats`;
}

// ------------------------------------------------------------------ analysis (every 2 s)

function windowBeats(sec) {
  const tEnd = S.beatT.length ? S.beatT[S.beatT.length - 1] : 0;
  let i = S.beatT.length;
  while (i > 0 && S.beatT[i - 1] >= tEnd - sec) i--;
  const t = [], rr = [];
  let art = 0;
  for (let k = i; k < S.beatT.length; k++) {
    if (S.beatArt[k]) { art++; continue; }
    t.push(S.beatT[k]);
    rr.push(S.beatRR[k]);
  }
  return { t, rr, art, total: S.beatT.length - i };
}

function accWindow(sec) {
  const n = S.accT.length;
  if (!n) return [];
  const tEnd = S.accT[n - 1];
  let i = n;
  while (i > 0 && S.accT[i - 1] >= tEnd - sec) i--;
  const out = [];
  for (let k = i; k < n; k++) out.push([S.accX[k], S.accY[k], S.accZ[k]]);
  return out;
}

function analyse() {
  const A = S.analysis;
  const w = windowBeats(settings.hrvWindow);
  A.win = w;
  A.td = timeDomain(w.rr);
  A.fd = frequencyDomain(w.t, w.rr);
  const w2 = windowBeats(120);
  A.dfa = w2.rr.length >= 64 ? dfaAlpha1(w2.rr) : NaN;

  A.motion = motion(accWindow(2), S.accFs);
  const m10 = motion(accWindow(10), S.accFs);
  A.cadence = m10 && m10.intensity > 90 ? cadence(m10.mags, S.accFs) : null;
  A.breathAcc = A.motion && A.motion.intensity < 60 ? breathingFromAcc(accWindow(40), S.accFs) : null;

  renderTiles();
  renderHrvTable();
  renderPosture();
  drawSlow();
}

function renderTiles() {
  const A = S.analysis;
  const td = A.td;
  $("hrvWindowLabel").textContent = `${settings.hrvWindow / 60} min`;
  $("rmssdValue").textContent = td ? fmt(td.rmssd) : "--";
  $("sdnnTile").textContent = td ? fmt(td.sdnn) : "--";
  $("lnRmssd").textContent = td ? fmt(td.lnRmssd, 2) : "--";
  const w = A.win;
  $("artifactPct").textContent = w && w.total ? `artifacts ${fmt((w.art / w.total) * 100, 1)}%` : "artifacts —";

  const dz = dfaZone(A.dfa);
  $("dfaValue").textContent = isFinite(A.dfa) ? A.dfa.toFixed(2) : "--";
  $("dfaValue").className = "big " + dz.cls;
  $("dfaText").textContent = dz.text;

  if (A.breathAcc) {
    $("breathValue").textContent = fmt(A.breathAcc.bpm, 1);
    $("breathSource").textContent = "chest motion";
    $("breathText").textContent = `peak ${fmt(A.breathAcc.prominence, 0)}× above noise`;
  } else if (A.fd && isFinite(A.fd.hfPeak)) {
    $("breathValue").textContent = fmt(A.fd.hfPeak * 60, 1);
    $("breathSource").textContent = "RSA (HF peak)";
    $("breathText").textContent = "From heart-rate variability";
  } else {
    $("breathValue").textContent = "--";
    $("breathSource").textContent = "est.";
    $("breathText").textContent = "Hold still for a reading";
  }

  const mo = A.motion;
  $("activityValue").textContent = mo ? mo.activity : "--";
  $("postureLabel").textContent = mo ? mo.posture : "—";
  $("intensityValue").textContent = mo ? fmt(mo.intensity) : "--";
  $("cadenceValue").textContent = A.cadence ? `${fmt(A.cadence)} spm` : "--";
}

function row(label, value, unit = "", hint = "") {
  return `<tr><td>${label}</td><td class="v">${value}</td><td class="u">${unit}</td>${hint ? `<td class="hint">${hint}</td>` : "<td></td>"}</tr>`;
}
const head = (t) => `<tr><th colspan="4">${t}</th></tr>`;

function renderHrvTable() {
  const { td, fd, dfa, win } = S.analysis;
  $("hrvInfo").textContent = win && win.rr.length
    ? `${win.rr.length} clean beats · ${fmt((win.t[win.t.length - 1] - win.t[0]) / 60, 1)} min`
    : "waiting for beats";
  let h = head("Time domain");
  h += row("Mean RR", fmt(td?.meanRR), "ms");
  h += row("Median RR", fmt(td?.medianRR), "ms");
  h += row("SDNN", fmt(td?.sdnn, 1), "ms");
  h += row("RMSSD", fmt(td?.rmssd, 1), "ms");
  h += row("ln RMSSD", fmt(td?.lnRmssd, 2), "");
  h += row("SDSD", fmt(td?.sdsd, 1), "ms");
  h += row("pNN50", fmt(td?.pnn50, 1), "%", td ? `${td.nn50} beats` : "");
  h += row("pNN20", fmt(td?.pnn20, 1), "%");
  h += row("CV of RR", fmt(td?.cvRR, 1), "%");
  h += row("Mean / SD HR", td ? `${fmt(td.meanHR, 1)} ± ${fmt(td.sdHR, 1)}` : "--", "bpm");
  h += row("Min / Max HR", td ? `${fmt(td.minHR)} / ${fmt(td.maxHR)}` : "--", "bpm");
  h += row("HRV triangular index", fmt(td?.triangular, 1), "");
  h += row("Stress index (Baevsky)", fmt(td?.stressIndex, 0), "", td ? `√SI ${fmt(Math.sqrt(td.stressIndex), 1)}` : "");
  h += head("Frequency domain");
  if (fd) {
    h += row("VLF power", fmt(fd.vlf, 0), "ms²", fd.reliableVlf ? `${fmt((fd.vlf / fd.total) * 100, 0)}%` : "needs 5 min");
    h += row("LF power", fmt(fd.lf, 0), "ms²", `${fmt((fd.lf / fd.total) * 100, 0)}% · peak ${fmt(fd.lfPeak, 3)} Hz`);
    h += row("HF power", fmt(fd.hf, 0), "ms²", `${fmt((fd.hf / fd.total) * 100, 0)}% · peak ${fmt(fd.hfPeak, 3)} Hz`);
    h += row("LF / HF n.u.", `${fmt(fd.lfNu)} / ${fmt(fd.hfNu)}`, "n.u.");
    h += row("LF/HF ratio", fmt(fd.lfhf, 2), "");
    h += row("Total power", fmt(fd.total, 0), "ms²");
  } else {
    h += `<tr><td colspan="4" class="muted">Needs at least 1 minute and 30 clean beats</td></tr>`;
  }
  h += head("Nonlinear");
  h += row("Poincaré SD1", fmt(td?.sd1, 1), "ms");
  h += row("Poincaré SD2", fmt(td?.sd2, 1), "ms");
  h += row("SD1 / SD2", fmt(td?.sd1sd2, 3), "");
  h += row("Ellipse area", fmt(td?.ellipseArea, 0), "ms²");
  h += row("DFA α1 (2 min)", isFinite(dfa) ? dfa.toFixed(3) : "--", "", dfaZone(dfa).text.split(" (")[0]);
  h += head("Data quality");
  h += row("Beats in window", win ? String(win.total) : "--", "");
  h += row("Artifacts / ectopics removed", win ? `${win.art} (${fmt(win.total ? (win.art / win.total) * 100 : 0, 1)}%)` : "--", "", win && win.total && win.art / win.total > 0.05 ? "<span class='warn'>> 5%: interpret with care</span>" : "");
  $("hrvTable").innerHTML = h;
  $("poincareInfo").textContent = td ? `SD1 ${fmt(td.sd1, 1)} · SD2 ${fmt(td.sd2, 1)} ms` : "SD1 — · SD2 —";
}

function renderPosture() {
  const mo = S.analysis.motion;
  $("tiltInfo").textContent = mo ? `tilt ${fmt(mo.tilt)}°` : "tilt —";
  let h = head("Orientation");
  h += row("Posture", mo ? mo.posture : "--");
  h += row("Tilt from vertical", mo ? fmt(mo.tilt) : "--", "°");
  h += row("Lean (Z axis)", mo ? fmt(mo.lean) : "--", "°");
  h += row("Side (Y axis)", mo ? fmt(mo.side) : "--", "°");
  h += row("Gravity |g|", mo ? fmt(mo.g) : "--", "mG");
  h += head("Motion");
  h += row("Activity", mo ? mo.activity : "--");
  h += row("Intensity (SD |a|)", mo ? fmt(mo.intensity) : "--", "mG");
  h += row("Cadence", S.analysis.cadence ? fmt(S.analysis.cadence) : "--", "spm");
  $("postureTable").innerHTML = h;
  drawLevel(mo);
}

function renderDevice() {
  const st = S.status;
  if (!st) return;
  const d = st.device || {};
  const info = d.info || {};
  let h = head("Sensor");
  h += row("Name", esc(d.name || "--"));
  h += row("Address", `<span style="font-size:10px">${esc(d.address || "--")}</span>`);
  h += row("Signal (RSSI)", d.rssi != null ? `${d.rssi}` : "--", "dBm", d.rssi != null ? (d.rssi > -70 ? "<span class='good'>good</span>" : d.rssi > -85 ? "<span class='warn'>fair</span>" : "<span class='bad'>weak</span>") : "");
  h += row("Battery", d.battery != null ? `${d.battery}` : "--", "%");
  h += row("Model", esc(info.model || "--"));
  h += row("Manufacturer", esc(info.manufacturer || "--"));
  h += row("Serial / ID", esc(info.serial || "--"));
  h += row("Firmware", esc(info.firmware || "--"));
  h += row("Hardware", esc(info.hardware || "--"));
  h += row("Software", esc(info.software || "--"));
  h += row("PMD streams", esc((d.features || []).join(", ") || "--"));
  h += head("Configuration");
  h += row("ECG", `${st.ecg.rate}`, "Hz", "14-bit, µV");
  h += row("Accelerometer", `${st.acc.rate}`, "Hz", `±${st.acc.range} G, 16-bit`);
  $("deviceTable").innerHTML = h;
}

function renderStreams() {
  const st = S.stats;
  const status = S.status;
  let h = head("Live rates");
  if (st && status) {
    const ok = (v, target) => (Math.abs(v - target) / target < 0.06 ? "good" : v > 0 ? "warn" : "bad");
    h += row("ECG", `<span class="${ok(st.ecg_hz, status.ecg.rate)}">${fmt(st.ecg_hz, 1)}</span>`, "Hz", `of ${status.ecg.rate}`);
    h += row("Accelerometer", `<span class="${ok(st.acc_hz, status.acc.rate)}">${fmt(st.acc_hz, 1)}</span>`, "Hz", `of ${status.acc.rate}`);
    h += row("Server → browser latency", fmt(S.latency), "ms");
    h += head("Counters");
    h += row("HR packets", st.counts.hr.toLocaleString());
    h += row("ECG frames / samples", `${st.counts.ecg_frames.toLocaleString()} / ${st.counts.ecg.toLocaleString()}`);
    h += row("ACC frames / samples", `${st.counts.acc_frames.toLocaleString()} / ${st.counts.acc.toLocaleString()}`);
    h += row("Parse errors", String(st.parse_errors), "", st.parse_errors ? "<span class='warn'>check log</span>" : "");
    h += row("Dropped to browser", String(st.dropped));
    h += row("Browser tabs", String(st.clients));
  }
  h += head("Signal quality");
  h += row("Skin contact", S.contact === false ? "<span class='bad'>lost</span>" : S.contact ? "<span class='good'>yes</span>" : "--");
  // agreement between the sensor's own beat detection and ours on the raw ECG
  const tNow = now() / 1000;
  const sensorBeats = S.beatT.filter((t) => t > tNow - 31 && t <= tNow - 1).length;
  const ecgBeats = S.ecgBeats.filter((t) => t > tNow - 31 && t <= tNow - 1).length;
  const agree = sensorBeats ? (1 - Math.abs(sensorBeats - ecgBeats) / sensorBeats) * 100 : NaN;
  h += row("Beats in 30 s: sensor / ECG", sensorBeats ? `${sensorBeats} / ${ecgBeats}` : "--", "",
    isFinite(agree) ? `<span class="${agree >= 95 ? "good" : agree >= 85 ? "warn" : "bad"}">${fmt(agree)}% match</span>` : "");
  if (st && st.recording && st.recording.on) {
    h += head("Recording");
    const r = st.recording.rows;
    h += row("Rows written", `${(r.ecg || 0).toLocaleString()} ECG · ${(r.acc || 0).toLocaleString()} ACC · ${(r.rr || 0).toLocaleString()} RR`);
    h += row("Folder", `<span style="font-size:10px">${esc(st.recording.folder)}</span>`);
  }
  $("streamTable").innerHTML = h;
}

function renderZones() {
  const total = S.zoneSec.reduce((a, b) => a + b, 0) + S.belowSec;
  const cur = S.lastHr ? zoneOf(S.lastHr) : -2;
  let h = "";
  for (let i = ZONES.length - 1; i >= 0; i--) {
    const z = ZONES[i];
    const sec = S.zoneSec[i];
    const pct = total ? (sec / total) * 100 : 0;
    const lo = Math.round(z.lo * settings.maxHr), hi = Math.min(settings.maxHr, Math.round(z.hi * settings.maxHr));
    h += `<div class="zone-row ${i === cur ? "current" : ""}">
      <span class="zone-name" style="color:${css(z.color)}">${z.name}</span>
      <div class="zone-bar"><div class="zone-fill" style="width:${pct}%;background:${css(z.color)}"></div>
        <span class="zone-range">${lo}–${hi} bpm · ${z.label}</span></div>
      <span class="zone-time">${fmtDuration(sec).replace(/^00:/, "")}</span></div>`;
  }
  const pctBelow = total ? (S.belowSec / total) * 100 : 0;
  h += `<div class="zone-row ${cur === -1 ? "current" : ""}"><span class="zone-name muted">&lt;Z1</span>
    <div class="zone-bar"><div class="zone-fill" style="width:${pctBelow}%;background:var(--line-2)"></div>
    <span class="zone-range">under ${Math.round(0.5 * settings.maxHr)} bpm · rest</span></div>
    <span class="zone-time">${fmtDuration(S.belowSec).replace(/^00:/, "")}</span></div>`;
  $("zones").innerHTML = h;
  $("maxHrLabel").textContent = `max HR ${settings.maxHr}`;
}

// ------------------------------------------------------------------ drawing

function markerLines(x0, x1) {
  return S.markers
    .filter((m) => m.t / 1000 >= x0 && m.t / 1000 <= x1)
    .map((m) => ({ x: m.t / 1000, color: css("--warn"), label: m.label }));
}

function drawHr() {
  const tNow = now() / 1000;
  const x0 = tNow - settings.hrWindow, x1 = tNow;
  const vis = [];
  for (let i = S.hrT.length - 1; i >= 0 && S.hrT[i] >= x0; i--) vis.push(S.hrV[i]);
  const [lo, hi] = extent(vis, 0.15, 20);
  const bands = ZONES.map((z) => ({
    y0: z.lo * settings.maxHr, y1: z.hi * settings.maxHr,
    color: css(z.color) + "14",
  }));
  plot(charts.hr, {
    x: [x0, x1], y: [lo, hi], bands,
    xFmt: (v) => fmtClock(v * 1000, settings.hrWindow <= 300),
    yFmt: (v) => String(Math.round(v)),
    vlines: markerLines(x0, x1),
    series: [{ xs: S.hrT, ys: S.hrV, color: css("--hr"), width: 2 }],
    empty: vis.length ? null : "Waiting for heart rate…",
  });
}

function drawRR() {
  const w = settings.hrvWindow;
  const tEnd = S.beatT.length ? Math.max(S.beatT[S.beatT.length - 1], now() / 1000 - 1) : now() / 1000;
  const x0 = tEnd - w, x1 = tEnd;
  let i = S.beatT.length;
  while (i > 0 && S.beatT[i - 1] >= x0) i--;
  const xs = S.beatT.slice(i), ys = S.beatRR.slice(i), arts = S.beatArt.slice(i);
  const cx = [], cy = [];
  xs.forEach((x, k) => { if (!arts[k]) { cx.push(x); cy.push(ys[k]); } });
  const [lo, hi] = extent(cy.length ? cy : ys, 0.12, 80);
  plot(charts.rr, {
    x: [x0, x1], y: [lo, hi],
    xFmt: (v) => fmtClock(v * 1000, w <= 300),
    yFmt: (v) => String(Math.round(v)),
    vlines: markerLines(x0, x1),
    series: [
      { xs: cx, ys: cy, color: css("--rr") + "aa", width: 1.2 },
      { xs, ys, color: css("--rr"), width: 0, dots: 2.2, dotColors: arts.map((a) => (a ? css("--art") : css("--rr"))) },
    ],
    empty: xs.length ? null : "Waiting for RR intervals…",
  });
}

function drawPoincare() {
  const s = charts.poincare;
  const w = S.analysis.win;
  const rr = w ? w.rr : [];
  if (rr.length < 3) {
    plot(s, { x: [500, 1200], y: [500, 1200], empty: "Waiting…" });
    return;
  }
  const xs = rr.slice(0, -1), ys = rr.slice(1);
  const [lo, hi] = extent(rr, 0.1, 100);
  const res = plot(s, {
    x: [lo, hi], y: [lo, hi], pad: { l: 40, b: 22 },
    yFmt: (v) => String(Math.round(v)), xFmt: (v) => String(Math.round(v)),
    series: [
      { xs: [lo, hi], ys: [lo, hi], color: css("--line-2"), width: 1 },
      { xs, ys, color: css("--hrv") + "99", width: 0, dots: 2 },
    ],
  });
  const td = S.analysis.td;
  if (!res || !td || !isFinite(td.sd2)) return;
  const { X, Y } = res;
  const m = mean(rr);
  const ctx = s.ctx;
  const sx = X(m + 1) - X(m); // px per ms
  ctx.save();
  ctx.translate(X(m), Y(m));
  ctx.rotate(-Math.PI / 4);
  ctx.strokeStyle = css("--rr");
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.ellipse(0, 0, Math.max(1, td.sd2 * sx), Math.max(1, td.sd1 * sx), 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(-td.sd2 * sx, 0); ctx.lineTo(td.sd2 * sx, 0);
  ctx.moveTo(0, -td.sd1 * sx); ctx.lineTo(0, td.sd1 * sx);
  ctx.stroke();
  ctx.restore();
}

function drawHist() {
  const w = S.analysis.win;
  const rr = w ? w.rr : [];
  if (!rr.length) {
    plot(charts.hist, { x: [500, 1200], y: [0, 1], empty: "Waiting…" });
    return;
  }
  const counts = new Map();
  for (const v of rr) {
    const k = Math.floor(v / 50);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const keys = [...counts.keys()];
  const kmin = Math.min(...keys) - 1, kmax = Math.max(...keys) + 2;
  const binsArr = [];
  for (let k = kmin; k < kmax; k++) binsArr.push({ x0: k * 50, x1: (k + 1) * 50, v: counts.get(k) || 0 });
  const ymax = Math.max(...binsArr.map((b) => b.v));
  bars(charts.hist, binsArr, {
    x: [kmin * 50, kmax * 50], y: [0, ymax * 1.1],
    color: css("--rr"), pad: { l: 32 },
    xFmt: (v) => String(Math.round(v)), yFmt: (v) => String(Math.round(v)),
    yTicks: niceTicks(0, ymax * 1.1, 4).filter((v) => Number.isInteger(v)),
  });
}

function drawPsd() {
  const fd = S.analysis.fd;
  if (!fd) {
    plot(charts.psd, {
      x: [0, 0.5], y: [0, 1],
      xBands: bandShading(),
      empty: "Collecting RR data: the spectrum appears after ~1 minute",
    });
    return;
  }
  const log = settings.psdLog === 1;
  const max = Math.max(...fd.power);
  const yTop = log ? Math.log10(max) + 0.3 : max * 1.12;
  const yBot = log ? yTop - 4.3 : 0;
  const tr = (p) => (log ? Math.max(yBot, Math.log10(Math.max(p, 1e-9))) : p);
  const series = [];
  for (const [key, color] of [["vlf", "--vlf"], ["lf", "--lf"], ["hf", "--hf"]]) {
    const [a, b] = BANDS[key];
    const xs = [], ys = [];
    fd.freqs.forEach((f, i) => { if (f >= a - 1e-9 && f <= b + 0.0025) { xs.push(f); ys.push(tr(fd.power[i])); } });
    series.push({ xs, ys, color: css(color), width: 0, area: css(color) + "55", base: yBot });
  }
  series.push({ xs: fd.freqs, ys: fd.power.map(tr), color: css("--text"), width: 1.3 });
  const compact = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v * 10) / 10));
  plot(charts.psd, {
    x: [0, 0.5], y: [yBot, yTop],
    xBands: bandShading(), series,
    yTicks: log ? niceTicks(Math.ceil(yBot), Math.floor(yTop), 5).filter(Number.isInteger) : undefined,
    xFmt: (v) => `${v.toFixed(2)} Hz`,
    yFmt: (v) => (log ? compact(Math.pow(10, v)) : compact(v)),
    vlines: [
      isFinite(fd.lfPeak) && { x: fd.lfPeak, color: css("--lf"), label: `LF ${fd.lfPeak.toFixed(3)}` },
      isFinite(fd.hfPeak) && { x: fd.hfPeak, color: css("--hf"), label: `HF ${fd.hfPeak.toFixed(3)} · ${(fd.hfPeak * 60).toFixed(1)}/min` },
    ].filter(Boolean),
    pad: { l: 48 },
  });
}

function bandShading() {
  return [
    { x0: BANDS.vlf[0], x1: BANDS.vlf[1], color: "rgba(255,255,255,0.02)", label: "VLF" },
    { x0: BANDS.lf[0], x1: BANDS.lf[1], color: "rgba(246,177,60,0.05)", label: "LF" },
    { x0: BANDS.hf[0], x1: BANDS.hf[1], color: "rgba(78,161,255,0.05)", label: "HF" },
  ];
}

function highPass(arr, from, win) {
  // subtract a centred moving average (removes gravity / posture)
  const out = new Array(arr.length - from);
  const half = Math.max(1, Math.floor(win / 2));
  let sum = 0, a = from, b = from;
  for (let k = from; k < arr.length; k++) {
    while (b < arr.length && b <= k + half) sum += arr[b++];
    while (a < k - half) sum -= arr[a++];
    out[k - from] = arr[k] - sum / (b - a);
  }
  return out;
}

function smooth(arr, win) {
  if (win <= 1) return arr;
  const out = new Array(arr.length);
  let sum = 0;
  for (let k = 0; k < arr.length; k++) {
    sum += arr[k];
    if (k >= win) sum -= arr[k - win];
    out[k] = sum / Math.min(k + 1, win);
  }
  return out;
}

function drawAcc() {
  const n = S.accT.length;
  const tEnd = n ? S.accT[n - 1] : now() / 1000;
  const x0 = tEnd - settings.accWindow, x1 = tEnd;
  let i = n;
  while (i > 0 && S.accT[i - 1] >= x0) i--;
  const from = Math.max(0, i - 3 * S.accFs); // extra history for the filter
  const xs = S.accT.slice(from);
  let ax, ay, az, am;
  if (settings.accMode === 1) {
    // band-pass: remove gravity (5 s high-pass) and sensor noise (0.1 s smoothing)
    const bp = (a) => smooth(highPass(a, from, 5 * S.accFs), Math.round(S.accFs * 0.1));
    [ax, ay, az, am] = [S.accX, S.accY, S.accZ, S.accM].map(bp);
  } else {
    [ax, ay, az, am] = [S.accX, S.accY, S.accZ, S.accM].map((a) => a.slice(from));
  }
  const vals = [];
  for (let k = i - from; k < xs.length; k += 4) vals.push(ax[k], ay[k], az[k], am[k]);
  const [lo, hi] = extent(vals, 0.08, settings.accMode === 1 ? 20 : 300);
  plot(charts.acc, {
    x: [x0, x1], y: [lo, hi], pad: { l: 52 },
    xFmt: (v) => `${(v - x1).toFixed(0)} s`,
    yFmt: (v) => String(Math.round(v)),
    series: [
      { xs, ys: am, color: css("--mag") + "88", width: 1 },
      { xs, ys: ax, color: css("--x"), width: 1.3 },
      { xs, ys: ay, color: css("--y"), width: 1.3 },
      { xs, ys: az, color: css("--z"), width: 1.3 },
    ],
    empty: n ? null : "Waiting for accelerometer…",
  });
}

function renderEcgReadout() {
  $("ecgUv").textContent = ecg.lastValue == null ? "--" : ecg.lastValue;
  $("ecgHz").textContent = S.stats ? fmt(S.stats.ecg_hz, 1) : "--";
  const fresh = performance.now() - S.ecgLastBeat < 3000;
  $("ecgRr").textContent = fresh ? fmt(S.ecgRR) : "--";
  $("ecgScale").textContent = ecg.scaleLabel();
}

function drawLevel(mo) {
  const s = charts.level;
  const ctx = s.ctx;
  s.clear();
  const cx = s.w / 2, cy = s.h / 2, R = Math.min(cx, cy) - 14;
  ctx.strokeStyle = css("--line-2");
  ctx.fillStyle = css("--faint");
  ctx.font = "10px -apple-system, sans-serif";
  ctx.textAlign = "center";
  for (const deg of [15, 30, 45, 60]) {
    ctx.beginPath();
    ctx.arc(cx, cy, (deg / 60) * R, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillText("30°", cx + (30 / 60) * R * 0.71 + 8, cy - (30 / 60) * R * 0.71);
  ctx.beginPath();
  ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
  ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
  ctx.stroke();
  ctx.fillText("+Z", cx, cy - R - 3);
  ctx.fillText("+Y", cx + R + 8, cy + 3);
  if (!mo) return;
  const clamp = (v) => Math.max(-60, Math.min(60, v));
  const bx = cx + (clamp(mo.side) / 60) * R;
  const by = cy - (clamp(mo.lean) / 60) * R;
  const color = mo.tilt < 30 ? css("--ok") : mo.tilt < 60 ? css("--warn") : css("--bad");
  ctx.fillStyle = color + "55";
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(bx, by, 11, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.lineWidth = 1;
}

function drawFast() {
  drawHr();
  drawRR();
  drawAcc();
}

function drawSlow() {
  drawPoincare();
  drawHist();
  drawPsd();
  renderZones();
  renderStreams();
}

function tickClock() {
  const st = S.status;
  $("sessionTime").textContent = st && st.connected_since && st.state === "connected"
    ? fmtDuration((now() - st.connected_since) / 1000) : "--:--:--";
  if (st && st.recording && st.recording.on) {
    $("recTime").textContent = fmtDuration(now() / 1000 - st.recording.started);
  }
}

setInterval(drawFast, 250);
setInterval(analyse, 2000);
setInterval(tickClock, 500);
setInterval(renderEcgReadout, 250);
setInterval(() => { if (S.stats) renderStreams(); }, 1000);

window.h10 = { S, ecg, settings }; // handy for poking at state from the console
connectWs();
analyse();
