// ===== MaM Lab UI: sources, recording, live display, guided tests, Dreem sync (uses MaMCore) =====
(() => {
'use strict';
const C = MaMCore, $ = id => document.getElementById(id);
// Test hooks: speed up replay / demo time and shorten test steps.
const T = window.__mamTest = Object.assign({ replaySpeed: 1, demoSpeed: 1, stepScale: 1, demoFlip: false, clockMinS: 20, clockBlockS: 5 }, window.__mamTest || {});
const MODES = { emg: { name: 'EMG', title: 'Muscle' }, eog: { name: 'EOG', title: 'Eyes' }, ecg: { name: 'ECG', title: 'Heart' } };
const RATES = [250, 500, 1000, 2000];
const nearestRate = fs => RATES.reduce((a, b) => Math.abs(b - fs) < Math.abs(a - fs) ? b : a);
const nowMs = () => performance.timeOrigin + performance.now();          // PC clock, ms since 1970
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (v, d = 0) => (v == null || !Number.isFinite(v)) ? '–' : v.toFixed(d);
const mean = a => a.length ? C.meanSd(a).mean : NaN;
const clean = s => String(s || '').replace(/[,\r\n]+/g, ' ').trim();
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const pad2 = n => String(n).padStart(2, '0');
const stamp = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
function gauss() { return Math.sqrt(-2 * Math.log(Math.random() + 1e-12)) * Math.cos(2 * Math.PI * Math.random()); }

// Global state
const S = {
  mode: 'emg', view: 'filtered', win: 10, paused: null, source: null, engine: null, rs: null, fs: 1000,
  rawT: new Float64Array(4096), rawN: 0, lastDevUs: 0, phase: '', marks: [], test: null, scale: {}, colors: {},
  eog: { placement: 'horizontal', polarity: 1, sensitivity: 6 }, health: null, replay: null,
};

// The shell's display rules (main, canvas, .cue) would otherwise beat the hidden attribute.
document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '#eogOpts label{max-width:100%}#eogOpts select{max-width:100%}' }));
function showErr(msg) { const e = $('err'); e.textContent = msg; e.style.display = 'block'; }
function clearErr() { $('err').style.display = 'none'; }

// ---------- Engine: filters + analyzer for one mode, 60 s ring buffers ----------
class Engine {
  constructor(mode, fs) {
    const f = C.makeFilters(mode, fs);
    Object.assign(this, { mode, fs, chain: f.chain, filterText: f.text, N: 60 * fs, n: 0, x0: null, mdf: null });
    this.raw = new Float32Array(this.N); this.filt = new Float32Array(this.N); this.aux = new Float32Array(this.N);
    this.an = mode === 'emg' ? new C.EmgAnalyzer(fs) : mode === 'eog' ? new C.EogAnalyzer(fs) : new C.EcgAnalyzer(fs);
    if (mode === 'eog') Object.assign(this.an, S.eog);
  }
  get t() { return this.n / this.fs; }
  push(v) {
    if (this.x0 == null) this.x0 = v;                       // remove the offset so the filters start quietly
    const t = this.n / this.fs, y = this.chain.step(v - this.x0), i = this.n % this.N;
    this.raw[i] = v; this.filt[i] = y;
    if (this.mode === 'emg') this.aux[i] = this.an.step(y);
    else if (this.mode === 'eog') this.an.step(y, t);
    else this.an.step(v - this.x0, t);                       // the QRS detector has its own band-pass
    this.n++;
    if (S.test) S.test.onSample(this);
  }
  last(buf, k) {                                             // last k samples, oldest first
    k = Math.min(k, this.n, this.N); const out = new Float32Array(k), a = (this.n - k) % this.N;
    if (a + k <= this.N) out.set(buf.subarray(a, a + k));
    else { out.set(buf.subarray(a)); out.set(buf.subarray(0, k - (this.N - a)), this.N - a); }
    return out;
  }
}
function buildEngine() {
  S.engine = new Engine(S.mode, S.fs); S.marks = []; S.scale = {}; S.paused = null; $('btnPause').textContent = 'Pause';
  updateCaption();
}
function updateCaption() {
  const e = S.engine; if (!e) return;
  $('scopeCap').textContent = `Filter: ${e.filterText}. ` + (S.view === 'raw' ? 'Raw view: volts at A0, unfiltered.' : 'Filtered view: µV at the electrodes (approximate, from the board gain).');
}

// ---------- Recorder: raw samples untouched, chunked typed arrays ----------
const CH = 1 << 16;
const rec = {
  on: false, n: 0, chunks: [], marks: [], phases: [], modes: [], anchors: [], blk: null, clock: 'synth', synth: null,
  start(clock) {
    Object.assign(this, { on: true, n: 0, chunks: [], marks: [], phases: [{ i: 0, name: S.phase }], modes: [{ i: 0, mode: S.mode }],
      anchors: [], blk: null, clock, synth: null, t0: Date.now(), mode0: S.mode, firstUs: null, lastUs: 0 });
  },
  stop() { this.on = false; },
  push(idx, tUs, adc, pc) {
    const k = this.n & (CH - 1);
    if (k === 0) this.chunks.push({ idx: new Float64Array(CH), t: new Float64Array(CH), adc: new Int16Array(CH), pc: new Float64Array(CH) });
    const c = this.chunks[this.chunks.length - 1];
    if (this.firstUs == null) this.firstUs = tUs; this.lastUs = tUs;
    if (this.clock === 'file' && Number.isFinite(pc)) c.pc[k] = pc;
    else if (this.clock === 'anchors') c.pc[k] = NaN;        // mapped from the anchors at export
    else { if (this.synth == null) this.synth = nowMs() - tUs / 1000; c.pc[k] = this.synth + tUs / 1000; }
    c.idx[k] = idx; c.t[k] = tUs; c.adc[k] = adc; this.n++;
  },
  // PC-minus-device offset; the smallest value in each 5 s block has the least USB / OS delay in it
  anchor(pcMs, devMs) {
    const b = Math.floor(devMs / 5000), off = pcMs - devMs;
    if (!this.blk || this.blk.b !== b) { if (this.blk) this.anchors.push({ dev: this.blk.dev, off: this.blk.off }); this.blk = { b, dev: devMs, off }; }
    else if (off < this.blk.off) { this.blk.dev = devMs; this.blk.off = off; }
  },
  offsetAt(dev, st) {                                        // linear interpolation between anchors (st walks forward)
    const A = st.A; while (st.j < A.length - 1 && A[st.j + 1].dev <= dev) st.j++;
    const a = A[st.j], b = A[st.j + 1];
    return (!b || dev <= a.dev) ? a.off : a.off + (b.off - a.off) * (dev - a.dev) / (b.dev - a.dev);
  },
  seconds() { return this.firstUs == null ? 0 : (this.lastUs - this.firstUs) / 1e6; },
};
function startRec() {
  if (!S.source) return;
  rec.start(S.source.clock); $('btnRec').classList.add('on'); updateButtons(); refreshRecInfo();
}
function stopRec() {
  if (!rec.on) return; rec.stop(); $('btnRec').classList.remove('on'); updateButtons();
  $('recInfo').textContent = `Recorded ${mmss(rec.seconds())}, ${rec.n.toLocaleString()} samples. Press Save CSV to keep it.`;
}
function refreshRecInfo() { if (rec.on) $('recInfo').textContent = `Recording ${mmss(rec.seconds())} · ${rec.n.toLocaleString()} samples`; }
function setPhase(name, mark) {
  name = clean(name); S.phase = name;
  if (rec.on) rec.phases.push({ i: rec.n, name });
  if (mark && name && S.engine) S.marks.push({ t: S.engine.t, label: name, kind: 'phase' });
}
function addMark(label, kind = 'user') {
  label = clean(label) || 'mark';
  if (S.engine) S.marks.push({ t: S.engine.t, label, kind });
  if (rec.on) rec.marks.push({ i: Math.max(0, rec.n - 1), label });
  if (DL.es || DL.n) DL.marks.push({ pc: nowMs(), label });
}
async function saveCsv() {
  if (!rec.n || rec.on) return;
  const btn = $('btnSave'), label = btn.textContent; btn.disabled = true;
  try {
    const A = rec.anchors.concat(rec.blk ? [{ dev: rec.blk.dev, off: rec.blk.off }] : []), st = { A, j: 0 };
    const fallback = rec.t0 - rec.firstUs / 1000;
    const parts = ['pc_time_iso,pc_unix_ms,sample_index,arduino_time_us,raw_adc,mode,phase_name,marker\n'];
    let pi = 0, mi = 0, ki = 0, phase = '', mode = rec.mode0; const B = 20000;
    for (let s = 0; s < rec.n; s += B) {
      let out = '';
      for (let r = s, e = Math.min(rec.n, s + B); r < e; r++) {
        const c = rec.chunks[r >> 16], k = r & (CH - 1), tUs = c.t[k], dev = tUs / 1000;
        while (pi < rec.phases.length && rec.phases[pi].i <= r) phase = rec.phases[pi++].name;
        while (mi < rec.modes.length && rec.modes[mi].i <= r) mode = rec.modes[mi++].mode;
        let mk = ''; while (ki < rec.marks.length && rec.marks[ki].i <= r) mk += (mk ? ' ' : '') + rec.marks[ki++].label;
        let pc = c.pc[k]; if (Number.isNaN(pc)) pc = dev + (A.length ? rec.offsetAt(dev, st) : fallback);
        out += new Date(pc).toISOString() + ',' + pc.toFixed(1) + ',' + c.idx[k] + ',' + Math.round(tUs) + ',' + c.adc[k] + ',' + mode + ',' + phase + ',' + mk + '\n';
      }
      parts.push(out); btn.textContent = `Saving ${Math.round(100 * (s + B) / rec.n)} %`; await sleep(0);   // let the page breathe
    }
    download(new Blob(parts, { type: 'text/csv' }), `MaM_${rec.mode0}_${stamp(new Date(rec.t0))}.csv`);
  } catch (e) { showErr(`Saving failed: ${e.message}`); }
  btn.textContent = label; updateButtons();
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ---------- Sources ----------
// Every source calls onRawSample for each raw sample, in order.
function onRawSample(idx, tUs, adc, pc) {
  S.rawT[S.rawN++ & 4095] = tUs; S.lastDevUs = tUs;
  if (rec.on) rec.push(idx, tUs, adc, pc);
  S.rs.push(tUs, adc, v => S.engine.push(v));
}
function effRate() {                                         // samples/s over the last 4096 raw samples (device clock)
  const k = Math.min(S.rawN, 4096); if (k < 50) return null;
  const a = S.rawT[(S.rawN - k) & 4095], b = S.rawT[(S.rawN - 1) & 4095];
  return b > a ? (k - 1) / ((b - a) / 1e6) : null;
}
// src: { kind, label, fs (uniform rate), fsNominal, clock, lost(), stop(), chip() }
function beginSource(src) {
  S.source = src; S.fs = src.fs; S.rs = new C.Resampler(src.fs); S.rawN = 0; S.phase = ''; S.health = null; S.clk = null;
  buildEngine(); updateButtons(); refresh();
}
async function stopSource(msg) {
  const s = S.source; if (!s) return;
  S.source = null; cancelTest('the signal stopped'); stopRec();
  try { await s.stop(); } catch (e) { /* already closed */ }
  updateButtons(); $('connState').textContent = msg || 'Not connected';
}
function updateButtons() {
  const on = !!S.source;
  $('btnStop').hidden = !on; $('btnStop').textContent = on && S.source.kind === 'serial' ? 'Disconnect' : 'Stop';
  $('btnMark').disabled = !on; $('btnRec').disabled = !on && !rec.on;
  $('btnRec').textContent = rec.on ? '■ Stop recording' : '● Record';
  $('btnSave').disabled = rec.on || !rec.n;
}

// a) Serial (Web Serial) -----------------------------------------------------
async function waitFor(cond, ms) { const end = performance.now() + ms; while (!cond()) { if (performance.now() > end) return false; await sleep(20); } return true; }
async function send(L, text) {
  try { const w = L.port.writable.getWriter(); try { await w.write(new TextEncoder().encode(text)); } finally { w.releaseLock(); } return true; }
  catch (e) { return false; }
}
async function readLoop(L) {
  const dec = new TextDecoder();
  try {
    L.reader = L.port.readable.getReader();
    for (;;) {
      const { value, done } = await L.reader.read(); if (done) break;
      if (value) { L.parser.feed(dec.decode(value, { stream: true })); if (L.onChunk) L.onChunk(); }
    }
  } catch (e) { L.error = e; }
  try { L.reader.releaseLock(); } catch (e) { /* ignore */ }
  if (!L.closing && L.onLost) L.onLost();
}
async function closeLink(L, stopCmd) {
  L.closing = true;
  if (stopCmd) await send(L, 'CMD:STOP\n');
  try { if (L.reader) await L.reader.cancel(); } catch (e) { /* ignore */ }
  try { await L.loop; } catch (e) { /* ignore */ }
  try { await L.port.close(); } catch (e) { /* ignore */ }
}
async function trySerial(port, baud) {
  try { await port.open({ baudRate: baud, bufferSize: 65536 }); } catch (e) { return 'openfail'; }
  const L = { port, baud, ready: 0, info: false, closing: false };
  L.parser = new C.StreamParser((i, t, v) => { if (L.onSample) L.onSample(i, t, v); }, s => {
    if (s === 'STATUS:READY') L.ready++;
    if (s.startsWith('INFO:MAMLAB')) L.info = true;
  });
  L.loop = readLoop(L);
  await waitFor(() => L.ready > 0, 2600);                    // the Uno resets when the port opens
  const before = L.ready;
  if (await send(L, 'CMD:PING\n') && await waitFor(() => L.ready > before, 1500)) {
    await waitFor(() => L.info, 150); return L;
  }
  await closeLink(L, false); return null;
}
// Sample rate against the PC clock: the least-delayed (smallest PC-minus-device offset) chunk of each block is an anchor.
function clockAnchor(pc, dev, n) {
  const B = T.clockBlockS * 1000, b = Math.floor(dev / B), off = pc - dev, c = S.clk || (S.clk = { first: null, blk: null });
  if (!c.blk || c.blk.b !== b) { if (c.blk && !c.first) c.first = c.blk; c.blk = { b, dev, off, pc, n }; }
  else if (off < c.blk.off) Object.assign(c.blk, { dev, off, pc, n });
}
function clockText() {
  const c = S.clk, s = S.source; if (!s || s.kind !== 'serial' || !c || !c.first) return null;
  const A = c.first, Bk = c.blk, span = (Bk.pc - A.pc) / 1000; if (span < T.clockMinS) return null;
  const rate = (Bk.n - A.n) / span, diff = ((Bk.dev - A.dev) / (Bk.pc - A.pc) - 1) * 100;
  return `Checked against the PC clock: ${rate.toFixed(1)} samples/s over ${Math.round(span)} s (Uno clock differs by ${diff >= 0 ? '+' : ''}${diff.toFixed(2)}%)`;
}
async function connectSerial() {
  clearErr();
  if (!('serial' in navigator)) return showErr('This browser cannot talk to the Arduino. Open this file in Chrome or Edge on the computer.');
  let port;
  try { port = await navigator.serial.requestPort(); } catch (e) { return; }   // the user closed the chooser
  await stopSource();
  for (const baud of [250000, 115200]) {
    $('connState').textContent = `Talking to the Arduino at ${baud} baud…`;
    let L; try { L = await trySerial(port, baud); } catch (e) { L = null; }
    if (L === 'openfail') { $('connState').textContent = 'Not connected'; return showErr('Could not open the port. Close Processing and the Arduino Serial Monitor first (only one program can use it), then press Connect again.'); }
    if (L) return startSerial(L);
  }
  $('connState').textContent = 'Not connected';
  showErr('The Arduino did not answer at 250000 or 115200 baud. Check the USB cable and that MaMLab_Firmware (or the old sketch) is uploaded.');
}
async function startSerial(L) {
  const v2 = L.info, fs = v2 ? 1000 : 500;
  L.onSample = onRawSample;
  L.onChunk = () => { if (!S.rawN) return; const pc = nowMs(); clockAnchor(pc, S.lastDevUs / 1000, S.rawN); if (rec.on && rec.clock === 'anchors') rec.anchor(pc, S.lastDevUs / 1000); };
  L.onLost = () => { if (S.source && S.source.link === L) { stopSource('Not connected'); showErr('The Arduino was disconnected. Check the USB cable, then press Connect again.'); } };
  beginSource({
    kind: 'serial', link: L, baud: L.baud, format: v2 ? 'MaM Lab firmware' : 'old sketch', label: `Arduino (${v2 ? 'MaM Lab firmware' : 'old sketch'}, ${L.baud} baud)`,
    fs, fsNominal: fs, clock: 'anchors', lost: () => L.parser.lost,
    stop: () => closeLink(L, true),
    chip: () => `Connected ${L.baud} baud · ${v2 ? 'MaM Lab firmware' : 'old sketch'} · ${fmt(effRate())} samples/s · ${L.parser.lost} lost`,
  });
  if (!await send(L, v2 ? 'CMD:FAST,1000\n' : 'CMD:START\n')) { stopSource(); showErr('Could not send the start command to the Arduino.'); }
}
if (navigator.serial && navigator.serial.addEventListener) navigator.serial.addEventListener('disconnect', ev => {
  const s = S.source; if (s && s.kind === 'serial' && ev.target === s.link.port) { stopSource(); showErr('The Arduino was unplugged.'); }
});

// b) Replay of a saved CSV ---------------------------------------------------
async function openFile(file) {
  let log; try { log = C.parseLogCsv(await file.text()); } catch (e) { return showErr(`Could not read ${file.name}: ${e.message}`); }
  await stopSource(); clearErr();
  if (log.mode && MODES[log.mode]) setMode(log.mode);
  const fs = nearestRate(log.fs), R = S.replay = { i: 0, pi: 0, mi: 0, el: 0, last: performance.now(), done: false, phasesSeen: [], n: log.n, name: file.name };
  const tick = () => {
    const now = performance.now(); R.el += (now - R.last) * 1000 * T.replaySpeed; R.last = now;
    const tEnd = log.tUs[0] + R.el; let cnt = 0;
    while (R.i < log.n && log.tUs[R.i] <= tEnd && cnt++ < 400000) {
      while (R.pi < log.phases.length && log.phases[R.pi].i <= R.i) { const p = log.phases[R.pi++].name; setPhase(p, true); if (p) R.phasesSeen.push(p); }
      while (R.mi < log.markers.length && log.markers[R.mi].i <= R.i) addMark(log.markers[R.mi++].label);
      onRawSample(R.i, log.tUs[R.i], log.adc[R.i], log.pc ? log.pc[R.i] : undefined); R.i++;
    }
    if (R.i >= log.n && !R.done) { R.done = true; stopSource(`Replay finished: ${file.name}`); }
  };
  const timer = setInterval(tick, 20);
  beginSource({
    kind: 'replay', label: `saved recording ${file.name}`, fs, fsNominal: fs, clock: log.pc ? 'file' : 'synth', lost: () => 0,
    stop: async () => clearInterval(timer),
    chip: () => `Replay ${Math.round(100 * R.i / R.n)} % · ${fmt(effRate())} samples/s in the file`,
  });
}

// c) Demo signal (1000 Hz), follows the test cues when a test runs -----------
async function startDemo() {
  await stopSource(); clearErr();
  const g = { i: 0, last: performance.now(), acc: 0, hp: 0, px: 0, gz: 0, next: 0.8, beats: [] };
  const timer = setInterval(() => {
    const now = performance.now(); g.acc = Math.min(g.acc + (now - g.last) * T.demoSpeed, 30000); g.last = now;
    const n = Math.floor(g.acc); g.acc -= n;
    for (let k = 0; k < n && S.source && S.source.kind === 'demo'; k++, g.i++) onRawSample(g.i, g.i * 1000, demoValue(g, g.i / 1000));
  }, 20);
  beginSource({ kind: 'demo', label: 'demo signal', fs: 1000, fsNominal: 1000, clock: 'synth', lost: () => 0,
    stop: async () => clearInterval(timer), chip: () => `Demo signal (${MODES[S.mode].name}) · ${fmt(effRate())} samples/s` });
}
const logistic = x => 1 / (1 + Math.exp(-x / 0.012));
function demoValue(g, t) {
  const hum = 6 * Math.sin(2 * Math.PI * 50 * t), X = S.test, cur = X && X.cur, tau = cur ? S.engine.t - X.t0 : 0;
  if (S.mode === 'emg') {
    let a;
    if (cur) a = cur.act * Math.max(0, Math.min(1, tau / 0.2, (cur.dur - tau) / 0.2));
    else { const p = (t - 3) % 6; a = t >= 3 && p < 2.5 ? Math.sqrt(Math.sin(Math.PI * p / 2.5)) : 0; }
    return Math.round(300 + hum + 1.5 * gauss() + 45 * a * gauss());
  }
  if (S.mode === 'eog') {
    let blink = 0, target = 0;
    const pulse = (x, c) => 80 * Math.exp(-0.5 * ((x - c) / 0.07) ** 2);
    if (cur && X.def.kind === 'protocol') {             // follow the dot with a 0.25 s reaction delay
      const act = tau >= 0.25 ? cur.act : X.prevAct, TG = { left: -70, right: 70, up: 70, down: -70 };
      target = TG[act] || 0; if (cur.act === 'blink') blink = pulse(tau, 0.4);
    } else if (cur) {
      if (cur.act === 'blink') for (let k = 0; k < 5; k++) blink += pulse(tau, cur.dur * (k + 0.5) / 5);
      if ((cur.act === 'left' || cur.act === 'right') && tau > 0.3) target = cur.act === 'right' ? 70 : -70;
    } else {
      const p = t % 14; blink = pulse(p, 1.5) + pulse(p, 4) + pulse(p, 9.8);
      target = 70 * (logistic(p - 6) - logistic(p - 8.5)) - 70 * (logistic(p - 11.5) - logistic(p - 13.2));
    }
    g.gz += (target - g.gz) * 0.08;
    const src = (blink + g.gz) * (T.demoFlip ? -1 : 1); g.hp = Math.exp(-1 / 1600) * (g.hp + src - g.px); g.px = src;   // board's 0.1 Hz high-pass
    return Math.round(250 + g.hp + 0.8 * hum + 2 * gauss());
  }
  while (t >= g.next - 0.3) { g.beats.push(g.next); g.next += 60 / 70 + 0.03 * gauss(); }
  while (g.beats.length && t - g.beats[0] > 0.6) g.beats.shift();
  let v = 330 + hum + 1.5 * gauss() + 8 * Math.sin(2 * Math.PI * 0.25 * t);
  for (const b of g.beats) { const d = t - b; if (d > -0.3 && d < 0.6) v += 90 * Math.exp(-0.5 * (d / 0.012) ** 2) - 15 * Math.exp(-0.5 * ((d + 0.03) / 0.01) ** 2) + 25 * Math.exp(-0.5 * ((d - 0.25) / 0.05) ** 2); }
  return Math.round(v);
}

// ---------- Mode ----------
function setMode(m) {
  if (!MODES[m]) return;
  cancelTest('the mode was changed');
  S.mode = m;
  for (const b of $('modeSeg').children) b.classList.toggle('on', b.dataset.mode === m);
  $('modeHint').textContent = `Set the switch on the board to ${MODES[m].name} too`;
  $('metricsTitle').textContent = MODES[m].title;
  $('eogOpts').hidden = m !== 'eog'; $('aux').hidden = $('auxCap').hidden = m === 'eog';
  $('lvlBar').hidden = true; $('metrics').innerHTML = '';
  if (rec.on) rec.modes.push({ i: rec.n, mode: m });
  if (S.source) buildEngine(); else S.engine = null;
  makeTestButtons(); refresh();
}

// ---------- Guided tests ----------
const ARM = [];
for (let r = 0; r < 3; r++) ARM.push(['relax_before_light', 'Relax', 10, 0], ['light_contraction', 'Light contraction', 5, 0.3],
  ['relax_before_moderate', 'Relax', 10, 0], ['moderate_contraction', 'Moderate contraction', 5, 0.6],
  ['relax_before_strong', 'Relax', 10, 0], ['strong_contraction', 'STRONG contraction', 5, 1], ['final_relax', 'Relax', 10, 0]);
const TESTS = {
  emg: [
    { name: 'Muscle check (35 s)', kind: 'muscle', steps: [['relax_1', 'Relax', 5, 0], ['contract_1', 'CONTRACT HARD', 5, 1], ['relax_2', 'Relax', 5, 0],
      ['contract_2', 'Contract', 5, 0.8], ['relax_3', 'Relax', 5, 0], ['contract_3', 'Contract', 5, 0.8], ['relax_4', 'Relax', 5, 0]] },
    { name: 'Arm protocol (2 min 45 s)', kind: 'arm', steps: ARM },
  ],
  eog: [{ name: 'Eye check (30 s)', kind: 'eye', steps: [['look_straight_1', 'Look straight, no blinking', 5, 'still'], ['blink', 'BLINK 5 TIMES', 8, 'blink'],
    ['look_straight_2', 'Look straight', 3, 'still'], ['look_left', 'LOOK LEFT and hold', 3, 'left'], ['look_straight_3', 'Look straight', 3, 'still'],
    ['look_right', 'LOOK RIGHT and hold', 3, 'right'], ['look_straight_4', 'Look straight', 3, 'still']] },
    { name: 'Eye protocol (about 50 s)', kind: 'protocol', steps: null }],
  ecg: [{ name: 'Heart check (30 s)', kind: 'heart', steps: [['sit_still', 'Sit still and breathe normally', 30, null]] }],
};
const EXP = { right: 1, up: 1, left: -1, down: -1 };
function protocolSteps(vertical) {
  const dirs = vertical ? ['up', 'down', 'down', 'up', 'up', 'down'] : ['left', 'right', 'right', 'left', 'left', 'right'], cnt = {};
  const st = [['rest', 'Look at the dot, try not to blink', 6, 'rest']];
  for (const d of dirs) { cnt[d] = (cnt[d] || 0) + 1; st.push([`look_${d}_${cnt[d]}`, d.toUpperCase(), 2, d], ['centre', 'CENTRE', 3, 'centre']); }
  for (let k = 1; k <= 5; k++) st.push([`blink_${k}`, 'BLINK', 1.6, 'blink']);
  st.push(['rest_end', 'Look at the dot and rest', 4, 'rest']);
  return st;
}
function makeTestButtons() {
  const box = $('testBtns'); box.innerHTML = '';
  for (const d of TESTS[S.mode]) { const b = document.createElement('button'); b.textContent = d.name; b.onclick = () => runTest(d); box.appendChild(b); }
}
function speak(text) {
  if (!$('speak').checked || !window.speechSynthesis) return;
  try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text.toLowerCase())); } catch (e) { /* no voice */ }
}
function runTest(def) {
  if (!S.source || !S.engine) return showErr('Start the demo signal, connect the Arduino or open a recording first.');
  if (S.test) return;
  clearErr();
  const autoRec = !rec.on; if (autoRec) startRec();
  const vertical = S.eog.placement === 'vertical', steps = (def.steps || protocolSteps(vertical)).map(([name, text, dur, act]) => ({ name, text, dur: dur * T.stepScale, act, env: [], t0: 0, t1: 0 }));
  const X = { def, steps, k: -1, cur: null, t0: 0, autoRec, startT: S.engine.t, prevAct: 'rest', vertical, lastEv: S.engine.an.events && S.engine.an.events[S.engine.an.events.length - 1] };
  X.next = e => {
    if (X.cur) { X.cur.t1 = e.t; X.prevAct = X.cur.act; }
    if (++X.k >= steps.length) return finishTest(X);
    X.cur = steps[X.k]; X.cur.t0 = X.t0 = e.t; setPhase(X.cur.name, true); speak(X.cur.text);
    $('cueStep').textContent = `${def.name} · step ${X.k + 1} of ${steps.length} · ${X.cur.name}`; $('cueText').textContent = X.cur.text;
    if (def.kind === 'protocol') { addMark('cue:' + X.cur.act, 'cue'); $('esCue').textContent = X.cur.text; $('esCue').style.fontSize = X.cur.act === 'rest' ? '30px' : ''; $('esStep').textContent = `step ${X.k + 1} of ${steps.length}`; }
  };
  X.onSample = e => {
    const dt = e.t - X.t0;
    if (dt >= X.cur.dur) return X.next(e);
    if (def.kind === 'protocol') { const L = e.an.events[e.an.events.length - 1]; if (L && L !== X.lastEv) { X.lastEv = L; addMark('det:' + L.type, 'det'); } }
    if (e.mode === 'emg' && dt >= Math.min(1, X.cur.dur / 2) && e.n % 5 === 0) X.cur.env.push(e.an.env);   // ignore each step's first second
  };
  S.test = X; $('cue').hidden = false;
  if (def.kind === 'protocol') { const st = $('eyeStage'); st.classList.toggle('vertical', vertical); st.hidden = false; $('esCancel').focus(); } for (const b of $('testBtns').children) b.disabled = true;
  X.next(S.engine);
}
function endTestUi() { S.test = null; $('cue').hidden = true; $('eyeStage').hidden = true; for (const b of $('testBtns').children) b.disabled = false; setPhase(''); }
function cancelTest(why, silent) {
  const X = S.test; if (!X) return; endTestUi(); try { window.speechSynthesis && speechSynthesis.cancel(); } catch (e) { /* ignore */ }
  if (!silent) showReport(`${X.def.name} was stopped because ${why}.`);
  if (X.autoRec) stopRec();
}
function healthRows() {
  const e = S.engine; if (!e || e.n < e.fs) return null;
  return C.assess(C.signalCheck(e.last(e.raw, 4 * e.fs).map(Math.round), e.fs), effRate() || e.fs, S.source ? S.source.fsNominal : e.fs, S.source ? S.source.lost() : 0);
}
function reportHead(title) {
  const rows = healthRows() || [], L = { good: 'OK  ', warn: 'WARN', bad: 'BAD ' };
  return [`MaM Lab · ${title}`, new Date().toLocaleString(), `Source: ${S.source ? S.source.label : '–'}`,
    `Sample rate: ${fmt(effRate())} samples/s received, analysed at ${S.fs} Hz`, 'Signal check:',
    ...rows.map(r => `  ${L[r.level]} ${r.title}. ${r.text}`), ''];
}
function showReport(text) { $('report').textContent = text; $('reportCard').hidden = false; }
function finishTest(X) {
  endTestUi(); speak('Done');
  const e = S.engine, an = e.an, st = X.steps, out = reportHead(X.def.name), uv = c => C.toMicroV(c, 'emg');
  if (X.def.kind === 'muscle') {
    const m = st.map(s => mean(s.env)), ratios = [];
    st.forEach((s, k) => { out.push(`${s.text.padEnd(14)} ${fmt(uv(m[k]), 1)} µV`); if (s.act > 0) ratios.push(m[k] / m[k - 1]); });
    out.push('', `Contraction / rest: ${ratios.map(r => fmt(r, 1) + '×').join(', ')}`);
    if (ratios.every(r => r >= 3)) out.push('Result: the muscle signal is working well. Every contraction was at least 3 times the resting level.');
    else if (ratios.every(r => r >= 1.5)) out.push('Result: working but weak. The muscle shows up, but less than 3 times the resting level.',
      'Try: fresh electrodes, skin wiped with alcohol, both measuring electrodes on the muscle belly 2 cm apart, and flex against resistance.');
    else out.push('Result: no muscle response. The contractions were not clearly above rest.', 'Check the Signal check card first (power, hum), then the electrode placement in the Setup guide.');
    const relax = [].concat(...st.filter(s => !s.act).map(s => s.env)), con = [].concat(...st.filter(s => s.act > 0).map(s => s.env)), ms = C.meanSd(relax);
    if (relax.length && con.length) { an.rest = ms.mean; an.restSd = ms.sd; an.max = C.quantile(con, 0.95); out.push('', 'The rest level and your maximum are now set, so "% of your max" works.'); }
  } else if (X.def.kind === 'arm') {
    const lv = { light_contraction: [], moderate_contraction: [], strong_contraction: [], rest: [] }, ratios = [];
    st.forEach((s, k) => { const v = mean(s.env); (lv[s.name] || lv.rest).push(v); if (s.name === 'strong_contraction') ratios.push(v / mean(st[k - 1].env)); });
    for (const [k, a] of Object.entries(lv)) out.push(`${k.replace('_', ' ').padEnd(22)} ${fmt(uv(mean(a)), 1)} µV (mean of ${a.length})`);
    out.push('', `Strong / rest before it: ${ratios.map(r => fmt(r, 1) + '×').join(', ')}`,
      ratios.every(r => r >= 3) ? 'Result: clear, repeatable response.' : ratios.every(r => r >= 1.5) ? 'Result: response present but weak.' : 'Result: no clear muscle response.');
  } else if (X.def.kind === 'eye') {
    const inStep = s => an.events.filter(ev => ev.t >= s.t0 && ev.t < s.t1 + 0.5);
    const bl = inStep(st[1]).filter(ev => ev.type === 'blink').length;
    const look = s => inStep(s).find(ev => ev.type !== 'blink' && ev.type !== 'center');
    const L = look(st[3]), R = look(st[5]);
    out.push(`Blinks found while asked to blink 5 times: ${bl} ${bl >= 4 && bl <= 6 ? '(good)' : '(expected 4–6)'}`,
      `Look left: ${L ? 'movement found (' + L.type + ')' : 'no movement found'}`, `Look right: ${R ? 'movement found (' + R.type + ')' : 'no movement found'}`);
    if (L && L.type === 'right' && an.placement === 'horizontal') { S.eog.polarity = an.polarity = -an.polarity; out.push('Left and right came out swapped, so the app has swapped them for you.'); }
    out.push('', bl >= 4 && bl <= 6 && L && R ? 'Result: the eye signal is working well.' : 'Result: partly working. Check that the electrodes sit beside the eyes (Setup guide) and adjust Sensitivity.');
  } else if (X.def.kind === 'protocol') {
    scoreProtocol(X, an, out);
  } else {
    const s = an.stats(), n = an.beats.filter(b => b >= st[0].t0 && b <= st[0].t1).length;
    out.push(`Heart rate ${fmt(s.bpm)} bpm, ${n} beats in the test, ${fmt(100 * s.accepted)} % clean beats`, `RMSSD ${fmt(s.rmssd)} ms, SDNN ${fmt(s.sdnn)} ms`, '',
      s.bpm >= 40 && s.bpm <= 150 && n >= 15 && s.accepted >= 0.85 ? 'Result: clean heartbeat signal.' : 'Result: the heartbeat was not found reliably. Sit still, check the electrode places and the hum.');
  }
  if (X.autoRec) { stopRec(); out.push('', 'The test was recorded: press Save CSV to keep it.'); }
  if (X.tail) out.push('', X.tail);
  showReport(out.join('\n'));
}

const medianOf = a => a.length ? C.median(a) : NaN;
function scoreProtocol(X, an, out) {
  const st = X.steps, tEnd = st[st.length - 1].t1 + 0.3, evs = an.events.filter(e => e.t >= st[0].t0 && e.t <= tEnd), wins = [];
  const find = (a, b, pred) => { wins.push([a, b]); return evs.find(e => e.t >= a && e.t <= b && pred(e)); };
  const end = (s, lim, pad) => Math.min(s.t0 + lim, s.t1 + pad);       // a window never runs into the next cue
  const exc = [];
  st.forEach((s, k) => { if (EXP[s.act]) exc.push({ s, ret: st[k + 1], exp: EXP[s.act], e: find(s.t0 + 0.08, end(s, 1.3, 0.08), e => e.kind === 'gaze') }); });
  const det = exc.filter(x => x.e), vote = det.reduce((a, x) => a + x.e.sign * an.polarity * x.exp, 0);   // > 0: current labels are right
  const flipped = vote < 0, pol = flipped ? -an.polarity : an.polarity; if (flipped) { S.eog.polarity = an.polarity = pol; }
  const correct = det.filter(x => x.e.sign * pol * x.exp === 1).length;
  const rets = exc.filter(x => find(x.ret.t0 + 0.08, end(x.ret, 1.3, 0.08), e => e.kind === 'gaze' && e.sign * pol === -x.exp)).length;
  const blinks = st.filter(s => s.act === 'blink').filter(s => find(s.t0 + 0.1, end(s, 1.3, 0.1), e => e.kind === 'blink')).length;
  const falseN = evs.filter(e => !wins.some(([a, b]) => e.t >= a && e.t <= b)).length;
  const lat = medianOf(det.map(x => 1000 * (x.e.t - x.s.t0))), amp = medianOf(det.map(x => x.e.amp));
  const row = (k, v) => out.push(`${k.padEnd(28)}${v}`);
  row('Excursions detected', `${det.length}/6`); row('Correct direction', `${correct}/6`); row('Returns to centre detected', `${rets}/6`);
  row('Median latency', `${fmt(lat)} ms (includes your reaction time)`);
  row('Median amplitude', `${fmt(C.toMicroV(amp, 'eog'), 0)} µV (approximate), ${fmt(amp, 1)} ADC counts`);
  row('Blinks detected', `${blinks}/5`); row('False events', `${falseN}`);
  row('Polarity', flipped ? 'flipped: the signal came out inverted, so the app now labels it the other way round' : 'kept');
  out.push('');
  const lr = X.vertical ? 'above and below one eye' : 'beside the outer corners of both eyes';
  const advice = `Try: fresh electrodes ${lr}, reference on the forehead, keep your head still, run the laptop on battery, and adjust the Sensitivity slider.`;
  if (det.length >= 5 && correct >= 5 && falseN <= 2) out.push('Result: working well. The eye movements were detected in the right direction.');
  else if (det.length >= 3 && correct >= 3) out.push('Result: partly working. Some eye movements were missed or came out in the wrong direction.', advice);
  else out.push('Result: not detected. The eye movements did not show up clearly.', advice);
  if (!X.vertical) out.push('Blinks are small with electrodes beside the eyes; use the above/below placement to count blinks.');
  X.tail = 'Untested on a real eye signal: the detection thresholds (movement >= 6 x noise and >= 5 counts in 40 ms, blink = return movement within 0.45 s of at least half the size) were tuned on synthetic data only.';
}
function drawEyeStage() {
  const X = S.test, e = S.engine; if ($('eyeStage').hidden || !X || !X.cur || !e) return;
  const tau = e.t - X.t0, act = X.cur.act, f = EXP[act] || 0, dot = $('esDot');
  dot.style.left = X.vertical ? '50%' : `calc(50% + ${f * 42}vw)`; dot.style.top = X.vertical ? `calc(50% - ${f * 42}vh)` : '50%';
  dot.classList.toggle('flash', act === 'blink' && tau < 0.35);
  $('esTime').textContent = Math.max(0, Math.ceil(X.cur.dur - tau)) + ' s';
  const { g, W, H } = fitCanvas($('esTrace')), k = 8 * e.fs, y = e.last(e.filt, k), n = y.length, box = { l: 6, r: W - 6, t: 18, b: H - 6 };
  let lo = Infinity, hi = -Infinity; for (let i = 0; i < n; i++) { if (y[i] < lo) lo = y[i]; if (y[i] > hi) hi = y[i]; }
  if (hi - lo < 20) { const m = (hi + lo) / 2; lo = m - 10; hi = m + 10; }
  const Y = v => box.b - (v - lo) / (hi - lo) * (box.b - box.t), X0 = e.t - 8, Xt = t => box.l + (t - X0) / 8 * (box.r - box.l);
  g.strokeStyle = '#7fb2f0'; g.lineWidth = 1.2; g.beginPath(); const step = Math.max(1, Math.floor(n / (box.r - box.l)));
  for (let i = 0; i < n; i += step) { const x = Xt(e.t - (n - i) / e.fs); i ? g.lineTo(x, Y(y[i])) : g.moveTo(x, Y(y[i])); } g.stroke();
  g.font = '11px system-ui, sans-serif'; g.fillStyle = '#8d8c83'; g.fillText('Filtered EOG, last 8 s', box.l + 2, 12);
  for (const ev of e.an.events) if (ev.t >= X0) { const x = Xt(ev.t); g.strokeStyle = '#f2c14e'; g.beginPath(); g.moveTo(x, box.t); g.lineTo(x, box.b); g.stroke(); g.fillStyle = '#f2c14e'; g.fillText(ev.type === 'center' ? 'centre' : ev.type, Math.min(x + 3, box.r - 40), box.t + 10); }
  const h = S.health || [], mains = h.find(r => r.id === 'mains'), pw = h.find(r => r.id === 'power'), nEv = e.an.events.filter(ev => ev.t >= X.startT).length;
  const rank = { good: 0, warn: 1, bad: 2 }, worst = [mains, pw].filter(Boolean).reduce((a, r) => rank[r.level] > rank[a] ? r.level : a, 'good');
  const q = $('esQual'); q.className = worst === 'good' ? '' : worst;
  const W2 = { good: 'OK', warn: 'check', bad: 'problem' }, mv = mains && /([\d.]+) mV/.exec(mains.text), bv = pw && /([\d.]+) V/.exec(pw.text);
  q.textContent = `50 Hz hum ${mv ? mv[1] + ' mV' : '–'} (${mains ? W2[mains.level] : 'checking'}) · Baseline ${bv ? bv[1] + ' V' : '–'} (${pw ? pw.title.toLowerCase() : 'checking'}) · Events so far: ${nEv}`;
}

// ---------- Metrics, health, chip: 4 times per second ----------
const metric = (label, value, unit = '') => `<div class="metric"><small>${label}</small><b>${value}</b><i>${unit}</i></div>`;
function refresh() {
  const e = S.engine, src = S.source;
  if (src) $('connState').textContent = src.chip();
  refreshRecInfo();
  if (src) { const rows = healthRows(); if (rows) S.health = rows; }
  $('health').innerHTML = S.health ? S.health.map(r => `<div class="hrow"><span class="dot ${r.level}"></span><b>${r.title}</b><p>${r.text}</p></div>`).join('')
    : '<p class="note" style="margin:0">Waiting for data.</p>';
  const ct = clockText(); $('clockNote').hidden = !ct; if (ct) $('clockNote').textContent = ct;
  const m = $('metrics'), an = e && e.an;
  if (S.mode === 'emg') {
    const pm = an ? an.percentMax() : null;
    if (an && an.active && e.n >= 1024) e.mdf = C.medianFrequency(e.last(e.filt, 1024), e.fs, 20, Math.min(450, 0.42 * e.fs));
    m.innerHTML = metric('Activity now', an ? fmt(C.toMicroV(an.env, 'emg'), 1) : '–', 'µV') + metric('% of your max', fmt(pm), pm == null ? '' : '%')
      + metric('State', an ? (an.active ? 'Active' : 'Resting') : '–') + metric('Contractions', an ? an.bursts : '–')
      + metric('Strongest / rest', an && an.rest && an.max ? fmt(an.max / an.rest, 1) : '–', an && an.rest && an.max ? '×' : '') + metric('Median frequency', fmt(e && e.mdf), 'Hz');
    $('lvlBar').hidden = pm == null; if (pm != null) $('lvlBar').firstElementChild.style.width = Math.min(100, pm) + '%';
  } else if (S.mode === 'eog') {
    const last = an && an.events[an.events.length - 1], G = { center: 'centre', left: 'left', right: 'right', up: 'up', down: 'down' };
    m.innerHTML = metric('Blinks', an ? an.blinkTimes.length : '–') + metric('Blinks per minute', an ? fmt(an.blinkRate(e.t, 0)) : '–')
      + metric('Gaze', an ? G[an.gaze] : '–') + metric('Last event', last ? `${last.type === 'center' ? 'centre' : last.type}` : '–', last ? `${fmt(e.t - last.t)} s ago` : '');
  } else {
    const s = an ? an.stats() : {};
    m.innerHTML = metric('Heart rate', fmt(s.bpm), 'bpm') + metric('RR', fmt(s.rrMs), 'ms') + metric('RMSSD', fmt(s.rmssd), 'ms')
      + metric('SDNN', fmt(s.sdnn), 'ms') + metric('Beats', s.beats == null ? '–' : s.beats) + metric('Clean beats', fmt(s.accepted * 100), '%');
  }
}

// ---------- Drawing ----------
const CV = ['surface', 'line', 'text', 'text2', 'muted', 'accent', 'accent2', 'grid', 'good', 'warn', 'bad', 'band', 'mark'];
function readColors() { const cs = getComputedStyle(document.documentElement); for (const k of CV) S.colors[k] = cs.getPropertyValue('--' + k).trim(); }
function fitCanvas(cv) {
  const d = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight, w = Math.round(W * d), h = Math.round(H * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const g = cv.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, W, H); return { g, W, H };
}
function niceStep(span, n) { const raw = span / n, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p; return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p; }
function yLabel(v, step) { const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)); return v.toFixed(Math.min(3, d)); }
// Plot frame: horizontal grid with labels, optional 1 s vertical grid. Returns y mapper.
function frame(g, box, lo, hi, unit, tStart, tEnd) {
  const c = S.colors, Y = v => box.b - (v - lo) / (hi - lo) * (box.b - box.t);
  g.font = '11px system-ui, sans-serif'; g.lineWidth = 1; g.strokeStyle = c.grid; g.fillStyle = c.muted; g.textBaseline = 'middle'; g.textAlign = 'right';
  const st = niceStep(hi - lo, 5);
  for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) { const y = Math.round(Y(v)) + 0.5; g.beginPath(); g.moveTo(box.l, y); g.lineTo(box.r, y); g.stroke(); g.fillText(yLabel(v, st), box.l - 6, y); }
  if (tEnd != null) {
    // 1 s grid for short spans; for long ones the grid step grows. Labels at least 55 px apart.
    const span = tEnd - tStart, pps = (box.r - box.l) / span, NICE = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    const gs = span <= 40 ? 1 : NICE.find(v => v * pps >= 12) || 1200, every = NICE.find(v => v >= gs && v % gs === 0 && v * pps >= 55) || 1200;
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let s = Math.ceil(tStart / gs) * gs; s <= tEnd; s += gs) {
      const x = Math.round(box.l + (s - tStart) * pps) + 0.5; g.beginPath(); g.moveTo(x, box.t); g.lineTo(x, box.b); g.stroke();
      if (Math.abs(s % every) < 1e-9 && x > box.l + 12 && x < box.r - 12) g.fillText(s >= 60 ? mmss(s) : s + ' s', x, box.b + 4);
    }
  }
  g.textAlign = 'left'; g.textBaseline = 'alphabetic'; g.fillText(unit, box.l, box.t - 7);
  g.strokeStyle = c.line; g.strokeRect(box.l + 0.5, box.t + 0.5, box.r - box.l - 1, box.b - box.t - 1);
  return Y;
}
// Robust autoscale: expands at once, shrinks slowly.
function autoscale(key, lo, hi, minSpan) {
  const mid = (lo + hi) / 2; if (hi - lo < minSpan) { lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  let s = S.scale[key]; if (!s) s = S.scale[key] = { lo, hi };
  s.lo = lo < s.lo ? lo : s.lo + (lo - s.lo) * 0.03; s.hi = hi > s.hi ? hi : s.hi + (hi - s.hi) * 0.03;
  return s;
}
function viewData(e) {
  if (S.paused) return S.paused;
  const k = Math.round(S.win * e.fs);
  return { raw: e.last(e.raw, k), filt: e.last(e.filt, k), aux: e.last(e.aux, k), tEnd: e.t, fs: e.fs };
}
function emptyMsg(g, W, H, text) { g.fillStyle = S.colors.muted; g.font = '13px system-ui, sans-serif'; g.textAlign = 'center'; g.fillText(text, W / 2, H / 2); g.textAlign = 'left'; }
function labelAt(g, x, rows, text, y0, color, dy) {          // staggered label so neighbours do not overlap
  const w = g.measureText(text).width + 6; let r = 0; while (r < rows.length && x < rows[r]) r++; if (r >= 3) return; rows[r] = x + w + 4;
  const y = y0 + r * dy; g.fillStyle = S.colors.surface; g.fillRect(x + 2, y - 10, w, 13); g.fillStyle = color; g.fillText(text, x + 5, y);
}
function drawScope() {
  const { g, W, H } = fitCanvas($('scope')), c = S.colors, e = S.engine;
  if (!e || !e.n) return emptyMsg(g, W, H, 'No signal yet. Connect the Arduino, open a recording or start the demo.');
  const v = viewData(e), raw = S.view === 'raw', src = raw ? v.raw : v.filt, k = raw ? C.toVolts(1) : C.toMicroV(1, e.mode);
  const box = { l: 58, r: W - 12, t: 22, b: H - 22 }, pw = box.r - box.l, cols = Math.max(1, Math.floor(pw));
  const total = Math.round(S.win * v.fs), spc = total / cols, n = src.length, mn = new Float32Array(cols).fill(NaN), mx = new Float32Array(cols).fill(NaN);
  const show = Math.min(n, total), lo = [], hi = [];
  for (let x = 0; x < cols; x++) {                           // per-pixel min/max decimation (newest at the right)
    let a = Math.floor(n - (cols - x) * spc), b = Math.floor(n - (cols - x - 1) * spc); if (b <= 0) continue; a = Math.max(0, a); if (b <= a) b = a + 1;
    let p = Infinity, q = -Infinity; for (let i = a; i < b && i < n; i++) { const y = src[i]; if (y < p) p = y; if (y > q) q = y; }
    mn[x] = p * k; mx[x] = q * k; lo.push(mn[x]); hi.push(mx[x]);
  }
  const sc = autoscale(e.mode + S.view, C.quantile(lo, 0.01), C.quantile(hi, 0.99), 6 * k);
  const tStart = v.tEnd - S.win, Y = frame(g, box, sc.lo, sc.hi, raw ? 'V at A0 (raw)' : 'µV at the electrodes (approximate)', tStart, v.tEnd);
  const X = t => box.l + (t - tStart) / S.win * pw;
  g.save(); g.beginPath(); g.rect(box.l, box.t, pw, box.b - box.t); g.clip();
  g.strokeStyle = c.accent; g.lineWidth = 1.2; g.beginPath(); let started = false;
  for (let x = 0; x < cols; x++) { if (Number.isNaN(mn[x])) continue; const px = box.l + x + 0.5; if (!started) { g.moveTo(px, Y(mx[x])); started = true; } else g.lineTo(px, Y(mx[x])); g.lineTo(px, Y(mn[x])); }
  g.stroke();
  g.font = '11px system-ui, sans-serif'; g.lineWidth = 1;
  if (e.mode === 'ecg') { g.strokeStyle = c.bad; g.lineWidth = 2; g.beginPath(); for (const b of e.an.beats) if (b >= tStart && b <= v.tEnd) { const x = Math.round(X(b)) + 0.5; g.moveTo(x, box.b - 10); g.lineTo(x, box.b); } g.stroke(); g.lineWidth = 1; }
  if (e.mode === 'eog') {
    const rows = [], N = { blink: 'blink', left: '← left', right: 'right →', up: '↑ up', down: '↓ down', center: 'centre' };
    for (const ev of e.an.events) if (ev.t >= tStart && ev.t <= v.tEnd) labelAt(g, X(ev.t) - 4, rows, N[ev.type], box.b - 6, ev.type === 'blink' ? c.accent2 : c.mark, -14);
  }
  const rows = [];
  for (const mk of S.marks) {
    if (mk.t < tStart || mk.t > v.tEnd) continue; const x = Math.round(X(mk.t)) + 0.5;
    g.strokeStyle = mk.kind === 'phase' ? c.mark : c.warn; g.setLineDash(mk.kind === 'phase' ? [4, 3] : []);
    g.beginPath(); g.moveTo(x, box.t); g.lineTo(x, box.b); g.stroke(); g.setLineDash([]);
    labelAt(g, x, rows, mk.label, box.t + 13, mk.kind === 'phase' ? c.mark : c.text, 14);
  }
  g.restore();
  if (show < total) { g.fillStyle = c.muted; g.textAlign = 'right'; g.fillText('filling…', box.r, box.t - 7); g.textAlign = 'left'; }
  if (S.paused) { g.fillStyle = c.warn; g.textAlign = 'right'; g.fillText('PAUSED', box.r - 60, box.t - 7); g.textAlign = 'left'; }
}
function drawAux() {
  if (S.mode === 'eog') return;
  const { g, W, H } = fitCanvas($('aux')), c = S.colors, e = S.engine, box = { l: 58, r: W - 12, t: 20, b: H - 20 };
  if (!e || !e.n) { $('auxCap').textContent = ''; return emptyMsg(g, W, H, S.mode === 'emg' ? 'Muscle envelope appears here.' : 'Beat-to-beat intervals appear here.'); }
  if (S.mode === 'emg') {
    $('auxCap').textContent = 'Muscle activity envelope (RMS over 100 ms). Dashed line: activation threshold.';
    const v = viewData(e), k = C.toMicroV(1, 'emg'), a = v.aux, thr = e.an.threshold, pw = box.r - box.l;
    let top = 0; for (let i = 0; i < a.length; i++) if (a[i] > top) top = a[i];
    if (Number.isFinite(thr)) top = Math.max(top, thr * 1.3);
    const sc = autoscale('env', 0, top * k, 5), tStart = v.tEnd - S.win, Y = frame(g, box, 0, sc.hi, 'Envelope, µV', tStart, null);
    const step = Math.max(1, Math.floor(S.win * v.fs / pw / 2)), x0 = box.r - a.length / (S.win * v.fs) * pw;
    g.strokeStyle = c.accent2; g.lineWidth = 1.5; g.beginPath();
    for (let i = 0; i < a.length; i += step) { const x = x0 + i / (S.win * v.fs) * pw, y = Y(a[i] * k); i ? g.lineTo(x, y) : g.moveTo(x, y); } g.stroke();
    if (Number.isFinite(thr)) { const y = Y(thr * k); g.strokeStyle = c.warn; g.setLineDash([5, 4]); g.beginPath(); g.moveTo(box.l, y); g.lineTo(box.r, y); g.stroke(); g.setLineDash([]); }
  } else {
    $('auxCap').textContent = 'Beat-to-beat (RR) intervals of the last 60 beats, ms.';
    const rr = e.an.rr.slice(-60).map(x => x * 1000);
    if (rr.length < 2) return emptyMsg(g, W, H, 'Waiting for heartbeats…');
    let lo = Math.min(...rr), hi = Math.max(...rr); const mid = (lo + hi) / 2; if (hi - lo < 100) { lo = mid - 50; hi = mid + 50; }
    const Y = frame(g, box, lo - 20, hi + 20, 'RR interval, ms', null, null), X = i => box.l + 8 + i / 59 * (box.r - box.l - 16);
    g.strokeStyle = c.bad; g.fillStyle = c.bad; g.lineWidth = 1.2; g.beginPath(); rr.forEach((v, i) => i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v))); g.stroke();
    rr.forEach((v, i) => { g.beginPath(); g.arc(X(i), Y(v), 2.2, 0, 7); g.fill(); });
  }
}
function updateCue() {
  const X = S.test; if (!X || !X.cur || !S.engine) return;
  $('cueTime').textContent = Math.max(0, Math.ceil(X.cur.dur - (S.engine.t - X.t0))) + ' s';
}
function animate() {
  if (!$('tab-live').hidden) { try { drawScope(); drawAux(); updateCue(); } catch (err) { console.warn(err); } }
  try { if (!$('tab-live').hidden) drawDreem('dreemScope'); else if (!$('tab-sync').hidden) drawDreem('dreemScope2'); else if (!$('tab-dreem').hidden) drawDreem('dreemScope3'); } catch (err) { console.warn(err); }
  try { drawEyeStage(); } catch (err) { console.warn(err); }
  requestAnimationFrame(animate);
}

// ---------- Dreem sync ----------
const SY = { mam: null, dreem: null, res: null };
function syncMsg(text, bad) { const p = $('syncInfo'); p.textContent = text; p.style.color = bad ? S.colors.bad : ''; }
async function loadSyncFile(input, which) {
  const f = input.files[0]; if (!f) return;
  try {
    const text = await f.text();
    if (which === 'mam') {
      const log = C.parseLogCsv(text);
      if (!log.pc) { SY.mam = null; syncMsg(`${f.name} has no pc_unix_ms column. Use a recording saved by this app.`, true); }
      else { SY.mam = log; SY.mamName = f.name; }
    } else { SY.dreem = C.parseDreemCsv(text); SY.dreemName = f.name; }
  } catch (e) { SY[which] = null; syncMsg(`${f.name}: ${e.message}`, true); }
  $('syncGo').disabled = !(SY.mam && SY.dreem);
  if (SY.mam && SY.dreem) syncMsg(`Ready: ${SY.mamName} and ${SY.dreemName}. Press Align.`);
  else if ((which === 'mam' && SY.mam) || (which === 'dreem' && SY.dreem)) syncMsg(`Loaded ${f.name}. Now load the other file.`);
}
async function syncAlign() {
  const m = SY.mam, d = SY.dreem, kind = $('syncKind').value; if (!m || !d) return;
  syncMsg('Aligning…'); await sleep(20);
  try {
    const fs = nearestRate(m.fs), rs = new C.Resampler(fs), uni = [];
    for (let i = 0; i < m.n; i++) rs.push(m.tUs[i], m.adc[i], v => uni.push(v));
    const a = C.featureTrack(Float64Array.from(uni), fs, kind), b = C.featureTrack(d.val, d.fs, kind), off = (d.t0Ms - m.pc[0]) / 1000;
    const r = C.bestLag(a, b, off, 10);
    if (!r.n) { SY.res = null; $('syncSave').disabled = true; return syncMsg('The two recordings do not overlap in time (checked ±10 s around the recorded clocks).', true); }
    SY.res = { ...r, a, b, off };
    const ahead = r.lag >= 0 ? 'ahead of' : 'behind';
    syncMsg(`The phone clock is ${Math.abs(r.lag).toFixed(2)} s ${ahead} the PC clock (match ${r.r.toFixed(2)}).`
      + (r.r < 0.3 ? ' The match is weak, so this alignment is not trustworthy. Repeat the shared event (five hard blinks or three jaw clenches) on both devices.' : ''), r.r < 0.3);
    $('syncSave').disabled = false; drawSync();
  } catch (e) { syncMsg(`Alignment failed: ${e.message}`, true); }
}
function drawSync() {
  const R = SY.res; if (!R || $('tab-sync').hidden) return;
  let { g, W, H } = fitCanvas($('syncPlot')), c = S.colors, box = { l: 58, r: W - 12, t: 22, b: H - 24 };
  const tb = j => R.off - R.lag + j / 25;                    // Dreem sample time on the PC clock, s after the MaM start
  const t0 = Math.max(0, tb(0)), t1 = Math.min(R.a.length / 25, tb(R.b.length)); if (t1 <= t0) return;
  const norm = (arr, i0, i1) => { const q = C.quantile(arr.slice(Math.max(0, i0), Math.max(i0 + 1, i1)), 0.99) || 1; return v => Math.min(1.1, v / q); };
  const na = norm(R.a, Math.floor(t0 * 25), Math.ceil(t1 * 25)), nb = norm(R.b, Math.floor((t0 - tb(0)) * 25), Math.ceil((t1 - tb(0)) * 25));
  const Y = frame(g, box, 0, 1.15, 'Activity (each scaled to its own maximum)', t0, t1), X = t => box.l + (t - t0) / (t1 - t0) * (box.r - box.l);
  const line = (arr, tf, nf, col, dy) => { g.strokeStyle = col; g.lineWidth = 1.2; g.beginPath(); let s = false;
    for (let i = 0; i < arr.length; i++) { const t = tf(i); if (t < t0 || t > t1) continue; const x = X(t), y = Y(nf(arr[i])) + dy; s ? g.lineTo(x, y) : (g.moveTo(x, y), s = true); } g.stroke(); };
  line(R.a, i => i / 25, na, c.accent, 0); line(R.b, tb, nb, c.bad, 0);
  g.font = '12px system-ui, sans-serif'; g.textAlign = 'right'; g.fillStyle = c.accent; g.fillText('MaM', box.r - g.measureText('Dreem (shifted)').width - 14, box.t - 7); g.fillStyle = c.bad; g.fillText('Dreem (shifted)', box.r, box.t - 7); g.textAlign = 'left';
  ({ g, W, H } = fitCanvas($('syncCurve'))); box = { l: 58, r: W - 12, t: 22, b: H - 24 };
  const cv = R.curve, rlo = Math.min(0, ...cv.map(p => p[1])), Yc = frame(g, box, rlo, 1, 'Match (correlation) for each clock shift, s', -10, 10);
  const Xc = L => box.l + (L + 10) / 20 * (box.r - box.l);
  g.strokeStyle = c.accent; g.lineWidth = 1.5; g.beginPath(); cv.forEach(([L, r], i) => i ? g.lineTo(Xc(L), Yc(r)) : g.moveTo(Xc(L), Yc(r))); g.stroke();
  g.strokeStyle = c.bad; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(Xc(R.lag), box.t); g.lineTo(Xc(R.lag), box.b); g.stroke(); g.setLineDash([]);
  g.fillStyle = c.bad; g.fillText(`${R.lag.toFixed(2)} s, r = ${R.r.toFixed(2)}`, Math.min(Xc(R.lag) + 5, box.r - 110), box.t + 14);
}
function syncSave() {
  const R = SY.res, d = SY.dreem; if (!R || !d) return;
  const parts = ['pc_unix_ms_aligned,phone_unix_ms,preview_value\n']; let s = '';
  for (let i = 0; i < d.n; i++) {
    const ph = d.t0Ms + 1000 * i / d.fs; s += (ph - R.lag * 1000).toFixed(1) + ',' + ph.toFixed(1) + ',' + d.val[i] + '\n';
    if (s.length > 1e6) { parts.push(s); s = ''; }
  }
  parts.push(s); download(new Blob(parts, { type: 'text/csv' }), `Dreem_on_PC_clock_${stamp(new Date(d.t0Ms))}.csv`);
}

// ---------- Wiring ----------
$('btnConnect').onclick = () => connectSerial().catch(e => showErr(`Connection failed: ${e.message}`));
$('btnOpen').onclick = () => $('fileLog').click();
$('fileLog').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('btnDemo').onclick = () => startDemo();
$('btnStop').onclick = () => stopSource();
for (const b of $('modeSeg').children) b.onclick = () => { if (b.dataset.mode !== S.mode) setMode(b.dataset.mode); };
for (const b of $('viewSeg').children) b.onclick = () => { S.view = b.dataset.view; for (const o of $('viewSeg').children) o.classList.toggle('on', o === b); updateCaption(); };
$('winSel').onchange = e => { S.win = Number(e.target.value); };
$('btnPause').onclick = () => {
  const e = S.engine;
  if (S.paused || !e) { S.paused = null; $('btnPause').textContent = 'Pause'; return; }
  const k = 30 * e.fs; S.paused = { raw: e.last(e.raw, k), filt: e.last(e.filt, k), aux: e.last(e.aux, k), tEnd: e.t, fs: e.fs };
  $('btnPause').textContent = 'Resume';
};
$('btnRec').onclick = () => rec.on ? stopRec() : startRec();
$('btnMark').onclick = () => addMark($('markLabel').value);
$('btnSave').onclick = () => saveCsv();
$('esCancel').onclick = () => cancelTest('it was cancelled', true);
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && !$('eyeStage').hidden) { ev.preventDefault(); return cancelTest('it was cancelled', true); }
  if (ev.code !== 'Space' || ev.repeat) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || $('tab-live').hidden) return;
  ev.preventDefault(); if (S.source) addMark($('markLabel').value);
});
$('btnCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('report').textContent); $('btnCopy').textContent = 'Copied'; }
  catch (e) { const r = document.createRange(); r.selectNodeContents($('report')); getSelection().removeAllRanges(); getSelection().addRange(r); $('btnCopy').textContent = 'Selected: press Ctrl+C'; }
  setTimeout(() => { $('btnCopy').textContent = 'Copy result'; }, 2000);
};
$('eogPlace').onchange = e => { S.eog.placement = e.target.value; if (S.engine && S.mode === 'eog') S.engine.an.placement = S.eog.placement; };
$('eogFlip').onclick = () => { S.eog.polarity *= -1; if (S.engine && S.mode === 'eog') S.engine.an.polarity = S.eog.polarity; };
$('eogSens').oninput = e => { S.eog.sensitivity = Number(e.target.value); if (S.engine && S.mode === 'eog') S.engine.an.sensitivity = S.eog.sensitivity; };
for (const b of document.querySelectorAll('nav button')) b.onclick = () => {
  for (const o of document.querySelectorAll('nav button')) { o.classList.toggle('on', o === b); $('tab-' + o.dataset.tab).hidden = o !== b; }
  if (b.dataset.tab === 'dreem') setTimeout(dvDraw, 0);
  if (b.dataset.tab === 'sync') setTimeout(drawSync, 0);
};
$('syncMamBtn').onclick = () => $('syncMam').click();
$('syncDreemBtn').onclick = () => $('syncDreem').click();
$('syncMam').onchange = e => loadSyncFile(e.target, 'mam');
$('syncDreem').onchange = e => loadSyncFile(e.target, 'dreem');
$('syncGo').onclick = () => syncAlign();
$('syncSave').onclick = () => syncSave();
window.addEventListener('resize', () => drawSync());
if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { readColors(); drawSync(); });

// ---------- Dreem live: read-only SSE stream from Dreem Local (adb forward tcp:8765) ----------
const DL = { es: null, hello: false, ever: false, n: 0, chunks: [], marks: [], offs: [], arr: [], dup: 0, last: null, off: null, t0: 0 };
function dlOffset(pc, phone) {                                // PC minus phone; the minimum over 30 s has the least transport delay
  const o = DL.offs; o.push([pc, pc - phone]); while (o.length && o[0][0] < pc - 30000) o.shift();
  let m = Infinity; for (const x of o) if (x[1] < m) m = x[1]; DL.off = m;
}
function dlRate() {
  const a = DL.arr, now = nowMs(); while (a.length && a[0][0] < now - 10000) a.shift();
  if (a.length < 3 || a[a.length - 1][0] - a[0][0] < 2000) return null;
  let s = 0; for (let k = 1; k < a.length; k++) s += a[k][1]; return s / ((a[a.length - 1][0] - a[0][0]) / 1000);
}
function dlStatus() {
  const st = $('dreemLiveState'); if (!DL.es) return;
  if (DL.lost) st.textContent = 'Dreem link lost, retrying…';
  else if (!DL.hello) st.textContent = DL.err ? 'Cannot reach Dreem Local. Phone on USB, app open, and `adb forward tcp:8765 tcp:8765` run?' : 'Connecting…';
  else if (!DL.n || nowMs() - DL.lastAt > 3000) st.textContent = 'Connected to Dreem Local. Waiting for live EEG: start Live EEG capture on the phone.';
  else {
    const ahead = -DL.off / 1000;
    st.textContent = `Receiving Dreem live EEG: ${fmt(dlRate(), 1)} values/s · phone clock ${ahead >= 0 ? '+' : '−'}${Math.abs(ahead).toFixed(2)} s vs PC (phone clock ${ahead >= 0 ? 'ahead' : 'behind'}) · ${DL.n.toLocaleString('en-US')} values`
      + (DL.dup ? ` · ${DL.dup} duplicate packets dropped` : '');
  }
  $('dreemSaveBtn').disabled = !DL.n;
}
function dlPush(pc, ph, pi, vi, v) {
  const k = DL.n & (CH - 1);
  if (k === 0) DL.chunks.push({ pc: new Float64Array(CH), ph: new Float64Array(CH), pi: new Float64Array(CH), vi: new Int8Array(CH), v: new Float64Array(CH) });
  const c = DL.chunks[DL.chunks.length - 1]; c.pc[k] = pc; c.ph[k] = ph; c.pi[k] = pi; c.vi[k] = vi; c.v[k] = v; DL.n++;
}
function dlMessage(ev) {
  let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
  const pc = nowMs();
  if (m.hello) { DL.hello = DL.ever = true; DL.lost = false; DL.err = false; }
  const phone = m.w != null ? m.w : m.clock; if (Number.isFinite(phone)) dlOffset(pc, phone);
  if (Array.isArray(m.v) && Number.isFinite(m.w)) {
    const key = m.i + '|' + m.w + '|' + m.v.join(',');
    if (key === DL.last) { DL.dup++; return; } DL.last = key;
    DL.lost = false; DL.lastAt = pc; DL.arr.push([pc, m.v.length]);
    m.v.forEach((v, j) => dlPush(m.w + DL.off, m.w, m.i, j, v));
    $('dreemScope').hidden = $('dreemCap').hidden = $('dreemScope2').hidden = $('dreemCap2').hidden = false;
  }
  dlStatus();
}
function dreemConnect() {
  if (!DL.es && DB.streaming) dbLiveStop('Switched to the phone link.');
  if (DL.es) { DL.es.close(); DL.es = null; $('dreemLiveBtn').textContent = 'Connect Dreem live'; $('dreemLiveState').textContent = DL.n ? `Disconnected. ${DL.n.toLocaleString('en-US')} values kept.` : 'Not connected'; return; }
  Object.assign(DL, { hello: false, ever: false, lost: false, err: false, n: 0, chunks: [], marks: [], offs: [], arr: [], dup: 0, last: null, off: null, t0: Date.now() });
  $('dreemSaveBtn').disabled = true; $('dreemScope').hidden = $('dreemCap').hidden = $('dreemScope2').hidden = $('dreemCap2').hidden = true;
  let es; try { es = new EventSource(T.dreemUrl || 'http://127.0.0.1:8765/events'); } catch (e) { DL.err = true; $('dreemLiveState').textContent = 'Cannot reach Dreem Local.'; return; }
  DL.es = es; $('dreemLiveBtn').textContent = 'Disconnect Dreem';
  es.onmessage = dlMessage;
  es.onerror = () => { if (DL.es !== es) return; if (DL.hello) { DL.lost = true; DL.hello = false; } else if (!DL.ever) DL.err = true; dlStatus(); };
  dlStatus();
}
async function dreemSave() {
  if (!DL.n) return;
  const marks = DL.marks.slice().sort((a, b) => a.pc - b.pc), parts = ['pc_unix_ms,phone_unix_ms,packet_index,value_index,preview_value,marker\n'];
  let mi = 0, out = '';
  for (let r = 0; r < DL.n; r++) {
    const c = DL.chunks[r >> 16], k = r & (CH - 1); let mk = '';
    while (mi < marks.length && marks[mi].pc <= c.pc[k]) mk += (mk ? ' ' : '') + marks[mi++].label;
    out += c.pc[k].toFixed(1) + ',' + c.ph[k] + ',' + c.pi[k] + ',' + c.vi[k] + ',' + c.v[k] + ',' + mk + '\n';
    if (out.length > 1e6) { parts.push(out); out = ''; await sleep(0); }
  }
  parts.push(out); download(new Blob(parts, { type: 'text/csv' }), `Dreem_live_${stamp(new Date(DL.t0))}.csv`);
}
function drawDreem(id) {
  if (!DL.n || $(id).hidden) return;
  const { g, W, H } = fitCanvas($(id)), c = S.colors, box = { l: 58, r: W - 12, t: 20, b: H - 20 }, tEnd = nowMs(), tStart = tEnd - S.win * 1000;
  const pts = []; for (let r = DL.n - 1; r >= 0; r--) { const ch = DL.chunks[r >> 16], k = r & (CH - 1), t = ch.pc[k] - (4 - ch.vi[k]) * 12; if (t < tStart - 1000) break; if (t >= tStart) pts.push([t, ch.v[k]]); }
  if (pts.length < 2) return emptyMsg(g, W, H, 'Waiting for Dreem values…');
  pts.reverse(); const vs = pts.map(p => p[1]), med = C.median(vs), mad = C.median(vs.map(v => Math.abs(v - med))) * 1.4826 || 1;
  const cl = v => Math.max(med - 8 * mad, Math.min(med + 8 * mad, v));
  const sc = autoscale(id, Math.min(...vs.map(cl)), Math.max(...vs.map(cl)), 1e-6);
  const Y = frame(g, box, sc.lo, sc.hi, 'Dreem preview value', null, null), X = t => box.l + (t - tStart) / (tEnd - tStart) * (box.r - box.l);
  g.save(); g.beginPath(); g.rect(box.l, box.t, box.r - box.l, box.b - box.t); g.clip();
  g.strokeStyle = c.bad; g.lineWidth = 1.2; g.beginPath(); pts.forEach(([t, v], i) => i ? g.lineTo(X(t), Y(cl(v))) : g.moveTo(X(t), Y(cl(v)))); g.stroke(); g.restore();
}
$('dreemLiveBtn').onclick = () => dreemConnect();
$('dreemSaveBtn').onclick = () => dreemSave();
setInterval(() => { if (DL.es) dlStatus(); }, 500);

// ---------- Dreem tab: Web Bluetooth straight to the headband, no phone ----------
// Same steps Dreem Local 0.4.2 uses on Low Energy (BandService.java). Connect: read D304 (must be Idle 0), write
// D901 identity, D601 time, D902 server settings, D706 client build. Live: check D204 charger and D304, enable D301
// notifications (little-endian float32 values). Reports: D401 id + D402 chunks; medical: D952 id + D951 chunks.
const DC = DreemCore;
const DU = id => '0000' + id.toString(16).padStart(4, '0') + '-0000-1000-8000-00805f9b34fb';
const DB_SERVICES = [0xd200, 0xd300, 0xd400, 0xd600, 0xd700, 0xd900, 0xd950];
const DB_NEEDED = [0xd203, 0xd204, 0xd301, 0xd304, 0xd601, 0xd701, 0xd706, 0xd709, 0xd901, 0xd902];
const DB = { profile: null, dev: null, gatt: null, ch: {}, q: Promise.resolve(), ready: false, streaming: false, busy: '', closing: false, pkt: 0, bad: 0, st: {}, timer: null, watchdog: null };
const hexId = id => id.toString(16).toUpperCase();
function dbSet(msg) { $('dreemBtState').textContent = msg; }
function dbOp(fn) { const p = DB.q.then(() => fn()); DB.q = p.catch(() => {}); return p; }   // one GATT operation at a time
function withTimeout(p, ms, what) { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out after ' + ms / 1000 + ' s')), ms); })]).finally(() => clearTimeout(t)); }
function dbParseProfile(text) {
  let j; try { j = JSON.parse(text); } catch (e) { throw new Error('This is not a JSON file.'); }
  const want = ['address', 'format', 'server_payload_hex', 'user_uuid', 'version'];
  if (!j || typeof j !== 'object' || Object.keys(j).sort().join() !== want.join()) throw new Error('Not a Dreem Local connection profile (unexpected fields).');
  if (j.format !== 'dreem-local-connection-profile' || j.version !== 1) throw new Error('Unsupported profile format or version.');
  if (!/^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/.test(j.address)) throw new Error('Profile has no complete Bluetooth address.');
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(j.user_uuid)) throw new Error('Profile UUID is malformed.');
  if (!/^[0-9a-fA-F]{186}$/.test(j.server_payload_hex)) throw new Error('Profile server settings must be 93 bytes of hex.');
  const pay = new Uint8Array(93); for (let i = 0; i < 93; i++) pay[i] = parseInt(j.server_payload_hex.substr(i * 2, 2), 16);
  if (new DataView(pay.buffer).getInt32(0, true) !== 89) throw new Error('Profile server settings have a wrong length prefix.');
  let srv; try { srv = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pay.subarray(4))); } catch (e) { throw new Error('Profile server settings are not valid JSON.'); }
  if (Object.keys(srv).length !== 2 || srv.user_api_url !== 'https://api.rythm.co/v1/dreem' || srv.user_auth_url !== 'https://login.rythm.co') throw new Error('Profile server settings differ from the original app.');
  return { address: j.address.toUpperCase(), uuid: new TextEncoder().encode(j.user_uuid), payload: pay };
}
function dbSessionPayloads(p) {
  let tz = 'UTC'; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) {}
  if (!/^[A-Za-z0-9_+./:-]{1,64}$/.test(tz)) tz = 'UTC';
  const z = new TextEncoder().encode(tz), t = new Uint8Array(4 + z.length), v = new Uint8Array(8);
  new DataView(t.buffer).setInt32(0, Math.floor(Date.now() / 1000), true); t.set(z, 4);
  new DataView(v.buffer).setInt32(0, 478, true); new DataView(v.buffer).setInt32(4, 2, true);
  return [[0xd901, p.uuid, 'identity (D901)'], [0xd601, t, 'time and time zone (D601)'], [0xd902, p.payload, 'server settings (D902)'], [0xd706, v, 'client version (D706)']];
}
async function dbRead(id) {
  if (!DB.ch[id]) throw new Error('Headband has no D' + hexId(id));
  const v = await dbOp(() => withTimeout(DB.ch[id].readValue(), 15000, 'Read D' + hexId(id)));
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
}
async function dbWrite(id, bytes, what) { const c = DB.ch[id]; return dbOp(() => withTimeout(c.writeValueWithResponse ? c.writeValueWithResponse(bytes) : c.writeValue(bytes), 15000, 'Writing ' + what)); }
function dbExplain(e) {
  const m = String(e && e.message || e);
  if (/pair|auth|encrypt|insufficient|security/i.test(m) || (e && e.name === 'SecurityError'))
    return m + '. Windows may need to pair with the headband: Settings → Bluetooth & devices → Add device. Untested; pairing with the PC might make the phone ask to pair again.';
  return m;
}
// ----- status -----
const ST_ROWS = [['name', 'Headband'], ['firmware', 'Firmware'], ['hardware', 'Hardware'], ['battery', 'Battery'], ['charger', 'Charger'], ['storage', 'Free storage'], ['state', 'Recording state'], ['errors', 'Error flags'], ['report', 'Latest report id']];
function dbRenderStatus() {
  const el = $('dreemStatus'); el.hidden = !DB.dev;
  el.innerHTML = ST_ROWS.map(([k, l]) => `<div><b>${l}</b><span>${DB.st[k] == null ? '—' : String(DB.st[k]).replace(/[<>&]/g, '')}</span></div>`).join('');
}
async function dbTry(id, f, key) { if (!DB.ch[id]) return; try { DB.st[key] = f(await dbRead(id)); } catch (e) { DB.st[key] = 'unavailable'; } }
async function dbStatus(full) {
  if (!DB.ready) return;
  if (full) {
    await dbTry(0xd701, DC.version, 'firmware'); await dbTry(0xd709, DC.text, 'hardware');
    await dbTry(0xd202, b => DC.int32(b) + ' MB (as reported)', 'storage'); await dbTry(0xd208, DC.errorFlags, 'errors');
  }
  await dbTry(0xd203, b => DC.battery(b) + '%', 'battery');
  await dbTry(0xd204, b => { const n = DC.int32(b); DB.plug = n; return n === 1 ? 'plugged in' : n === 0 ? 'unplugged' : 'unknown (' + n + ')'; }, 'charger');
  await dbTry(0xd304, b => { const n = DC.int32(b); DB.state = n; return DC.recordingState(n) + ' (' + n + ')'; }, 'state');
  if (full && DB.state !== 1) await dbTry(0xd401, DC.reportId, 'report');
  dbRenderStatus(); dbButtons();
}
function dbButtons() {
  const idle = DB.ready && !DB.streaming && !DB.busy;
  $('dreemRefresh').disabled = !idle; $('dreemLiveStart').disabled = !idle; $('dreemLiveStop').disabled = !DB.streaming;
  $('dreemRepLatest').disabled = !idle || !DB.ch[0xd401] || !DB.ch[0xd402]; $('dreemRepMedical').disabled = !idle || !DB.ch[0xd951] || !DB.ch[0xd952];
  $('dreemSaveBtn2').disabled = $('dreemSaveBtn').disabled = !DL.n;
}
// ----- connect / disconnect -----
async function dbConnect() {
  if (DB.dev) return dbDisconnect('Disconnected.');
  if (!navigator.bluetooth) return dbSet('This browser has no Web Bluetooth. Open the page in Chrome or Edge.');
  if (!DB.profile) return dbSet('Load your connection profile first (the JSON file exported from the Dreem Local phone app).');
  try { if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability())) return dbSet('This PC reports no Bluetooth adapter, or Bluetooth is turned off.'); } catch (e) {}
  let dev;
  try {
    const optionalServices = DB_SERVICES.map(DU);
    dev = await navigator.bluetooth.requestDevice($('dreemBtAll').checked ? { acceptAllDevices: true, optionalServices }
      : { filters: [{ services: [DU(0xd300)] }, { namePrefix: '$' }, { namePrefix: 'Dreem' }, { namePrefix: 'DREEM' }], optionalServices });
  } catch (e) {
    return dbSet(e.name === 'NotFoundError' ? 'No headband chosen. Wake the headband, disconnect it in Dreem Local (or turn the phone\'s Bluetooth off) and try again. If it is not listed, tick "show all devices".' : 'Bluetooth: ' + e.message);
  }
  Object.assign(DB, { dev, gatt: null, ch: {}, q: Promise.resolve(), ready: false, streaming: false, busy: 'connecting', closing: false, pkt: 0, bad: 0, st: { name: dev.name || 'headband' }, state: null, plug: null });
  dev.addEventListener('gattserverdisconnected', dbDropped);
  $('dreemBtBtn').textContent = 'Disconnect headband'; dbButtons();
  try {
    dbSet('Connecting to ' + (dev.name || 'headband') + '…');
    DB.gatt = await withTimeout(dev.gatt.connect(), 30000, 'Connection');
    dbSet('Connected. Reading the headband\'s features…');
    for (const s of DB_SERVICES) {
      let svc; try { svc = await DB.gatt.getPrimaryService(DU(s)); } catch (e) { continue; }
      for (const c of await svc.getCharacteristics()) DB.ch[parseInt(c.uuid.slice(4, 8), 16)] = c;
    }
    const missing = DB_NEEDED.filter(id => !DB.ch[id]);
    if (missing.length) throw new Error('This device is missing ' + missing.map(hexId).join(', ') + '. Is it the Dreem headband?');
    const st = DC.int32(await dbRead(0xd304));
    if (st === 1) throw new Error('The headband is recording a night. It was left unchanged');
    if (st !== 0) throw new Error('The headband is not idle (state ' + st + '). Stop live EEG on the phone, wait a few seconds and retry');
    for (const [id, bytes, what] of dbSessionPayloads(DB.profile)) { dbSet('Setting up the headband: ' + what + '…'); await dbWrite(id, bytes, what); }
    DB.ready = true; DB.busy = 'status'; dbSet('Connected. Reading status…');
    await dbStatus(true); DB.busy = '';
    dbSet('Connected to ' + (dev.name || 'headband') + '. Ready: start live EEG or download a report.');
    clearInterval(DB.timer); DB.timer = setInterval(dbTick, 10000); dbButtons();
  } catch (e) { DB.busy = ''; dbDisconnect('Stopped: ' + dbExplain(e)); }
}
function dbTick() { if (DB.ready && !DB.busy && !DB.closing) dbStatus(false).catch(() => {}); }   // light status poll every 10 s (the phone app polls too)
async function dbDisconnect(msg) {
  const dev = DB.dev; if (!dev || DB.closing) return; DB.closing = true;
  clearInterval(DB.timer); clearTimeout(DB.watchdog);
  if (DB.streaming && dev.gatt.connected) { dbSet('Stopping live EEG…'); try { await dbOp(() => withTimeout(DB.ch[0xd301].stopNotifications(), 5000, 'Disabling live EEG')); } catch (e) {} }
  dbCleanup(dev); dbSet(msg + (DL.n ? ` ${DL.n.toLocaleString('en-US')} live values kept; use Save Dreem live CSV.` : ''));
}
function dbCleanup(dev) {
  DB.streaming = false; DB.ready = false; DB.busy = ''; clearInterval(DB.timer); clearTimeout(DB.watchdog);
  try { DB.ch[0xd301] && DB.ch[0xd301].removeEventListener('characteristicvaluechanged', dbPacket); } catch (e) {}
  try { dev.removeEventListener('gattserverdisconnected', dbDropped); if (dev.gatt.connected) dev.gatt.disconnect(); } catch (e) {}
  DB.dev = DB.gatt = null; DB.closing = false; $('dreemBtBtn').textContent = 'Connect headband'; $('dreemStatus').hidden = true;
  $('dreemLiveInfo').textContent = ''; dbButtons();
}
function dbDropped() {
  if (!DB.dev || DB.closing) return; const wasBusy = DB.busy;
  dbCleanup(DB.dev);
  dbSet('The headband disconnected (out of range, asleep, or taken by the phone).' + (wasBusy && wasBusy !== 'status' ? ' The ' + wasBusy + ' was interrupted.' : '') + (DL.n ? ` ${DL.n.toLocaleString('en-US')} live values kept.` : '') + ' Press Connect to retry.');
}
// ----- live EEG -----
async function dbLiveStart() {
  if (!DB.ready || DB.streaming || DB.busy) return;
  DB.busy = 'live start'; dbButtons();
  try {
    if (DL.es) dreemConnect();                                   // the phone link and the direct link share one Dreem trace
    const plug = DC.int32(await dbRead(0xd204)); if (plug === 1) throw new Error('The headband is on its charger. Unplug it; live EEG is blocked while charging (the phone app blocks it too).');
    const st = DC.int32(await dbRead(0xd304)); if (st !== 0) throw new Error('Live EEG needs an idle headband; it reports ' + DC.recordingState(st) + '.');
    Object.assign(DL, { hello: true, ever: true, lost: false, err: false, n: 0, chunks: [], marks: [], offs: [], arr: [], dup: 0, last: null, off: 0, t0: Date.now() });
    for (const id of ['dreemScope', 'dreemCap', 'dreemScope2', 'dreemCap2', 'dreemScope3', 'dreemCap3']) $(id).hidden = true;
    const c = DB.ch[0xd301]; c.addEventListener('characteristicvaluechanged', dbPacket); DB.pkt = DB.bad = 0;
    $('dreemLiveInfo').textContent = 'Starting live EEG…';
    await dbOp(() => withTimeout(c.startNotifications(), 15000, 'Enabling live EEG'));
    DB.streaming = true; DB.busy = '';
    clearTimeout(DB.watchdog); DB.watchdog = setTimeout(() => { if (DB.streaming && !DB.pkt) dbLiveStop('No EEG values arrived within 10 s of enabling live EEG; stopped.'); }, 10000);
  } catch (e) { DB.busy = ''; $('dreemLiveInfo').textContent = 'Live EEG not started: ' + dbExplain(e); }
  dbButtons();
}
async function dbLiveStop(msg) {
  if (!DB.streaming) return; clearTimeout(DB.watchdog); DB.busy = 'live stop'; dbButtons();
  try { await dbOp(() => withTimeout(DB.ch[0xd301].stopNotifications(), 8000, 'Disabling live EEG')); } catch (e) {}
  try { DB.ch[0xd301].removeEventListener('characteristicvaluechanged', dbPacket); } catch (e) {}
  DB.streaming = false; DB.busy = ''; if (DB.dev) dbSet('Connected to ' + DB.st.name + '. Ready: start live EEG or download a report.');
  $('dreemLiveInfo').textContent = (typeof msg === 'string' ? msg + ' ' : 'Live EEG stopped. ') + (DL.n ? DL.n.toLocaleString('en-US') + ' values kept.' : '');
  try { await dbStatus(false); } catch (e) {} dbButtons();
}
function dbPacket(ev) {
  const dv = ev.target.value, pc = nowMs();
  if (!dv || !dv.byteLength || dv.byteLength % 4) { DB.bad++; return; }
  const v = []; for (let o = 0; o < dv.byteLength; o += 4) { const x = dv.getFloat32(o, true); if (!Number.isFinite(x)) { DB.bad++; return; } v.push(x); }
  const pi = DB.pkt++; DL.lastAt = pc; DL.arr.push([pc, v.length]);
  v.forEach((x, j) => dlPush(pc, Math.round(pc), pi, j, x));     // direct link: no phone clock, so both time columns are the PC clock
  if ($('dreemScope3').hidden) for (const id of ['dreemScope', 'dreemCap', 'dreemScope2', 'dreemCap2', 'dreemScope3', 'dreemCap3']) $(id).hidden = false;
}
function dbLiveStatus() {
  if (!DB.streaming) return;
  const t = !DB.pkt || nowMs() - DL.lastAt > 3000 ? 'Live EEG enabled, waiting for values…'
    : `Receiving: ${fmt(dlRate(), 1)} values/s · ${DL.n.toLocaleString('en-US')} values` + (DB.bad ? ` · ${DB.bad} unreadable packets skipped` : '');
  $('dreemLiveInfo').textContent = t;
  if (DB.streaming && $('dreemBtState').textContent.startsWith('Connected')) dbSet('Connected to ' + DB.st.name + '. Live EEG running.');
  $('dreemSaveBtn2').disabled = $('dreemSaveBtn').disabled = !DL.n;
}
// ----- sleep reports -----
async function dbIdleCheck() { const st = DC.int32(await dbRead(0xd304)); if (st !== 0) throw new Error('A report needs an idle headband; it reports ' + DC.recordingState(st) + '. Its activity was left unchanged.'); }
async function dbRepLatest() {
  if (!DB.ready || DB.busy || DB.streaming) return; DB.busy = 'report download'; dbButtons();
  const info = $('dreemRepState'), deadline = nowMs() + 600000;
  try {
    info.textContent = 'Checking the latest report…'; await dbIdleCheck();
    const id = DC.reportId(await dbRead(0xd401)); DB.st.report = id; dbRenderStatus();
    if (id === 'none') throw new Error('No latest report is available yet. If a night just ended, retry after the headband has finished processing.');
    const tr = new DC.ReportTransfer();
    for (;;) {
      if (nowMs() > deadline) throw new Error('Report transfer exceeded ten minutes');
      const done = tr.accept(await dbRead(0xd402));
      info.textContent = `Receiving report: ${tr.received.toLocaleString('en-US')} / ${tr.expected.toLocaleString('en-US')} bytes`;
      if (done) break; await sleep(60);
    }
    if (DC.reportId(await dbRead(0xd401)) !== id) throw new Error('The latest report changed during the download; retry');
    const raw = tr.result(); let dec = null, note = '';
    try { dec = await DC.decodeContainer(raw, 'report_container.bin'); if (dec.medical || !dec.report) throw new Error('expected a standard sleep report'); }
    catch (e) { note = e.message; dec = null; }
    if (dec) {
      const name = 'Dreem_report_' + dbReportStamp(dec.report) + '.zip';
      download(new Blob([DC.zipStore(DC.reportFiles(raw, dec, 'Low Energy D402 (MaM Lab)', { report_uuid: id, firmware: DB.st.firmware, hardware: DB.st.hardware }))], { type: 'application/zip' }), name);
      info.textContent = `Report downloaded: ${dec.report.stages.length} stage labels. Saved as ${name}; shown below.`;
      dvShowReports([{ label: 'Latest sleep report', raw, dec, files: null }], 'Downloaded from the headband just now.');
    } else {
      const name = 'Dreem_report_undecoded_' + stamp(new Date()) + '.zip';
      download(new Blob([DC.zipStore([{ name: 'report_container.bin', data: raw }, { name: 'metadata.json', data: JSON.stringify({ report_uuid: id, bytes: raw.length, decode_note: note }, null, 2) }])], { type: 'application/zip' }), name);
      info.textContent = 'Report downloaded but could not be decoded (' + note + '). The original bytes were saved as ' + name + '.';
    }
  } catch (e) { info.textContent = 'Report download stopped: ' + dbExplain(e); }
  DB.busy = ''; dbButtons();
}
async function dbRepMedical() {
  if (!DB.ready || DB.busy || DB.streaming) return; DB.busy = 'medical download'; dbButtons();
  const info = $('dreemRepState'), deadline = nowMs() + 600000, got = [], seen = new Set(); let end = '';
  try {
    info.textContent = 'Checking medical recordings…'; await dbIdleCheck();
    const idb = await dbRead(0xd952);
    if (idb.length < 8) end = 'No medical report is available';
    else if (idb.length < 16) throw new Error('Incomplete medical report identifier (' + idb.length + ' bytes)');
    while (!end) {
      if (got.length >= 100) { end = 'Stopped at the 100-report limit; there may be more'; break; }
      if (nowMs() > deadline) { end = 'Stopped at the ten-minute limit; there may be more'; break; }
      const tr = new DC.ReportTransfer();
      for (;;) {
        const b = await dbRead(0xd951);
        if (tr.expected < 0 && b.length >= 4 && DC.int32(b) > 4096) throw new Error('Medical report larger than 4096 bytes (' + DC.int32(b) + ')');
        const done = tr.accept(b); info.textContent = `Medical report ${got.length + 1}: ${tr.received} / ${tr.expected} bytes`;
        if (done) break; await sleep(60);
      }
      const raw = tr.result(), dec = await DC.decodeContainer(raw, 'medical_report.bin');
      if (!dec.medical) throw new Error('Medical endpoint returned another report format');
      if (!dec.payload.length) { end = 'Reached the end of medical reports'; break; }
      const key = DC.hex(dec.payload); if (seen.has(key)) { end = 'Reached a repeated medical report; finished'; break; }
      seen.add(key); got.push({ raw, dec }); await sleep(100);
    }
  } catch (e) { end = 'Stopped early: ' + dbExplain(e); }
  if (got.length) {
    const files = []; got.forEach((g, i) => { for (const f of DC.reportFiles(g.raw, g.dec, 'Low Energy D951 (MaM Lab)', { firmware: DB.st.firmware, hardware: DB.st.hardware })) files.push({ name: `medical-${String(i + 1).padStart(2, '0')}-${dbReportStamp(g.dec.report)}/${f.name}`, data: f.data }); });
    const name = 'Dreem_medical_' + stamp(new Date()) + '.zip';
    download(new Blob([DC.zipStore(files)], { type: 'application/zip' }), name);
    dvShowReports(got.map((g, i) => ({ label: `Medical ${i + 1}: ${dbReportWhen(g.dec.report)}`, raw: g.raw, dec: g.dec })), 'Downloaded from the headband just now.');
    info.textContent = `${end}. ${got.length} medical recording${got.length > 1 ? 's' : ''} saved as ${name}; shown below.`;
  } else info.textContent = end + '.';
  DB.busy = ''; dbButtons();
}
function dbReportStamp(r) { const s = r && r.values.record_start_unix_seconds; return s ? stamp(new Date(s * 1000)) : stamp(new Date()); }
function dbReportWhen(r) { const s = r && r.values.record_start_unix_seconds; return s ? DC.fmtTime(s, r.timezone || 'UTC').slice(0, 16) : 'time not provided'; }

// ---------- saved-file viewer: sleep reports and Dreem preview EEG ----------
const DV = { reports: [], cur: null, eeg: null, win: 10, at: 0 };
function dvClear() { for (const id of ['dreemHypno', 'dreemDur', 'dreemEegAll', 'dreemEegWin', 'dreemEegCap']) $(id).hidden = true; $('dreemText').textContent = ''; $('dreemOpenPick').hidden = $('dreemOpenSave').hidden = true; DV.eeg = null; DV.cur = null; }
function dvShowReports(list, note) {
  dvClear(); DV.reports = list; $('dreemView').hidden = false;
  const pick = $('dreemOpenPick'); pick.innerHTML = list.map((r, i) => `<option value="${i}">${r.label.replace(/[<>&]/g, '')}</option>`).join(''); pick.hidden = list.length < 2;
  $('dreemOpenInfo').textContent = note; dvReport(0);
}
function dvReport(i) {
  const it = DV.reports[i]; if (!it) return; DV.cur = it; const r = it.dec.report;
  $('dreemOpenSave').hidden = false;
  $('dreemText').textContent = DC.displayText(r) + (r.quality.length ? '\nQuality values: ' + r.quality.map(q => q == null ? '—' : q.toFixed(2)).join(', ') : '');
  const dur = DC.stageDurations(r), tot = Object.values(dur).reduce((a, b) => a + b, 0);
  $('dreemDur').hidden = !r.stages.length;
  $('dreemDur').innerHTML = Object.entries(dur).filter(([, v]) => v > 0).map(([k, v]) => `<div><b>${k}</b><span>${Math.floor(v / 3600)} h ${Math.floor(v % 3600 / 60)} min · ${(100 * v / tot).toFixed(0)}%</span></div>`).join('');
  $('dreemHypno').hidden = !r.stages.length; dvDraw();
}
const HYP = { 0: 0, 4: 1, 1: 2, 2: 3, 3: 4 }, HYPL = ['Wake', 'REM', 'N1', 'N2', 'N3'];
function dvHypno() {
  const it = DV.cur; if (!it || $('dreemHypno').hidden) return; const r = it.dec.report, cv = $('dreemHypno'), { g, W, H } = fitCanvas(cv), c = S.colors;
  const box = { l: 58, r: W - 14, t: 14, b: H - 24 }, n = r.stages.length, X = i => box.l + i / n * (box.r - box.l), Y = k => box.t + k / 4 * (box.b - box.t);
  g.font = '11px system-ui, sans-serif'; g.textAlign = 'right'; g.textBaseline = 'middle'; g.strokeStyle = c.grid; g.lineWidth = 1;
  HYPL.forEach((l, k) => { const y = Math.round(Y(k)) + .5; g.beginPath(); g.moveTo(box.l, y); g.lineTo(box.r, y); g.stroke(); g.fillStyle = c.muted; g.fillText(l, box.l - 8, y); });
  const st = r.values.record_start_unix_seconds, tz = r.timezone || 'UTC';
  if (st) { g.textAlign = 'center'; g.textBaseline = 'top'; const hours = n * 30 / 3600, step = hours > 6 ? 7200 : hours > 2 ? 3600 : hours > 1 ? 1800 : 600;
    for (let s = Math.ceil(st / step) * step; s <= st + n * 30; s += step) { const x = X((s - st) / 30); g.fillStyle = c.muted; g.fillText(DC.fmtTime(s, tz).slice(11, 16), x, box.b + 6); } }
  for (let i = 0; i < n; i++) {                              // OFF / NONE / unknown epochs: shaded gaps
    if (HYP[r.stages[i]] == null) { g.fillStyle = c.band; g.fillRect(X(i), box.t, Math.max(1, X(i + 1) - X(i)), box.b - box.t); }
  }
  g.lineWidth = 2; g.lineJoin = 'round'; let open = false;
  for (let i = 0; i < n; i++) {
    const k = HYP[r.stages[i]]; if (k == null) { if (open) { g.stroke(); open = false; } continue; }
    g.strokeStyle = k === 1 ? c.bad : k === 4 ? c.accent : c.text2;
    if (!open) { g.beginPath(); g.moveTo(X(i), Y(k)); open = true; } else g.lineTo(X(i), Y(k));
    g.lineTo(X(i + 1), Y(k)); const nk = HYP[r.stages[i + 1]];
    if (nk == null || nk !== k) { g.stroke(); open = false; if (nk != null) { g.strokeStyle = c.grid; g.lineWidth = 1; g.beginPath(); g.moveTo(X(i + 1), Y(k)); g.lineTo(X(i + 1), Y(nk)); g.stroke(); g.lineWidth = 2; } }
  }
  if (open) g.stroke();
}
function dvShowEeg(d, name) {
  dvClear(); DV.reports = []; DV.eeg = d; $('dreemView').hidden = false;
  const n = d.v.length, span = (d.t[n - 1] - d.t[0]) / 1000, rate = (n - 1) / Math.max(1e-9, span);
  DV.win = Math.min(10, Math.max(1, span)); DV.at = 0;
  for (const id of ['dreemEegAll', 'dreemEegWin', 'dreemEegCap']) $(id).hidden = false;
  $('dreemEegCap').textContent = 'Top: whole file. Click it to choose the 10 s shown below. Device preview units, scale unverified; times are when values arrived.';
  $('dreemText').textContent = `${name}\n${n.toLocaleString('en-US')} values over ${mmss(span)} (≈${rate.toFixed(1)} values/s, by arrival time)` + (d.source ? `\nSource: ${d.source}` : '') + (d.marks.length ? `\nMarkers: ${d.marks.length}` : '')
    + `\nStarted ${new Date(d.t[0]).toLocaleString()}`;
  $('dreemOpenInfo').textContent = 'Dreem preview EEG file.'; dvDraw();
}
function dvRobust(v, i0, i1) { const pick = []; const hop = Math.max(1, Math.floor((i1 - i0) / 4000)); for (let i = i0; i < i1; i += hop) pick.push(v[i]); const med = C.median(pick), mad = C.median(pick.map(x => Math.abs(x - med))) * 1.4826 || 1; return { med, mad, lo: med - 8 * mad, hi: med + 8 * mad }; }
function dvEeg() {
  const d = DV.eeg; if (!d || $('dreemEegAll').hidden) return; const c = S.colors, n = d.v.length, t0 = d.t[0], tN = d.t[n - 1];
  { const { g, W, H } = fitCanvas($('dreemEegAll')), box = { l: 58, r: W - 12, t: 8, b: H - 18 }, R = dvRobust(d.v, 0, n), cl = x => Math.max(R.lo, Math.min(R.hi, x));
    const Y = frame(g, box, R.lo, R.hi, '', 0, (tN - t0) / 1000), cols = Math.max(1, Math.round(box.r - box.l));
    g.strokeStyle = c.bad; g.lineWidth = 1; g.beginPath(); let i = 0;
    for (let px = 0; px < cols; px++) { const tEnd = t0 + (px + 1) / cols * (tN - t0); let mn = Infinity, mx = -Infinity; while (i < n && d.t[i] <= tEnd) { const x = cl(d.v[i++]); if (x < mn) mn = x; if (x > mx) mx = x; } if (mn <= mx) { g.moveTo(box.l + px + .5, Y(mx)); g.lineTo(box.l + px + .5, Y(mn) + .5); } }
    g.stroke();
    const xa = box.l + DV.at / ((tN - t0) / 1000) * (box.r - box.l), xb = box.l + Math.min(1, (DV.at + DV.win) / ((tN - t0) / 1000)) * (box.r - box.l);
    g.fillStyle = c.band; g.fillRect(xa, box.t, Math.max(2, xb - xa), box.b - box.t); g.strokeStyle = c.accent; g.strokeRect(xa + .5, box.t + .5, Math.max(2, xb - xa), box.b - box.t);
    DV.allBox = box; }
  { const { g, W, H } = fitCanvas($('dreemEegWin')), box = { l: 58, r: W - 12, t: 14, b: H - 20 }, a = t0 + DV.at * 1000, b = a + DV.win * 1000;
    let i0 = 0; while (i0 < n && d.t[i0] < a) i0++; let i1 = i0; while (i1 < n && d.t[i1] <= b) i1++;
    if (i1 - i0 < 2) return emptyMsg(g, W, H, 'No values in this window');
    const R = dvRobust(d.v, i0, i1), cl = x => Math.max(R.lo, Math.min(R.hi, x)), Y = frame(g, box, R.lo, R.hi, 'Dreem preview value', DV.at, DV.at + DV.win), X = t => box.l + (t - a) / (b - a) * (box.r - box.l);
    g.save(); g.beginPath(); g.rect(box.l, box.t, box.r - box.l, box.b - box.t); g.clip();
    g.strokeStyle = c.bad; g.lineWidth = 1.2; g.beginPath(); for (let i = i0; i < i1; i++) { const x = X(d.t[i]), y = Y(cl(d.v[i])); i === i0 ? g.moveTo(x, y) : g.lineTo(x, y); } g.stroke();
    g.fillStyle = c.mark; g.font = '11px system-ui, sans-serif'; for (const m of d.marks) if (m.t >= a && m.t <= b) { const x = X(m.t); g.fillRect(x, box.t, 1.5, box.b - box.t); g.fillText(m.label, x + 4, box.t + 10); }
    g.restore(); }
}
function dvDraw() { try { dvHypno(); dvEeg(); } catch (e) { console.warn(e); } }
$('dreemEegAll').addEventListener('click', e => {
  const d = DV.eeg, box = DV.allBox; if (!d || !box) return; const r = $('dreemEegAll').getBoundingClientRect(), span = (d.t[d.v.length - 1] - d.t[0]) / 1000;
  DV.at = Math.max(0, Math.min(Math.max(0, span - DV.win), ((e.clientX - r.left - box.l) / (box.r - box.l)) * span - DV.win / 2)); dvEeg();
});
async function dvOpen(f) {
  const info = $('dreemOpenInfo'); info.textContent = 'Reading ' + f.name + '…';
  try {
    if (f.size > 64 * 1024 * 1024) throw new Error('File is larger than 64 MB');
    const buf = new Uint8Array(await f.arrayBuffer()), low = f.name.toLowerCase();
    if (low.endsWith('.csv')) return dvShowEeg(DC.parseEegCsv(new TextDecoder().decode(buf)), f.name);
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      const ents = await DC.unzip(buf);
      if (ents.some(e => /(^|\/)(reporting_v2|pharma_report|report_pharma)\.data$/.test(e.name) && !e.name.includes('/')) && !ents.some(e => e.name.includes('/'))) {
        const dec = await DC.decodeContainer(buf, f.name); if (!dec.report) throw new Error('The report in this ZIP is empty');
        return dvShowReports([{ label: f.name, raw: buf, dec }], f.name);
      }
      // an export folder: each folder holding report_container.bin or a .data file is one report; EEG CSVs are offered too
      const groups = new Map();
      for (const e of ents) { const m = e.name.match(/^(.*\/)?([^/]+)$/), dir = m[1] || '', base = m[2]; if (!groups.has(dir)) groups.set(dir, {}); groups.get(dir)[base] = e.data; }
      const list = [];
      for (const [dir, fs] of groups) {
        try {
          let dec = null, raw = null;
          if (fs['report_container.bin']) { raw = fs['report_container.bin']; dec = await DC.decodeContainer(raw, 'report_container.bin'); }
          else for (const k of ['reporting_v2.data', 'pharma_report.data', 'report_pharma.data']) if (fs[k]) { raw = fs[k]; dec = await DC.decodeContainer(raw, k); break; }
          if (dec && dec.report) list.push({ label: (dec.medical ? 'Medical: ' : 'Sleep report: ') + dbReportWhen(dec.report) + (dir ? '  (' + dir.replace(/\/$/, '') + ')' : ''), raw, dec, t: dec.report.values.record_start_unix_seconds || 0 });
        } catch (e) { console.warn(dir, e); }
      }
      if (list.length) { list.sort((a, b) => b.t - a.t); return dvShowReports(list, `${f.name}: ${list.length} report${list.length > 1 ? 's' : ''} found. Pick one from the list.`); }
      const csv = ents.find(e => /(eeg_preview|Dreem_live_[^/]*)\.csv$/i.test(e.name));
      if (csv) return dvShowEeg(DC.parseEegCsv(new TextDecoder().decode(csv.data)), f.name + ' › ' + csv.name);
      throw new Error('No Dreem report or preview EEG found in this ZIP');
    }
    const dec = await DC.decodeContainer(buf, f.name); if (!dec.report) throw new Error('The report is empty');
    dvShowReports([{ label: f.name, raw: buf, dec }], f.name);
  } catch (e) { $('dreemView').hidden = true; info.textContent = 'Could not open ' + f.name + ': ' + e.message; }
}
$('dreemOpenBtn').onclick = () => $('dreemOpen').click();
$('dreemOpen').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) dvOpen(f); };
$('dreemOpenPick').onchange = e => dvReport(+e.target.value);
$('dreemOpenSave').onclick = () => {
  const it = DV.cur; if (!it) return; const raw = it.raw[0] === 0x50 && it.raw[1] === 0x4b ? it.raw : DC.zipStore([{ name: it.dec.medical ? 'pharma_report.data' : 'reporting_v2.data', data: it.dec.payload }]);
  download(new Blob([DC.zipStore(DC.reportFiles(raw, it.dec, 'opened file (MaM Lab)'))], { type: 'application/zip' }), (it.dec.medical ? 'Dreem_medical_' : 'Dreem_report_') + dbReportStamp(it.dec.report) + '.zip');
};
$('dreemProfileBtn').onclick = () => $('dreemProfile').click();
$('dreemProfile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    if (f.size > 2048) throw new Error('File too large for a connection profile.');
    DB.profile = dbParseProfile(await f.text());
    $('dreemProfileBtn').textContent = 'Profile loaded ✓';
    if (!DB.dev) dbSet('Profile loaded (kept in this page only, not saved). Now press Connect headband.');
  } catch (err) { DB.profile = null; $('dreemProfileBtn').textContent = 'Load connection profile'; dbSet('Profile not loaded: ' + err.message); }
};
$('dreemBtBtn').onclick = () => dbConnect();
$('dreemRefresh').onclick = async () => { if (!DB.ready || DB.busy) return; DB.busy = 'status'; dbButtons(); try { await dbStatus(true); } catch (e) {} DB.busy = ''; dbButtons(); };
$('dreemLiveStart').onclick = () => dbLiveStart();
$('dreemLiveStop').onclick = () => dbLiveStop();
$('dreemSaveBtn2').onclick = () => dreemSave();
$('dreemRepLatest').onclick = () => dbRepLatest();
$('dreemRepMedical').onclick = () => dbRepMedical();
setInterval(dbLiveStatus, 500);
window.addEventListener('resize', () => { if (!$('tab-dreem').hidden) dvDraw(); });
window.addEventListener('beforeunload', () => { try { if (DB.dev && DB.dev.gatt.connected) DB.dev.gatt.disconnect(); } catch (e) {} });

// ---------- Phone check over WebUSB (Android USB-debugging interface; the device is never opened) ----------
const NO_PHONE = 'No phone with USB debugging found. Check the cable, switch on USB debugging in Developer options and accept the prompt on the phone.';
const phoneSet = t => { $('phoneState').textContent = t; };
const phoneText = d => `Phone connected: ${d.productName || 'Android phone'} (serial ${d.serialNumber || 'unknown'}). USB debugging is switched on.`;
let phoneSeen = false;
async function phoneRefresh() {
  if (!navigator.usb) return phoneSet('This browser cannot check USB devices. Use Chrome or Edge.');
  let ds = []; try { ds = await navigator.usb.getDevices(); } catch (e) { /* ignore */ }
  if (ds.length) { phoneSeen = true; phoneSet(phoneText(ds[0])); } else if (phoneSeen) phoneSet('Phone disconnected');
}
$('phoneBtn').onclick = async () => {
  if (!navigator.usb) return phoneSet('This browser cannot check USB devices. Use Chrome or Edge.');
  try { const d = await navigator.usb.requestDevice({ filters: [{ classCode: 255, subclassCode: 66, protocolCode: 1 }] }); phoneSeen = true; phoneSet(phoneText(d)); }
  catch (e) { phoneSet(NO_PHONE); }
};
if (navigator.usb && navigator.usb.addEventListener) {
  navigator.usb.addEventListener('connect', ev => { phoneSeen = true; phoneSet(phoneText(ev.device)); });
  navigator.usb.addEventListener('disconnect', () => { phoneSeen = true; phoneRefresh(); });
}
phoneRefresh();

readColors(); setMode('emg'); updateButtons();
setInterval(refresh, 250);
requestAnimationFrame(animate);
window.__mam = { get engine() { return S.engine; }, recorder: rec, state: S, sync: SY, dreem: DL, dreemBt: DB };
})();
