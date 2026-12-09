// ===== MaM Lab core: stream parsing, filters, signal checks, EMG / EOG / ECG analysis (no DOM) =====
const MaMCore = (() => {
  'use strict';
  const VREF = 5.0, ADC_MAX = 1023, MAINS_HZ = 50;
  // Gains printed on the MaM Sense poster. Input-referred microvolts are therefore approximate.
  const GAIN = { emg: 800, eog: 1200, ecg: 800 };
  const toVolts = c => c * VREF / ADC_MAX;
  const toMicroV = (c, mode) => c * VREF / ADC_MAX / GAIN[mode] * 1e6;

  // ---------- small statistics ----------
  function quantile(arr, q) {
    if (!arr.length) return NaN;
    const a = Float64Array.from(arr).sort();
    const p = (a.length - 1) * q, lo = Math.floor(p), hi = Math.min(a.length - 1, lo + 1);
    return a[lo] + (a[hi] - a[lo]) * (p - lo);
  }
  const median = arr => quantile(arr, 0.5);
  function meanSd(arr) {
    const n = arr.length; if (!n) return { mean: NaN, sd: NaN };
    let s = 0; for (let i = 0; i < n; i++) s += arr[i];
    const m = s / n; let v = 0; for (let i = 0; i < n; i++) v += (arr[i] - m) * (arr[i] - m);
    return { mean: m, sd: Math.sqrt(v / Math.max(1, n - 1)) };
  }

  // ---------- filters (RBJ biquads, transposed direct form II) ----------
  class Biquad {
    constructor(b0, b1, b2, a1, a2) { this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2; this.z1 = 0; this.z2 = 0; }
    step(x) { const y = this.b0 * x + this.z1; this.z1 = this.b1 * x - this.a1 * y + this.z2; this.z2 = this.b2 * x - this.a2 * y; return y; }
  }
  function rbj(type, fs, f0, Q) {
    const w = 2 * Math.PI * f0 / fs, c = Math.cos(w), al = Math.sin(w) / (2 * Q), a0 = 1 + al;
    let b0, b1, b2;
    if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; }
    else if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; }
    else { b0 = 1; b1 = -2 * c; b2 = 1; }                       // notch
    return new Biquad(b0 / a0, b1 / a0, b2 / a0, -2 * c / a0, (1 - al) / a0);
  }
  const BW = { 2: [0.70710678], 4: [0.54119610, 1.30656296] };  // Butterworth section Qs
  const butter = (type, fs, f0, order) => BW[order].map(q => rbj(type, fs, f0, q));
  class Chain {
    constructor(stages) { this.s = stages; }
    step(x) { for (let i = 0; i < this.s.length; i++) x = this.s[i].step(x); return x; }
  }
  // Display / analysis filter for each board mode. Returns the chain and a text description.
  function makeFilters(mode, fs) {
    const st = []; let text;
    if (mode === 'emg') {
      const lp = Math.round(Math.min(450, 0.42 * fs));
      st.push(...butter('hp', fs, 20, 4), ...butter('lp', fs, lp, 4));
      const notches = [50, 100, 150].filter(f => f < lp);
      notches.forEach(f => st.push(rbj('notch', fs, f, 30)));
      text = `20–${lp} Hz band-pass, notches at ${notches.join(', ')} Hz`;
    } else if (mode === 'eog') {
      st.push(...butter('lp', fs, 10, 4), rbj('hp', fs, 0.05, 0.70710678));
      text = '0.05–10 Hz (the board itself passes 0.1–6.2 Hz)';
    } else {
      st.push(...butter('hp', fs, 0.5, 2), ...butter('lp', fs, 40, 4));
      if (fs > 2.4 * MAINS_HZ) st.push(rbj('notch', fs, MAINS_HZ, 30));
      text = '0.5–40 Hz band-pass, 50 Hz notch';
    }
    return { chain: new Chain(st), text };
  }

  class MovingRms {
    constructor(n) { this.n = n; this.buf = new Float64Array(n); this.i = 0; this.sum = 0; this.count = 0; this.steps = 0; }
    step(x) {
      const sq = x * x; this.sum += sq - this.buf[this.i]; this.buf[this.i] = sq; this.i = (this.i + 1) % this.n;
      if (this.count < this.n) this.count++;
      if (++this.steps >= this.n * 200) { this.steps = 0; let s = 0; for (let k = 0; k < this.n; k++) s += this.buf[k]; this.sum = s; }
      return Math.sqrt(Math.max(0, this.sum) / this.count);
    }
  }

  // The old sketch delivers unevenly spaced samples. Everything downstream assumes a steady rate,
  // so samples are first put on a uniform grid by linear interpolation between neighbours.
  class Resampler {
    constructor(fsOut) { this.per = 1e6 / fsOut; this.t0 = null; this.v0 = 0; this.tOut = 0; }
    push(tUs, v, emit) {
      if (this.t0 == null) { this.t0 = tUs; this.v0 = v; this.tOut = tUs; emit(v, tUs); this.tOut += this.per; return; }
      if (tUs <= this.t0) return;
      if (tUs - this.t0 > 50 * this.per) { this.tOut = tUs; }                 // long gap: restart the grid, do not invent data
      while (this.tOut <= tUs) { emit(this.v0 + (v - this.v0) * (this.tOut - this.t0) / (tUs - this.t0), this.tOut); this.tOut += this.per; }
      this.t0 = tUs; this.v0 = v;
    }
  }

  // ---------- raw-signal health check (runs on raw ADC counts) ----------
  function signalCheck(raw, fs) {
    const n = raw.length; let mn = Infinity, mx = -Infinity, sum = 0, clip = 0;
    for (let i = 0; i < n; i++) { const v = raw[i]; if (v < mn) mn = v; if (v > mx) mx = v; sum += v; if (v <= 1 || v >= 1022) clip++; }
    const mean = sum / n; let vr = 0, ws = 0; const win = new Float64Array(n);
    for (let i = 0; i < n; i++) { const d = raw[i] - mean; vr += d * d; const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)); win[i] = d * w; ws += w; }
    vr /= n; let mainsAmp = 0;
    if (fs > 2.2 * MAINS_HZ) for (let f = MAINS_HZ - 0.3; f <= MAINS_HZ + 0.301; f += 0.05) {   // mains drifts a little and the Uno clock is not exact
      const w0 = 2 * Math.PI * f / fs, cw = Math.cos(w0), sw = Math.sin(w0); let re = 0, im = 0, c = 1, sn = 0;
      for (let i = 0; i < n; i++) { re += win[i] * c; im -= win[i] * sn; const t = c * cw - sn * sw; sn = c * sw + sn * cw; c = t; }
      const a = 2 * Math.hypot(re, im) / ws; if (a > mainsAmp) mainsAmp = a;                     // sine amplitude, counts
    }
    const base = median(raw);
    return {
      baselineCounts: base, baselineV: toVolts(base), minC: mn, maxC: mx, sd: Math.sqrt(vr),
      clipFrac: clip / n, mainsAmp, mainsShare: Math.min(1, (mainsAmp * mainsAmp / 2) / Math.max(vr, 1e-9)),
    };
  }
  // Turns the numbers into plain-language verdicts. level: good | warn | bad
  function assess(chk, fsEff, fsNominal, lost) {
    const out = [], V = chk.baselineV, v2 = V.toFixed(2);
    if (chk.sd < 0.6 && chk.maxC - chk.minC <= 3) {
      out.push({ id: 'power', level: 'bad', title: 'Flat output', text: `The output sits at ${v2} V and does not move. The amplifier is not running: check the 9 V battery, the DC plug, and that OUT goes to A0.` });
    } else if (V < 0.15 || V > 4.6) {
      out.push({ id: 'power', level: 'bad', title: 'Output pinned at a rail', text: `Baseline ${v2} V is at the edge of the 0–5 V range, so the signal is cut off.` });
    } else if (V > 3.2) {
      out.push({ id: 'power', level: 'bad', title: 'Baseline too high', text: `Baseline ${v2} V. A baseline this high usually means the board is fed 5 V instead of 9 V. Check the battery voltage and the DC plug.` });
    } else if (V < 0.4) {
      out.push({ id: 'power', level: 'warn', title: 'Baseline low', text: `Baseline ${v2} V leaves little room for downward swings.` });
    } else {
      out.push({ id: 'power', level: 'good', title: 'Amplifier biased', text: `Baseline ${v2} V, with room to swing both ways.` });
    }
    if (chk.clipFrac > 0.02) out.push({ id: 'clip', level: 'bad', title: 'Clipping', text: `${(100 * chk.clipFrac).toFixed(1)}% of samples hit the ADC limits.` });
    else if (chk.clipFrac > 0.0005) out.push({ id: 'clip', level: 'warn', title: 'Occasional clipping', text: `${(100 * chk.clipFrac).toFixed(2)}% of samples hit the ADC limits.` });
    else out.push({ id: 'clip', level: 'good', title: 'No clipping', text: `Range ${chk.minC}–${chk.maxC} of 0–1023 counts.` });
    const mv = chk.mainsAmp * VREF / ADC_MAX * 1000, share = Math.round(100 * chk.mainsShare);
    if (chk.mainsAmp > 10) out.push({ id: 'mains', level: 'bad', title: 'Strong 50 Hz hum', text: `${mv.toFixed(0)} mV of mains hum (${share}% of the signal). Unplug the laptop charger, keep the leads together and away from adapters.` });
    else if (chk.mainsAmp > 3) out.push({ id: 'mains', level: 'warn', title: 'Moderate 50 Hz hum', text: `${mv.toFixed(0)} mV of mains hum (${share}% of the signal). The filters remove it; better skin contact and twisted leads reduce it at the source.` });
    else out.push({ id: 'mains', level: 'good', title: 'Low 50 Hz hum', text: `${mv.toFixed(1)} mV of mains hum.` });
    if (fsNominal && Math.abs(fsEff - fsNominal) / fsNominal > 0.02)
      out.push({ id: 'rate', level: 'warn', title: 'Sample rate off', text: `Receiving ${fsEff.toFixed(0)} samples/s instead of ${fsNominal}. The old sketch cannot push its long text lines through 115200 baud; upload MaMLab_Firmware to fix it.` });
    else if (lost > 0) out.push({ id: 'rate', level: 'warn', title: 'Samples lost', text: `${lost} samples missing at ${fsEff.toFixed(0)} samples/s.` });
    else out.push({ id: 'rate', level: 'good', title: 'Sampling steady', text: `${fsEff.toFixed(0)} samples/s, none lost.` });
    return out;
  }

  // ---------- EMG: envelope, activation, % of maximum ----------
  class EmgAnalyzer {
    constructor(fs) {
      this.fs = fs; this.rms = new MovingRms(Math.max(8, Math.round(0.1 * fs))); this.env = 0;
      this.hist = []; this.dec = Math.max(1, Math.round(fs / 10)); this.k = 0; this.floor = 0;
      this.rest = null; this.restSd = 0; this.max = null; this.active = false; this.bursts = 0; this.on = 0; this.off = 0;
    }
    get threshold() {
      if (this.rest != null) return Math.max(this.rest * 2, this.rest + 4 * this.restSd, 1.5);
      return this.floor > 0 ? Math.max(this.floor * 2.5, 1.5) : Infinity;
    }
    step(y) {
      const env = this.env = this.rms.step(y);
      if (++this.k >= this.dec) {
        this.k = 0; this.hist.push(env); if (this.hist.length > 200) this.hist.shift();
        if (this.hist.length >= 20 && this.hist.length % 5 === 0) this.floor = quantile(this.hist, 0.2);
      }
      const thr = this.threshold;
      if (!this.active) {
        if (env > thr) { if (++this.on > 0.05 * this.fs) { this.active = true; this.bursts++; this.off = 0; } } else this.on = 0;
      } else if (env < thr * 0.7) { if (++this.off > 0.15 * this.fs) { this.active = false; this.on = 0; } } else this.off = 0;
      return env;
    }
    percentMax() {
      if (this.rest == null || this.max == null || this.max <= this.rest) return null;
      return Math.max(0, Math.min(150, 100 * (this.env - this.rest) / (this.max - this.rest)));
    }
  }
  // Power spectrum helpers (radix-2 FFT) for the EMG median frequency
  function fftPower(x) {
    const n = x.length, re = Float64Array.from(x), im = new Float64Array(n);
    for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2, xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
    const p = new Float64Array(n / 2); for (let i = 0; i < n / 2; i++) p[i] = re[i] * re[i] + im[i] * im[i];
    return p;
  }
  function medianFrequency(x, fs, lo = 20, hi = 450) {
    const n = x.length, w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = x[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
    const p = fftPower(w), df = fs / n; let tot = 0; const a = Math.ceil(lo / df), b = Math.min(p.length - 1, Math.floor(Math.min(hi, fs / 2) / df));
    for (let i = a; i <= b; i++) { const f = i * df; if (Math.abs(f % 50) < 2 || Math.abs(f % 50) > 48) continue; tot += p[i]; }
    let acc = 0;
    for (let i = a; i <= b; i++) { const f = i * df; if (Math.abs(f % 50) < 2 || Math.abs(f % 50) > 48) continue; acc += p[i]; if (acc >= tot / 2) return f; }
    return NaN;
  }

  // ---------- EOG: blinks and gaze shifts, told apart by eye velocity ----------
  // A gaze shift is one fast movement (the trace steps and then drifts back, because the board is AC-coupled).
  // A blink is a fast movement followed within 0.45 s by an equally fast movement the other way.
  // Working on velocity makes the detector blind to the slow drift-back after a step.
  class EogAnalyzer {
    constructor(fs) {
      this.fs = fs; this.sensitivity = 6; this.minStep = 5; this.polarity = 1; this.placement = 'horizontal';
      this.dec = Math.max(1, Math.round(fs / 100)); this.c = 0; this.ring = new Float64Array(8); this.k = 0;
      this.vh = []; this.noise = 1; this.state = 'idle'; this.gaze = 'center'; this.events = []; this.blinkTimes = []; this.refUntil = 0;
    }
    get threshold() { return Math.max(this.sensitivity * this.noise, this.minStep); }   // counts moved in 40 ms
    step(y, t) {
      if (++this.c < this.dec) return null; this.c = 0;                    // work at 100 Hz
      const yOld = this.ring[(this.k + 4) % 8]; this.ring[this.k % 8] = y; this.k++; if (this.k < 8) return null;
      const v = y - yOld, a = Math.abs(v), sg = Math.sign(v), T = this.threshold;
      this.vh.push(v); if (this.vh.length > 600) this.vh.shift();
      if (this.vh.length >= 100 && this.k % 25 === 0) this.noise = Math.max(0.3, 1.4826 * median(this.vh.map(Math.abs)));
      const S = this;
      if (S.state === 'idle') {
        if (t >= S.refUntil && a > T) { S.state = 'm1'; S.s1 = sg; S.pk1 = a; S.t1 = t; S.y0 = yOld; S.yEnd = y; }
        return null;
      }
      if (S.state === 'm1') {                                              // first movement in progress
        if (sg === S.s1 && a > 0.3 * T) { if (a > S.pk1) { S.pk1 = a; S.t1 = t; } S.yEnd = y; return null; }
        S.amp1 = S.yEnd - S.y0; S.state = 'wait'; S.tWait = t; S.pk2 = 0;
      }
      if (S.state === 'wait') {                                            // is there a matching movement back?
        if (sg === -S.s1 && a > Math.max(0.5 * T, 0.4 * S.pk1)) { S.state = 'm2'; S.pk2 = a; S.y1 = yOld; S.yEnd2 = y; S.t2 = t; return null; }
        if (t - S.tWait < 0.45) return null;
        return S.finish('gaze', t);
      }
      if (sg === -S.s1 && a > 0.3 * T) { if (a > S.pk2) { S.pk2 = a; S.t2 = t; } S.yEnd2 = y; return null; }
      const amp2 = S.yEnd2 - S.y1;
      return S.finish(Math.abs(amp2) >= 0.5 * Math.abs(S.amp1) ? 'blink' : 'gaze', t);
    }
    finish(kind, t) {
      this.state = 'idle'; this.refUntil = t + 0.05; const s = this.s1 * this.polarity; let type;
      if (kind === 'blink') type = 'blink';
      else {
        const dir = this.placement === 'horizontal' ? (s > 0 ? 'right' : 'left') : (s > 0 ? 'up' : 'down');
        if (this.gaze !== 'center' && dir !== this.gaze) { type = 'center'; this.gaze = 'center'; } else { type = dir; this.gaze = dir; }
      }
      const e = { t: kind === 'blink' ? (this.t1 + this.t2) / 2 : this.t1, type, amp: Math.abs(this.amp1), sign: this.s1, kind };
      this.events.push(e); if (this.events.length > 2000) this.events.shift();
      if (type === 'blink') { this.blinkTimes.push(e.t); if (this.blinkTimes.length > 5000) this.blinkTimes.shift(); }
      return e;
    }
    blinkRate(now, started) {            // blinks per minute over the last 60 s
      const span = Math.min(60, now - started); if (span < 5) return null;
      let n = 0; for (let i = this.blinkTimes.length - 1; i >= 0 && this.blinkTimes[i] > now - span; i--) n++;
      return n * 60 / span;
    }
  }

  // ---------- ECG: QRS detection (Pan–Tompkins style), heart rate and HRV ----------
  class EcgAnalyzer {
    constructor(fs) {
      this.fs = fs; this.bp = new Chain([...butter('hp', fs, 5, 2), ...butter('lp', fs, 15, 2)]);
      this.prev = 0; this.n = 0; this.N = Math.max(3, Math.round(0.12 * fs)); this.w = new Float64Array(this.N); this.wi = 0; this.ws = 0;
      this.learnN = Math.round(2 * fs); this.lmax = 0; this.lsum = 0; this.spk = 0; this.npk = 0;
      this.inQrs = false; this.pv = 0; this.pt = 0; this.lastBeat = -10; this.tLow = 0; this.blockMax = 0; this.blockN = 0;
      this.beats = []; this.rr = [];
    }
    get threshold() { return this.npk + 0.25 * (this.spk - this.npk); }
    step(x, t) {
      const y = this.bp.step(x), d = (y - this.prev); this.prev = y; const sq = d * d;
      this.ws += sq - this.w[this.wi]; this.w[this.wi] = sq; this.wi = (this.wi + 1) % this.N;
      const m = Math.max(0, this.ws / this.N); this.n++;
      if (this.n <= this.learnN) {
        if (this.n > this.N * 2) { if (m > this.lmax) this.lmax = m; this.lsum += m; }
        if (this.n === this.learnN) { this.spk = 0.5 * this.lmax; this.npk = this.lsum / Math.max(1, this.learnN - 2 * this.N) * 0.5; this.tLow = t; }
        return null;
      }
      let beat = null; const thr = this.threshold;
      if (!this.inQrs) {
        if (m > thr && t - this.lastBeat > 0.25) { this.inQrs = true; this.pv = m; this.pt = t; }
        else {
          if (t - this.lastBeat < 0.3) { this.blockMax = 0; this.blockN = 0; }
          else {
            if (m > this.blockMax) this.blockMax = m;
            if (++this.blockN >= 0.2 * this.fs) { this.npk = 0.125 * Math.min(this.blockMax, thr) + 0.875 * this.npk; this.blockMax = 0; this.blockN = 0; }
          }
          if (t - this.tLow > 2.5) { this.spk *= 0.5; this.tLow = t; }      // no beat for 2.5 s: lower the bar
        }
      } else {
        if (m > this.pv) { this.pv = m; this.pt = t; }
        if (m < 0.5 * this.pv || t - this.pt > 0.2) {
          this.inQrs = false; this.spk = 0.125 * this.pv + 0.875 * this.spk;
          const bt = this.pt - this.N / (2 * this.fs);
          if (this.beats.length) { const rr = bt - this.beats[this.beats.length - 1]; if (rr > 0.3 && rr < 2.0) this.rr.push(rr); }
          this.beats.push(bt); this.lastBeat = this.pt; this.tLow = this.pt; beat = { t: bt };
          if (this.beats.length > 4000) this.beats.shift(); if (this.rr.length > 4000) this.rr.shift();
        }
      }
      return beat;
    }
    stats() {
      const rr = this.rr.slice(-150); if (rr.length < 3) return { bpm: null, beats: this.beats.length };
      const ok = rr.map((v, i) => { const loc = median(rr.slice(Math.max(0, i - 2), i + 3)); return Math.abs(v - loc) <= 0.2 * loc; });
      const nn = rr.filter((v, i) => ok[i]); let s2 = 0, k = 0;
      for (let i = 1; i < rr.length; i++) if (ok[i] && ok[i - 1]) { s2 += (rr[i] - rr[i - 1]) ** 2; k++; }
      return {
        bpm: 60 / median(rr.slice(-5)), rrMs: 1000 * rr[rr.length - 1], beats: this.beats.length,
        sdnn: nn.length > 4 ? 1000 * meanSd(nn).sd : null, rmssd: k > 4 ? 1000 * Math.sqrt(s2 / k) : null,
        accepted: nn.length / rr.length, n: rr.length,
      };
    }
  }

  // ---------- serial text stream from the Uno (old "DATA," lines and the compact v2 format) ----------
  class StreamParser {
    constructor(onSample, onStatus) {
      this.onSample = onSample; this.onStatus = onStatus || (() => {}); this.buf = '';
      this.reset();
    }
    reset(rateHz) {
      this.count = 0; this.lost = 0; this.errors = 0; this.next = 0; this.periodUs = rateHz ? 1e6 / rateHz : 1000;
      this.tUs = 0; this.lastRawUs = null; this.syncIdx = null; this.syncUs = 0; this.format = null; this.slips = 0;
    }
    feed(text) {
      this.buf += text; let p;
      while ((p = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, p).trim(); this.buf = this.buf.slice(p + 1); if (line) this.line(line); }
      if (this.buf.length > 4096) this.buf = '';
    }
    unwrap(us) {       // Arduino micros() is a 32-bit counter that wraps every 71.6 minutes
      if (this.lastRawUs == null) this.tUs = us; else this.tUs += (us - this.lastRawUs) >>> 0;
      this.lastRawUs = us; return this.tUs;
    }
    line(s) {
      const c = s.charCodeAt(0);
      if (c >= 48 && c <= 57) {                                  // compact sample: just the ADC value
        const v = Number(s);
        if (!Number.isInteger(v) || v > ADC_MAX || this.syncIdx == null) { this.errors++; return; }
        const idx = this.next++; this.count++; this.format = 'fast';
        this.onSample(idx, this.syncUs + (idx - this.syncIdx) * this.periodUs, v);
      } else if (c === 68 && s.startsWith('DATA,')) {            // DATA,idx,us,adc
        const q = s.split(','); const idx = Number(q[1]), us = Number(q[2]), v = Number(q[3]);
        if (q.length !== 4 || !Number.isInteger(idx) || !Number.isInteger(us) || !Number.isInteger(v) || v < 0 || v > ADC_MAX) { this.errors++; return; }
        if (this.count && idx > this.next) this.lost += idx - this.next;
        this.next = idx + 1; this.count++; this.format = 'legacy';
        this.onSample(idx, this.unwrap(us), v);
      } else if (c === 84 && s.startsWith('T,')) {               // T,idx,us  sync line before sample idx
        const q = s.split(','); const idx = Number(q[1]), us = Number(q[2]);
        if (q.length !== 3 || !Number.isInteger(idx) || !Number.isInteger(us)) { this.errors++; return; }
        if (this.syncIdx != null && idx !== this.next) { if (idx > this.next) this.lost += idx - this.next; this.next = idx; }
        const t = this.unwrap(us);
        if (this.syncIdx != null && idx > this.syncIdx) {
          const per = (t - this.syncUs) / (idx - this.syncIdx);
          if (Math.abs(per - this.periodUs) > 0.2 * this.periodUs) this.slips++;
        } else this.next = idx;
        this.syncIdx = idx; this.syncUs = t;
      } else if (s.startsWith('STATUS:') || s.startsWith('INFO:')) {
        const m = /^STATUS:FAST_STARTED,(\d+)/.exec(s); if (m) { this.reset(Number(m[1])); }
        if (s === 'STATUS:MEASUREMENT_STARTED') this.reset(500);
        this.onStatus(s);
      } else this.errors++;
    }
  }

  // ---------- saved logs ----------
  // Reads the app's own CSV and the older EMG_arm_eventlog CSV (needs raw_adc and arduino_time_us columns).
  function parseLogCsv(text) {
    const nl = text.indexOf('\n'); const head = text.slice(0, nl).trim().split(',');
    const ci = n => head.indexOf(n); const iAdc = ci('raw_adc'), iT = ci('arduino_time_us'), iPh = ci('phase_name'), iMode = ci('mode'), iPc = ci('pc_unix_ms'), iMk = ci('marker');
    if (iAdc < 0 || iT < 0) throw new Error('This file has no raw_adc / arduino_time_us columns.');
    const lines = text.split('\n'), n = lines.length - 1, tUs = new Float64Array(n), adc = new Int16Array(n), pc = iPc >= 0 ? new Float64Array(n) : null;
    const phases = [], markers = []; let k = 0, last = '', mode = null;
    for (let i = 1; i < lines.length; i++) {
      const L = lines[i]; if (L.length < 3) continue; const q = L.split(',');
      const a = Number(q[iAdc]), t = Number(q[iT]); if (!Number.isFinite(a) || !Number.isFinite(t)) continue;
      tUs[k] = t; adc[k] = a; if (pc) pc[k] = Number(q[iPc]);
      if (iPh >= 0) { const ph = (q[iPh] || '').trim(); if (ph !== last) { phases.push({ i: k, name: ph }); last = ph; } }
      if (iMk >= 0 && q[iMk] && q[iMk].trim()) markers.push({ i: k, label: q[iMk].trim() });
      if (iMode >= 0 && !mode && q[iMode]) mode = q[iMode].trim();
      k++;
    }
    if (k < 10) throw new Error('No samples found in this file.');
    const fs = (k - 1) / ((tUs[k - 1] - tUs[0]) / 1e6);
    return { n: k, tUs: tUs.subarray(0, k), adc: adc.subarray(0, k), pc: pc ? pc.subarray(0, k) : null, phases, markers, mode, fs };
  }
  // Dreem Local "eeg_preview.csv": packet_index,received_unix_ms,elapsed_ns,value_index,preview_value,source
  function parseDreemCsv(text) {
    const lines = text.split('\n'), head = lines[0].replace(/^﻿/, '').trim().split(',');
    const iW = head.indexOf('received_unix_ms'), iV = head.indexOf('preview_value'), iS = head.indexOf('source'), iP = head.indexOf('packet_index');
    if (iW < 0 || iV < 0) throw new Error('Not a Dreem Local preview CSV (needs received_unix_ms and preview_value).');
    const val = [], wall = []; let src = null;
    for (let i = 1; i < lines.length; i++) {
      const q = lines[i].split(','); if (q.length <= iV) continue;
      if (iS >= 0) { const s = (q[iS] || '').trim(); if (src == null) src = s; if (s !== src) continue; }
      const v = Number(q[iV]), w = Number(q[iW]); if (!Number.isFinite(v) || !Number.isFinite(w)) continue;
      val.push(v); wall.push(w);
    }
    const n = val.length; if (n < 50) throw new Error('No preview values in this file.');
    const fs = (n - 5) / ((wall[n - 1] - wall[0]) / 1000);
    return { n, val: Float64Array.from(val), t0Ms: wall[0], fs, source: src };   // sample i is at t0Ms + 1000*i/fs (phone clock)
  }

  // ---------- aligning two recordings (MaM and Dreem) on a shared event train ----------
  // Feature = smoothed |deflection| sampled at 25 Hz. slow: 0.5–8 Hz (blinks, eye movements). fast: >20 Hz (muscle).
  function featureTrack(x, fs, kind) {
    const st = kind === 'fast' ? butter('hp', fs, Math.min(20, 0.3 * fs), 2) : [...butter('hp', fs, 0.5, 2), ...butter('lp', fs, Math.min(8, 0.3 * fs), 2)];
    const ch = new Chain(st), sm = new MovingRms(Math.max(2, Math.round(0.2 * fs))), step = fs / 25, out = [];
    const pick = [], hop = Math.max(1, Math.ceil(x.length / 5000)); for (let i = 0; i < x.length; i += hop) pick.push(x[i]);
    const med = median(pick), lim = 20 * 1.4826 * median(pick.map(v => Math.abs(v - med))) + 1e-9; let acc = 0;
    for (let i = 0; i < x.length; i++) {
      const v = Math.max(-lim, Math.min(lim, x[i] - med)), e = sm.step(ch.step(v));
      acc += 1; if (acc >= step) { acc -= step; out.push(e); }
    }
    return Float64Array.from(out);    // 25 Hz
  }
  // a, b: 25 Hz feature tracks; offsetS: start of b minus start of a using the clocks as recorded.
  // Returns how many seconds b's clock must be shifted to match a (positive = b's clock is ahead).
  function bestLag(a, b, offsetS, maxLagS = 10) {
    const F = 25, la = a.length, lb = b.length; let best = { lag: 0, r: -2 };
    const curve = [];
    for (let L = -maxLagS * F; L <= maxLagS * F; L++) {
      const sh = Math.round(offsetS * F) - L; let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
      for (let i = Math.max(0, sh), j = i - sh; i < la && j < lb; i++, j++) { const u = Math.log1p(a[i]), v = Math.log1p(b[j]); sa += u; sb += v; saa += u * u; sbb += v * v; sab += u * v; n++; }
      if (n < 10 * F) continue;
      const r = (sab - sa * sb / n) / Math.sqrt(Math.max(1e-12, (saa - sa * sa / n) * (sbb - sb * sb / n)));
      curve.push([L / F, r]); if (r > best.r) best = { lag: L / F, r, n };
    }
    return { ...best, curve };
  }

  return { VREF, ADC_MAX, GAIN, MAINS_HZ, toVolts, toMicroV, quantile, median, meanSd, Biquad, Chain, butter, rbj, makeFilters, MovingRms, Resampler,
    signalCheck, assess, EmgAnalyzer, medianFrequency, EogAnalyzer, EcgAnalyzer, StreamParser, parseLogCsv, parseDreemCsv, featureTrack, bestLag };
})();
if (typeof module !== 'undefined') module.exports = MaMCore;
