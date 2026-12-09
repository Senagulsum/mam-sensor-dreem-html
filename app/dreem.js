// ===== DreemCore: headband protocol helpers and report decoding (ported from Dreem Local 0.4.2 Protocol.java / ReportFiles.java) =====
const DreemCore = (() => {
  const LIMIT = 8 * 1024 * 1024, EPOCH = 30;
  const u8 = x => x instanceof Uint8Array ? x : x instanceof DataView ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x);
  const dv = x => { const b = u8(x); return new DataView(b.buffer, b.byteOffset, b.byteLength); };
  const hex = b => Array.from(u8(b), x => x.toString(16).padStart(2, '0')).join('');

  // ---------- status values ----------
  function int32(x) { const d = dv(x); if (d.byteLength < 4) throw new Error('Short integer'); return d.getInt32(0, true); }
  function battery(x) { const b = u8(x); if (![1, 4, 8].includes(b.length)) throw new Error('Unexpected battery length'); const n = b.length === 1 ? b[0] : int32(b); if (n < 0 || n > 100) throw new Error('Battery out of range'); return n; }
  function version(x) { const d = dv(x); if (d.byteLength < 12) throw new Error('Version shorter than 12 bytes'); return [0, 4, 8].map(o => d.getInt32(o, true)).join('.'); }
  function text(x) { return new TextDecoder().decode(u8(x)).replace(/\0+$/, '').replace(/[^\x20-\x7e]/g, '').trim(); }
  function recordingState(n) { return n === 0 ? 'Idle' : n === 1 ? 'Night recording' : n === 2 ? 'EEG preview' : 'Unknown (' + n + ')'; }
  function errorFlags(x) {
    const b = u8(x); if (!b.length) throw new Error('Empty error flags'); const m = b[0];
    const names = ['Wi-Fi', 'Bluetooth', 'Audio', 'Accelerometer', 'Pulse', 'EEG electronics (ADS)', 'Touchpad', 'Unknown bit 7'];
    const f = names.filter((_, i) => m & (1 << i));
    return '0x' + m.toString(16).toUpperCase().padStart(2, '0') + ': ' + (f.length ? f.join(', ') : 'no listed error flags');
  }
  function reportId(x) {
    const b = u8(x); if (b.length === 1 || (b.length === 16 && b.every(v => !v))) return 'none';
    if (b.length !== 16) throw new Error('Unexpected report id length ' + b.length);
    const h = hex(b); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  // ---------- chunked report transfer (first chunk starts with LE32 total length) ----------
  class ReportTransfer {
    constructor() { this.expected = -1; this.parts = []; this.received = 0; }
    get complete() { return this.expected > 0 && this.received === this.expected; }
    accept(x) {
      const b = u8(x); if (this.complete) throw new Error('Report already complete');
      let off = 0;
      if (this.expected < 0) {
        if (b.length < 4) throw new Error('Missing report length');
        this.expected = int32(b); off = 4;
        if (this.expected <= 0 || this.expected > LIMIT) throw new Error('No report or unsupported report size: ' + this.expected);
      }
      if (b.length === off) { if (off === 0) throw new Error('Report ended early'); return false; }
      if (b.length - off > this.expected - this.received) throw new Error('Report exceeds declared size');
      this.parts.push(b.slice(off)); this.received += b.length - off; return this.complete;
    }
    result() { if (!this.complete) throw new Error('Incomplete report'); return concat(this.parts); }
  }
  function concat(parts) { const n = parts.reduce((s, p) => s + p.length, 0), o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; }

  // ---------- ZIP (read: stored + deflate with CRC check; write: stored) ----------
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  async function inflateRaw(b) {
    if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unpack ZIP files');
    const s = new Blob([b]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function unzip(x) {
    const b = u8(x), d = dv(b); let e = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (d.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('Not a ZIP file (no end record)');
    const count = d.getUint16(e + 10, true); let p = d.getUint32(e + 16, true); const out = []; let total = 0;
    if (count > 4096) throw new Error('Too many ZIP entries');
    for (let k = 0; k < count; k++) {
      if (d.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged ZIP directory');
      const method = d.getUint16(p + 10, true), crc = d.getUint32(p + 16, true), csize = d.getUint32(p + 20, true), size = d.getUint32(p + 24, true);
      const nl = d.getUint16(p + 28, true), el = d.getUint16(p + 30, true), cl = d.getUint16(p + 32, true), lo = d.getUint32(p + 42, true);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nl)); p += 46 + nl + el + cl;
      if (name.endsWith('/')) continue;
      if (d.getUint32(lo, true) !== 0x04034b50) throw new Error('Damaged ZIP entry ' + name);
      const start = lo + 30 + d.getUint16(lo + 26, true) + d.getUint16(lo + 28, true), raw = b.subarray(start, start + csize);
      total += size; if (total > 64 * 1024 * 1024) throw new Error('ZIP expands too large');
      let data; if (method === 0) data = raw.slice(); else if (method === 8) data = await inflateRaw(raw); else throw new Error('Unsupported ZIP compression in ' + name);
      if (data.length !== size || crc32(data) !== crc) throw new Error('ZIP checksum failed for ' + name);
      out.push({ name, data });
    }
    return out;
  }
  function zipStore(files) {          // files: [{name, data(Uint8Array|string)}]
    const enc = new TextEncoder(), parts = [], dir = []; let off = 0;
    const now = new Date(), dt = ((now.getFullYear() - 1980) << 25) | ((now.getMonth() + 1) << 21) | (now.getDate() << 16) | (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : u8(f.data), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint32(10, dt >>> 0, true);
      h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true);
      const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint32(12, dt >>> 0, true);
      c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true);
      parts.push(new Uint8Array(h.buffer), name, data); dir.push(new Uint8Array(c.buffer), name); off += 30 + name.length + data.length;
    }
    const dsz = dir.reduce((s, p) => s + p.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, dsz, true); e.setUint32(16, off, true);
    return concat([...parts, ...dir, new Uint8Array(e.buffer)]);
  }

  // ---------- sleep report (protobuf) ----------
  const BETA_INTS = { 1: 'record_start_unix_seconds', 2: 'record_stop_unix_seconds', 3: 'sleep_start_unix_seconds', 4: 'sleep_stop_unix_seconds', 5: 'sleep_onset_reference_unix_seconds',
    6: 'record_duration_seconds', 7: 'sleep_duration_seconds', 8: 'sleep_onset_duration_seconds', 9: 'deep_sleep_duration_seconds', 11: 'awakening_count', 14: 'stimulation_count',
    16: 'wake_after_sleep_onset_seconds', 17: 'report_complete_code', 19: 'smart_alarm_enable_unix_seconds', 20: 'latest_alarm_unix_seconds', 21: 'actual_alarm_unix_seconds',
    23: 'favorite_position_code', 24: 'turning_count', 27: 'alarm_ring_label_code', 48: 'stop_reason_code', 49: 'is_nap_code', 64: 'metric_downsampling_factor',
    78: 'record_type_code', 79: 'first_n3_duration_seconds', 82: 'accelerometer_confidence_code', 83: 'pulse_confidence_code', 116: 'microphone_code' };
  const BETA_FLOATS = { 12: 'sleep_score', 13: 'sleep_score_confidence', 15: 'stimulation_impact_reported', 22: 'sleep_onset_score', 25: 'mean_heart_rate_reported', 26: 'heart_rate_difference_reported',
    66: 'sleep_efficiency_reported', 77: 'mean_respiration_asleep_reported', 85: 'accelerometer_confidence', 86: 'pulse_confidence', 87: 'eeg_frontal_confidence',
    88: 'eeg_occipital_confidence', 89: 'n3_confidence', 90: 'sleep_onset_confidence', 95: 'on_head_confidence', 96: 'sleep_efficiency_cbt_reported', 97: 'record_score' };
  const BETA_TEXT = { 18: 'timezone', 47: 'algorithm_version', 53: 'firmware_real_version', 54: 'firmware_root_version', 117: 'record_uuid' };
  const PHARMA_INTS = { 3: 'record_start_unix_seconds', 4: 'record_stop_unix_seconds' };
  const PHARMA_TEXT = { 1: 'record_uuid', 2: 'user_uuid', 6: 'timezone', 7: 'firmware_version', 8: 'device_uuid', 9: 'hardware_version' };
  const SIGNED_BETA = new Set([17, 48, 49, 64, 78, 82, 83, 116]);
  function cursor(b) {
    const c = { b, pos: 0 };
    c.varint = () => { let v = 0n; for (let i = 0; i < 10; i++) { if (c.pos === b.length) throw new Error('Truncated varint'); const x = b[c.pos++]; if (i === 9 && (x & 254)) throw new Error('Varint overflow'); v |= BigInt(x & 127) << BigInt(i * 7); if (!(x & 128)) return v; } throw new Error('Malformed varint'); };
    c.skip = n => { if (n > b.length - c.pos) throw new Error('Truncated fixed field'); c.pos += n; };
    c.len = () => { const n = c.varint(); if (n < 0n || n > BigInt(b.length - c.pos)) throw new Error('Truncated protobuf field'); return Number(n); };
    c.f32 = () => { const o = c.pos; c.skip(4); return new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, true); };
    return c;
  }
  const asU32 = v => { if (v < 0n || v > 0xffffffffn) throw new Error('Report uint32 out of range'); return Number(v); };
  const asI32 = v => { v = BigInt.asIntN(64, v); if (v < -2147483648n || v > 0xffffffffn) throw new Error('Report int32 out of range'); return Number(BigInt.asIntN(32, v)); };
  function parseReport(bytes, pharma) {
    const b = u8(bytes); if (b.length > LIMIT) throw new Error('Report exceeds size limit');
    const r = { format: pharma ? 'pharma' : 'beta', values: {}, metrics: {}, textValues: {}, stages: [], quality: [], warnings: [], timezone: '' };
    const ints = pharma ? PHARMA_INTS : BETA_INTS, texts = pharma ? PHARMA_TEXT : BETA_TEXT, c = cursor(b); let rec = 0;
    const wire = (f, a, e) => { if (a !== e) throw new Error('Wrong wire type for report field ' + f + ': ' + a); };
    const addQ = v => { if (r.quality.length >= 200000) throw new Error('Too many quality values'); r.quality.push(Number.isFinite(v) ? v : null); if (!Number.isFinite(v) && !r.warnings.includes('Non-finite quality values are unavailable.')) r.warnings.push('Non-finite quality values are unavailable.'); };
    const addS = v => { if (r.stages.length >= 200000) throw new Error('Too many stage labels'); r.stages.push(v); };
    while (c.pos < b.length) {
      const tag = c.varint(), fn = tag >> 3n, w = Number(tag & 7n);
      if (fn < 1n || fn > 536870911n) throw new Error('Invalid protobuf tag'); const f = Number(fn);
      if (ints[f]) { wire(f, w, 0); const raw = c.varint(); r.values[ints[f]] = !pharma && SIGNED_BETA.has(f) ? asI32(raw) : asU32(raw); rec++; continue; }
      if (texts[f]) { wire(f, w, 2); const n = c.len(); if (n > 4096) throw new Error('Report text field exceeds limit'); const s = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(c.pos, c.pos + n)); c.skip(n); r.textValues[texts[f]] = s; if (texts[f] === 'timezone') r.timezone = s; rec++; continue; }
      if (!pharma && BETA_FLOATS[f]) { wire(f, w, 5); const v = c.f32(), name = BETA_FLOATS[f]; if (Number.isFinite(v)) r.metrics[name] = v; else { delete r.metrics[name]; r.warnings.push('Non-finite device metric omitted: ' + name); } rec++; continue; }
      if (!pharma && f === 10) {
        if (w === 0) addS(asI32(c.varint()));
        else if (w === 2) { const n = c.len(), sub = cursor(b.subarray(c.pos, c.pos + n)); c.skip(n); while (sub.pos < sub.b.length) addS(asI32(sub.varint())); }
        else throw new Error('Wrong wire type for stage labels');
        rec++; continue;
      }
      if (f === (pharma ? 5 : 35)) {
        if (w === 5) addQ(c.f32());
        else if (w === 2) { const n = c.len(); if (n % 4) throw new Error('Incomplete packed quality float'); const end = c.pos + n; while (c.pos < end) addQ(c.f32()); }
        else throw new Error('Wrong wire type for quality values');
        rec++; continue;
      }
      if (w === 0) c.varint(); else if (w === 1) c.skip(8); else if (w === 5) c.skip(4); else if (w === 2) c.skip(c.len()); else throw new Error('Unsupported protobuf wire type ' + w);
    }
    if (!rec) throw new Error('No recognized ' + r.format + ' report fields');
    const st = r.values.record_start_unix_seconds, sp = r.values.record_stop_unix_seconds;
    if (st != null && sp != null && sp < st) r.warnings.push('Reported recording stop precedes its start; interval is unavailable.');
    if (st != null && sp != null && r.stages.length && st + r.stages.length * EPOCH > sp + EPOCH) r.warnings.push('Stage-label coverage extends beyond the reported recording stop; labels were not trimmed or padded.');
    if (r.timezone) { try { new Intl.DateTimeFormat('en', { timeZone: r.timezone }); } catch (e) { r.warnings.push('Unrecognized device timezone; displayed times use UTC.'); } }
    return r;
  }
  // container: a report ZIP (reporting_v2.data or pharma_report.data inside), or the bare .data file
  async function decodeContainer(bytes, name) {
    const b = u8(bytes); if (b.length > LIMIT) throw new Error('Report exceeds the 8 MB limit');
    let payload = null, medical = false;
    if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b) {
      for (const e of await unzip(b)) {
        const n = e.name; if (n !== 'reporting_v2.data' && n !== 'pharma_report.data' && n !== 'report_pharma.data') continue;
        if (payload) throw new Error('ZIP contains multiple report payloads'); payload = e.data; medical = n !== 'reporting_v2.data';
      }
      if (!payload) throw new Error('No supported sleep report in this ZIP');
    } else {
      const l = (name || '').toLowerCase().split(/[\\/]/).pop();
      if (l === 'reporting_v2.data') payload = b; else if (l === 'pharma_report.data' || l === 'report_pharma.data') { payload = b; medical = true; }
      else throw new Error('Choose a report ZIP, reporting_v2.data or pharma_report.data');
    }
    return { payload, medical, report: payload.length ? parseReport(payload, medical) : null };
  }

  const LABELS = { '-2': 'NONE', '-1': 'OFF', 0: 'WAKE', 1: 'N1', 2: 'N2', 3: 'N3', 4: 'REM' };
  const stageLabel = v => LABELS[v] || 'UNKNOWN';
  function stageDurations(r) {
    const o = {}; if (!r.stages.length) return o;
    for (const l of ['WAKE', 'N1', 'N2', 'N3', 'REM', 'OFF', 'NONE', 'UNKNOWN']) o[l] = 0;
    for (const s of r.stages) o[stageLabel(s)] += EPOCH; return o;
  }
  const interval = r => { const a = r.values.record_start_unix_seconds, b = r.values.record_stop_unix_seconds; return a == null || b == null || b < a ? null : b - a; };
  function zoneOf(r) { try { if (r.timezone) { new Intl.DateTimeFormat('en', { timeZone: r.timezone }); return r.timezone; } } catch (e) {} return 'UTC'; }
  function fmtTime(sec, tz) {
    const p = {}; for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' }).formatToParts(new Date(sec * 1000))) p[x.type] = x.value;
    let off = (p.timeZoneName || 'GMT').replace('GMT', ''); if (!off) off = 'Z';
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${off}`;
  }
  const time = (r, k) => r.values[k] == null ? 'Not provided' : fmtTime(r.values[k], zoneOf(r));
  const dur = s => s == null ? 'Not provided' : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min ${s % 60} s`;
  function displayText(r) {
    const L = [r.format === 'pharma' ? 'Recording summary (medical report)' : 'Sleep report'];
    L.push('Recording started: ' + time(r, 'record_start_unix_seconds'), 'Recording ended: ' + time(r, 'record_stop_unix_seconds'));
    const iv = interval(r); if (iv != null) L.push('Recording interval: ' + dur(iv));
    if (r.format === 'pharma') L.push('Sleep stages, sleep-onset timing and EEG are not included in this report.');
    else {
      L.push('Sleep started: ' + time(r, 'sleep_start_unix_seconds'), 'Sleep ended: ' + time(r, 'sleep_stop_unix_seconds'),
        'Time to fall asleep: ' + dur(r.values.sleep_onset_duration_seconds), 'Total sleep: ' + dur(r.values.sleep_duration_seconds),
        'Awake after sleep onset: ' + dur(r.values.wake_after_sleep_onset_seconds), 'Awakenings: ' + (r.values.awakening_count != null ? r.values.awakening_count : 'Not provided'));
      if (!r.stages.length) L.push('No sleep-stage labels provided.');
      else { L.push(r.stages.length + ' stage labels, 30 seconds each'); for (const [k, v] of Object.entries(stageDurations(r))) if (v > 0) L.push(`${k}: ${dur(v)} (from stage labels)`); }
    }
    if (r.quality.length) L.push(r.quality.length + ' device quality values; timing not specified');
    L.push(r.timezone ? 'Reported timezone: ' + r.timezone : 'Timezone not provided; displayed times use UTC.');
    return L.concat(r.warnings).join('\n');
  }
  // Java Float.toString / Double.toString look-alikes, so CSVs match the phone app's files
  function jSci(v, p) { let [m, e] = v.toExponential(p - 1).split('e'); if (!m.includes('.')) m += '.0'; return m + 'E' + Number(e); }
  function jFloat(v) {
    if (v === 0) return '0.0'; const a = Math.abs(v);
    for (let p = 1; p <= 9; p++) { const s = v.toPrecision(p); if (Math.fround(Number(s)) === v) return a < 1e-3 || a >= 1e7 ? jSci(v, p) : (Number.isInteger(Number(s)) ? Number(s).toFixed(1) : String(Number(s))); }
    return String(v);
  }
  function jDouble(v) { return Number.isInteger(v) && Math.abs(v) < 1e7 ? v.toFixed(1) : String(v); }
  function csvCell(s) { s = String(s); if (s && '=+@'.includes(s[0])) s = "'" + s; if (s.startsWith('-') && !/^-[0-9]+(\.[0-9]+)?([Ee][+-]?[0-9]+)?$/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; }
  function summaryCsv(r) {
    const rows = [['report_format', r.format, '', 'schema']];
    for (const [k, v] of Object.entries(r.values)) rows.push([k, String(v), k.endsWith('unix_seconds') ? 'Unix seconds' : k.endsWith('seconds') ? 'seconds' : k.endsWith('count') ? 'count' : 'device code', 'device']);
    for (const [k, v] of Object.entries(r.metrics)) rows.push([k, jDouble(v), 'unscaled device value', 'device']);
    for (const [k, v] of Object.entries(r.textValues)) rows.push([k, v, 'text', 'device']);
    for (const [k, v] of Object.entries(stageDurations(r))) rows.push(['stage_' + k.toLowerCase() + '_duration', String(v), 'seconds', 'derived from reported 30-second stage labels']);
    const iv = interval(r); if (iv != null) rows.push(['recording_interval', String(iv), 'seconds', 'derived: record stop minus record start']);
    r.warnings.forEach((w, i) => rows.push(['note_' + (i + 1), w, 'text', 'decoder']));
    return 'metric,value,unit,source\n' + rows.map(x => x.map(csvCell).join(',')).join('\n') + '\n';
  }
  function stagesCsv(r) {
    const st = r.values.record_start_unix_seconds; let s = 'epoch_index,device_stage_code,device_stage_label,start_unix_seconds,end_unix_seconds,epoch_duration_seconds\n';
    r.stages.forEach((v, i) => { const t = st == null ? null : st + i * EPOCH; s += `${i},${v},${stageLabel(v)},${t == null ? '' : t},${t == null ? '' : t + EPOCH},${EPOCH}\n`; });
    return s;
  }
  function qualityCsv(r) { return 'sample_index,reported_quality\n' + r.quality.map((q, i) => `${i},${q == null ? '' : jFloat(q)}\n`).join(''); }
  function summaryJson(r, medical, source) {
    const o = { format: r.format, source, timezone: r.timezone, ...r.values, ...r.metrics, ...r.textValues, stage_codes: r.stages, stage_epoch_seconds: r.stages.length ? EPOCH : null,
      stage_count: r.stages.length, quality_values: r.quality, warnings: r.warnings,
      interpretation: medical ? 'Medical recording metadata. This format contains no EEG samples, sleep stages or sleep-onset metric.' : 'Device-generated sleep metrics and stage labels. Missing fields are unavailable; no stages were estimated from preview EEG.' };
    return JSON.stringify(o, null, 2);
  }
  // The same files the phone app saves for a report, ready to put in one ZIP
  function reportFiles(raw, dec, source, extra) {
    const r = dec.report, f = [{ name: 'report_container.bin', data: raw }, { name: dec.medical ? 'pharma_report.data' : 'reporting_v2.data', data: dec.payload },
      { name: 'summary.txt', data: displayText(r) }, { name: 'summary.csv', data: summaryCsv(r) }, { name: 'summary.json', data: summaryJson(r, dec.medical, source) }];
    if (r.stages.length) f.push({ name: 'sleep_stages.csv', data: stagesCsv(r) });
    if (r.quality.length) f.push({ name: 'signal_quality.csv', data: qualityCsv(r) });
    f.push({ name: 'metadata.json', data: JSON.stringify(Object.assign({ format_version: 1, kind: dec.medical ? 'medical_recording_report' : 'sleep_report', source, saved_unix_ms: Date.now(), transfer_complete: true, decoded: true, bytes: u8(raw).length, contains_raw_eeg: false }, extra || {}), null, 2) });
    return f;
  }

  // ---------- Dreem preview EEG CSV (Dreem Local eeg_preview.csv, or Dreem_live_*.csv saved by MaM Lab) ----------
  function parseEegCsv(textIn) {
    const lines = textIn.split(/\r?\n/), head = lines[0].replace(/^﻿/, '').trim().split(',');
    let iT = head.indexOf('received_unix_ms'); if (iT < 0) iT = head.indexOf('pc_unix_ms');
    const iV = head.indexOf('preview_value'), iS = head.indexOf('source'), iM = head.indexOf('marker');
    if (iT < 0 || iV < 0) throw new Error('Not a Dreem preview CSV (needs a time column and preview_value).');
    const t = [], v = [], marks = []; let src = null;
    for (let i = 1; i < lines.length; i++) {
      const q = lines[i].split(','); if (q.length <= iV) continue;
      if (iS >= 0) { const s = (q[iS] || '').trim(); if (src == null) src = s; if (s !== src) continue; }
      const a = Number(q[iT]), b = Number(q[iV]); if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      t.push(a); v.push(b); if (iM >= 0 && q[iM] && q[iM].trim()) marks.push({ t: a, label: q[iM].trim() });
    }
    if (v.length < 2) throw new Error('No preview values in this file.');
    return { t: Float64Array.from(t), v: Float64Array.from(v), marks, source: src };
  }

  return { LIMIT, EPOCH, hex, int32, battery, version, text, recordingState, errorFlags, reportId, ReportTransfer, crc32, unzip, zipStore,
    parseReport, decodeContainer, stageLabel, stageDurations, interval, fmtTime, displayText, summaryCsv, stagesCsv, qualityCsv, summaryJson, reportFiles, parseEegCsv, jFloat };
})();
if (typeof module !== 'undefined') module.exports = DreemCore;
