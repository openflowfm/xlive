// X-Live format core: parsing Behringer WING / X32 X-Live sessions and
// splitting them into mono stems. Pure JS, no DOM: runs in the page, a Worker,
// or Node (tests). The Tauri build does the same work in Rust (src-tauri).
//
// A "source file" is { name, size, read(offset, length) -> Promise<Uint8Array> }.

export const SE_LOG = 'SE_LOG.BIN';
export const OUT_FOLDER = 'X-Live Stems';
export const HEADER_BYTES = 80;

const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u16 = (b, o) => b[o] | (b[o + 1] << 8);

export function fatDateTime(v) {
  const d = v >>> 16, t = v & 0xffff;
  const y = 1980 + (d >> 9), mo = (d >> 5) & 15, da = d & 31;
  const h = t >> 11, mi = (t >> 5) & 63, s = (t & 31) * 2;
  if (mo < 1 || mo > 12 || da < 1 || h > 23 || mi > 59) return null;
  const p = n => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(da)} ${p(h)}:${p(mi)}:${p(s)}`;
}

// SE_LOG.BIN layout (little-endian u32), confirmed on WING cards:
// 0x000 session id (FAT date/time of start)  0x004 channels  0x008 sample rate
// 0x010 takes (files)  0x014 marker count  0x018 total frames
// 0x01C take sizes[256] in 4-byte words      0x41C markers[125] (unverified)
// 0x7EC name, NUL-terminated (unverified)
export function parseSeLog(b) {
  if (b.length < 0x1c) throw new Error('SE_LOG.BIN is too short');
  const info = {
    sessionId: u32(b, 0), channels: u32(b, 4), sampleRate: u32(b, 8),
    takes: u32(b, 0x10), markerCount: u32(b, 0x14), totalFrames: u32(b, 0x18),
    takeWords: [], markers: [], name: '',
  };
  const n = Math.min(info.takes, 256);
  for (let i = 0; i < n && 0x1c + 4 * i + 4 <= b.length; i++) info.takeWords.push(u32(b, 0x1c + 4 * i));
  const m = Math.min(info.markerCount, 125);
  if (m && b.length >= 0x41c + 4 * m) {
    const marks = [];
    for (let i = 0; i < m; i++) marks.push(u32(b, 0x41c + 4 * i));
    if (marks.every(x => x <= Math.max(info.totalFrames, 1))) info.markers = marks;
  }
  if (b.length >= 0x800) {
    let s = '';
    for (let i = 0x7ec; i < 0x800 && b[i]; i++) s += String.fromCharCode(b[i]);
    if (/^[\x20-\x7e]+$/.test(s)) info.name = s.trim();
  }
  return info;
}

export async function parseWavHeader(file) {
  const head = await file.read(0, 12);
  const tag = String.fromCharCode(...head.subarray(0, 4));
  if ((tag !== 'RIFF' && tag !== 'RF64') || String.fromCharCode(...head.subarray(8, 12)) !== 'WAVE')
    throw new Error('not a WAV file');
  let pos = 12, fmt = null;
  while (pos + 8 <= file.size) {
    const ck = await file.read(pos, 8);
    const id = String.fromCharCode(...ck.subarray(0, 4)), len = u32(ck, 4);
    if (id === 'fmt ') {
      const f = await file.read(pos + 8, Math.min(len, 40));
      let format = u16(f, 0);
      if (format === 0xfffe && f.length >= 26) format = u16(f, 24);
      fmt = { format, channels: u16(f, 2), sampleRate: u32(f, 4), blockAlign: u16(f, 12), bits: u16(f, 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('data chunk before fmt chunk');
      const off = pos + 8, avail = file.size - off;
      return { ...fmt, dataOffset: off, dataSize: (len === 0 || len === 0xffffffff) ? avail : Math.min(len, avail) };
    }
    pos += 8 + len + (len & 1);
  }
  throw new Error('no data chunk');
}

export function sortWavNames(names) {
  const key = n => { const s = n.replace(/\.wav$/i, ''); return /^[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : Infinity; };
  return names.filter(n => /\.wav$/i.test(n) && !n.startsWith('._')).sort((a, b) => key(a) - key(b) || (a < b ? -1 : 1));
}

// files: map name -> source file. Returns the session model (same shape as the Rust backend).
export async function loadSession(folderName, files, extra = {}) {
  const log = parseSeLog(await files.get(SE_LOG).read(0, 2048));
  const warnings = [];
  const wavs = sortWavNames([...files.keys()]);
  const nTakes = log.takes || wavs.length;
  if (wavs.length < nTakes)
    warnings.push(`SE_LOG lists ${nTakes} files but only ${wavs.length} WAVs are present; export stops at the last one found.`);
  for (const e of wavs.slice(nTakes))
    if (files.get(e).size > 0) warnings.push(`${e} is not part of the session log and is ignored.`);

  const parts = []; let fmt0 = null;
  for (const [i, name] of wavs.slice(0, nTakes).entries()) {
    const f = files.get(name);
    let h;
    try { h = await parseWavHeader(f); } catch (e) { warnings.push(`${name}: unreadable (${e.message}); export stops before it.`); break; }
    if (!fmt0) fmt0 = h;
    else if (h.channels !== fmt0.channels || h.sampleRate !== fmt0.sampleRate || h.bits !== fmt0.bits) {
      warnings.push(`${name} has a different format; export stops before it.`); break;
    }
    let size = h.dataSize;
    const logged = (log.takeWords[i] || 0) * 4;
    if (logged && logged !== size) {
      if (logged < size) size = logged;
      warnings.push(`${name}: size differs from SE_LOG (file ${h.dataSize} B, log ${logged} B).`);
    }
    if (size % h.blockAlign) { warnings.push(`${name} ends on a partial frame; it is dropped.`); size -= size % h.blockAlign; }
    parts.push({ name, dataOffset: h.dataOffset, dataSize: size, frames: size / h.blockAlign });
  }
  if (!fmt0) throw new Error('no readable WAV files');
  if (fmt0.format !== 1) throw new Error(`unsupported sample format ${fmt0.format}`);
  if (![16, 24, 32].includes(fmt0.bits)) throw new Error(`unsupported bit depth ${fmt0.bits}`);
  const frames = parts.reduce((a, p) => a + p.frames, 0);
  if (log.totalFrames && log.totalFrames !== frames) warnings.push(`SE_LOG says ${log.totalFrames} frames, files contain ${frames}.`);
  const sr = fmt0.sampleRate;
  return {
    id: log.sessionId.toString(16).toUpperCase().padStart(8, '0'),
    folderName, name: log.name, started: fatDateTime(log.sessionId),
    channels: fmt0.channels, sampleRate: sr, bits: fmt0.bits, blockAlign: fmt0.blockAlign,
    frames, duration: sr ? frames / sr : 0, files: parts, fileCount: parts.length,
    inputBytes: parts.reduce((a, p) => a + p.dataSize, 0),
    markers: log.markers.map(f => ({ frame: f, seconds: f / sr })), warnings, ...extra,
  };
}

function sampleReader(bytes) {
  if (bytes === 2) return (b, i) => ((b[i] | (b[i + 1] << 8)) << 16) >> 16;
  if (bytes === 3) return (b, i) => ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) << 8) >> 8;
  return (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
}

// Peak level per channel (dBFS, null = digital silence) from short excerpts across the session.
export async function previewLevels(s, files, points = 24, seconds = 0.5) {
  const ch = s.channels, ba = s.blockAlign, sw = s.bits / 8, rd = sampleReader(sw);
  const want = Math.max(1, Math.floor(s.sampleRate * seconds));
  const peaks = new Array(ch).fill(0);
  for (let k = 0; k < points; k++) {
    let t = Math.floor(s.frames * (k + 0.5) / points);
    for (const p of s.files) {
      if (t < p.frames) {
        const n = Math.min(want, p.frames - t);
        const b = await files.get(p.name).read(p.dataOffset + t * ba, n * ba);
        const nf = Math.floor(b.length / ba);
        for (let c = 0; c < ch; c++) {
          let pk = peaks[c];
          for (let i = 0, o = c * sw; i < nf; i++, o += ba) { const v = Math.abs(rd(b, o)); if (v > pk) pk = v; }
          peaks[c] = pk;
        }
        break;
      }
      t -= p.frames;
    }
  }
  const full = 2 ** (s.bits - 1);
  return peaks.map(p => p ? Math.round(200 * Math.log10(p / full)) / 10 : null);
}

export function wavHeader(dataBytes, sampleRate, bits) {
  const ba = bits / 8, riff = dataBytes + HEADER_BYTES - 8, rf64 = riff > 0xffffffff;
  const h = new Uint8Array(HEADER_BYTES), v = new DataView(h.buffer);
  const tag = (o, s) => { for (let i = 0; i < 4; i++) h[o + i] = s.charCodeAt(i); };
  const u64 = (o, x) => { v.setUint32(o, x % 2 ** 32, true); v.setUint32(o + 4, Math.floor(x / 2 ** 32), true); };
  tag(0, rf64 ? 'RF64' : 'RIFF'); v.setUint32(4, rf64 ? 0xffffffff : riff, true); tag(8, 'WAVE');
  if (rf64) { tag(12, 'ds64'); v.setUint32(16, 28, true); u64(20, riff); u64(28, dataBytes); u64(36, dataBytes / ba); v.setUint32(44, 0, true); }
  else { tag(12, 'JUNK'); v.setUint32(16, 28, true); }
  tag(48, 'fmt '); v.setUint32(52, 16, true); v.setUint16(56, 1, true); v.setUint16(58, 1, true);
  v.setUint32(60, sampleRate, true); v.setUint32(64, sampleRate * ba, true); v.setUint16(68, ba, true); v.setUint16(70, bits, true);
  tag(72, 'data'); v.setUint32(76, rf64 ? 0xffffffff : dataBytes, true);
  return h;
}

export const safeName = s => (String(s).replace(/[\/\\:*?"<>|\x00-\x1f]/g, '_').trim().replace(/^\.+|\.+$/g, '').slice(0, 80)) || 'stem';
export const stemFileName = (idx, name) => name ? `${String(idx + 1).padStart(2, '0')} ${safeName(name)}.wav` : `${String(idx + 1).padStart(2, '0')}.wav`;
export const sessionLabel = s => safeName([s.started ? s.started.slice(0, 16).replace(':', '') : '', s.name, s.id].filter(Boolean).join(' '));
export const outputBytes = (s, n, bits) => n * (s.frames * bits / 8 + HEADER_BYTES);

export function hms(sec) {
  sec = Math.round(sec);
  return `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

export function infoText(s, channels, bits) {
  const lines = [
    `X-Live session ${s.id}`, `Recorded: ${s.started || 'unknown'}`,
    `Length: ${hms(s.duration)} (${s.frames} frames @ ${s.sampleRate} Hz)`,
    `Stems: ${channels.length} mono WAV, ${bits}-bit`,
    `Source files: ${s.files.map(f => f.name).join(', ')}`, '',
  ];
  if (s.markers.length) { lines.push('Markers:'); s.markers.forEach((m, i) => lines.push(`  ${i + 1}  ${hms(m.seconds)}  (frame ${m.frame})`)); }
  return lines.join('\n') + '\n';
}
export const markersCsv = s => 'marker,seconds,frame\n' + s.markers.map((m, i) => `${i + 1},${m.seconds.toFixed(6)},${m.frame}\n`).join('');

// Split one interleaved block into per-channel byte buffers.
// Output keeps the most significant bytes; a wider output zero-pads the low bytes.
export function splitBlock(b, nFrames, ba, srcBytes, dstBytes, channelIdx, outs) {
  const shift = srcBytes - dstBytes;
  for (let j = 0; j < channelIdx.length; j++) {
    const out = outs[j], base = channelIdx[j] * srcBytes;
    if (dstBytes === 3 && srcBytes === 4) {
      for (let i = 0, o = 0, s = base + 1; i < nFrames; i++, s += ba) { out[o++] = b[s]; out[o++] = b[s + 1]; out[o++] = b[s + 2]; }
    } else if (dstBytes === srcBytes) {
      for (let i = 0, o = 0, s = base; i < nFrames; i++, s += ba) for (let k = 0; k < dstBytes; k++) out[o++] = b[s + k];
    } else {
      for (let i = 0, o = 0, s = base; i < nFrames; i++, s += ba)
        for (let k = 0; k < dstBytes; k++, o++) { const sk = shift + k; out[o] = sk >= 0 && sk < srcBytes ? b[s + sk] : 0; }
    }
  }
}

// Stream the whole session through splitBlock.
// openWriter(fileName) -> { write(Uint8Array), writeAt(pos, Uint8Array), close() } (all may be async).
export async function exportStems(s, files, channels, bits, openWriter, { onProgress, isCancelled, chunkBytes = 16 << 20 } = {}) {
  const ba = s.blockAlign, sw = s.bits / 8, dw = bits / 8;
  const writers = [];
  for (const [idx, name] of channels) {
    const w = await openWriter(stemFileName(idx, name));
    await w.write(wavHeader(0, s.sampleRate, bits));
    writers.push(w);
  }
  const idx = channels.map(c => c[0]);
  const chunk = Math.max(ba, chunkBytes - (chunkBytes % ba));
  let done = 0; const t0 = Date.now(); let last = 0;
  for (const [fi, p] of s.files.entries()) {
    const f = files.get(p.name);
    let pos = p.dataOffset, left = p.dataSize;
    while (left > 0) {
      if (isCancelled && isCancelled()) throw new DOMExceptionLike('cancelled');
      const b = await f.read(pos, Math.min(chunk, left));
      if (!b.length) throw new Error(`${p.name} ended early`);
      const len = b.length - (b.length % ba), n = len / ba;
      pos += len; left -= len;
      const outs = idx.map(() => new Uint8Array(n * dw));
      splitBlock(b, n, ba, sw, dw, idx, outs);
      for (let j = 0; j < writers.length; j++) await writers[j].write(outs[j]);
      done += len;
      const now = Date.now();
      if (onProgress && (now - last > 250 || done === s.inputBytes)) {
        last = now; const el = (now - t0) / 1000;
        onProgress({ done, total: s.inputBytes, file: p.name, fileIndex: fi + 1, fileCount: s.files.length, rate: el ? done / el : 0, elapsed: el });
      }
    }
  }
  const dataBytes = s.frames * dw;
  for (const w of writers) {
    if (dataBytes & 1) await w.write(new Uint8Array(1));
    await w.writeAt(0, wavHeader(dataBytes, s.sampleRate, bits));
    await w.close();
  }
  return { elapsed: (Date.now() - t0) / 1000 };
}

export class DOMExceptionLike extends Error { constructor(m) { super(m); this.name = 'AbortError'; } }
