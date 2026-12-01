// A small synthetic X-Live session, so anyone can try the app without a WING card.
// 32 channels, 48 kHz, 32-bit, 24 seconds, split across 3 files like the real thing.
import { SE_LOG } from './core.js';

const SR = 48000, CH = 32, BA = CH * 4, DATA_OFF = 32768;
const FRAMES = [SR * 10, SR * 10, SR * 4];
const NAMES = ['Kick', 'Snare', 'Hat', 'Tom 1', 'Tom 2', 'OH L', 'OH R', 'Bass', 'Gtr 1', 'Gtr 2', 'Keys L', 'Keys R', 'Vox 1', 'Vox 2', 'Vox 3', 'Room'];

// Deterministic sample for channel c at absolute frame t (signed 32-bit, 24-bit content).
function sample(c, t) {
  if (c >= 16 && c < 24) return 0;          // unused inputs: digital silence
  if (c >= 24 && c < 28) c -= 24;           // stereo returns mirror a few channels
  if (c >= 28) return 0;
  const f = 55 * Math.pow(2, (c * 5) / 12);
  const beat = (t % (SR / 2)) / SR;          // 120 bpm pulse
  const env = c < 5 ? Math.exp(-beat * (c === 2 ? 40 : 12)) : 0.6 + 0.4 * Math.sin(2 * Math.PI * 0.25 * t / SR + c);
  const v = Math.sin(2 * Math.PI * f * t / SR) * env * (0.15 + 0.5 * ((c * 7) % 10) / 10);
  return (Math.round(v * 8388607) << 8) | 0;
}

function header(frames) {
  const h = new Uint8Array(DATA_OFF), v = new DataView(h.buffer);
  const tag = (o, s) => { for (let i = 0; i < 4; i++) h[o + i] = s.charCodeAt(i); };
  const data = frames * BA;
  tag(0, 'RIFF'); v.setUint32(4, data + DATA_OFF - 8, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, CH, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * BA, true); v.setUint16(32, BA, true); v.setUint16(34, 32, true);
  tag(36, 'JUNK'); v.setUint32(40, DATA_OFF - 8 - 44, true);
  tag(DATA_OFF - 8, 'data'); v.setUint32(DATA_OFF - 4, data, true);
  return h;
}

function seLog() {
  const b = new Uint8Array(2048), v = new DataView(b.buffer);
  const id = 0x5d8ba000; // 2026-12-11 20:00:00
  v.setUint32(0, id, true); v.setUint32(4, CH, true); v.setUint32(8, SR, true); v.setUint32(12, id, true);
  v.setUint32(16, FRAMES.length, true); v.setUint32(20, 2, true);
  v.setUint32(24, FRAMES.reduce((a, b) => a + b, 0), true);
  FRAMES.forEach((f, i) => v.setUint32(28 + 4 * i, f * CH, true));
  v.setUint32(0x41c, SR * 8, true); v.setUint32(0x420, SR * 17, true);
  const name = 'Demo session';
  for (let i = 0; i < name.length; i++) b[0x7ec + i] = name.charCodeAt(i);
  return b;
}

export function demoFiles() {
  const files = new Map();
  const log = seLog();
  files.set(SE_LOG, { name: SE_LOG, size: log.length, read: async (o, l) => log.slice(o, o + l) });
  let start = 0;
  FRAMES.forEach((frames, i) => {
    const name = `0000000${i + 1}.WAV`, h = header(frames), first = start, size = DATA_OFF + frames * BA;
    files.set(name, {
      name, size,
      read: async (off, len) => {
        len = Math.max(0, Math.min(len, size - off));
        const out = new Uint8Array(len), dv = new DataView(out.buffer);
        let p = 0;
        for (; p < len && off + p < DATA_OFF; p++) out[p] = h[off + p];
        // sample-aligned fill
        while (p < len) {
          const rel = off + p - DATA_OFF, fr = Math.floor(rel / BA), within = rel % BA, c = within >> 2;
          const s = sample(c, first + fr);
          if ((within & 3) === 0 && p + 4 <= len) { dv.setInt32(p, s, true); p += 4; }
          else { out[p] = (s >>> ((within & 3) * 8)) & 255; p++; }
        }
        return out;
      },
    });
    start += frames;
  });
  files.set('00000004.WAV', { name: '00000004.WAV', size: 0, read: async () => new Uint8Array(0) });
  return files;
}

export const demoNames = NAMES;
