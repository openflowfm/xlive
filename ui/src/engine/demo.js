// A small synthetic X-Live session, so anyone can try the app without a WING card.
// 32 channels, 48 kHz, 32-bit, 24 seconds, split across 3 files like the real thing.
import { SE_LOG } from './core.js';

const SR = 48000, CH = 32, BA = CH * 4, DATA_OFF = 32768;
const DEMO_FRAMES = [SR * 10, SR * 10, SR * 4];
const splitFrames = (n) => { const out = []; for (; n > 0; n -= SPLIT) out.push(Math.min(n, SPLIT)); return out; };
const NAMES = ['Kick', 'Snare', 'Hat', 'Tom 1', 'Tom 2', 'OH L', 'OH R', 'Bass', 'Gtr 1', 'Gtr 2', 'Keys L', 'Keys R', 'Vox 1', 'Vox 2', 'Vox 3', 'Room'];

// Deterministic sample for channel c at absolute frame t (signed 32-bit, 24-bit content):
// a quiet little 120 bpm groove (kick, snare, hats, bass, keys, a lead), so the demo is
// pleasant to play through the console. Peaks stay around -12 dBFS.
const BEAT = SR / 2;
const CHORDS = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]]; // Am F C G
const hz = (m) => 440 * 2 ** ((m - 69) / 12);
const noise = (n) => { let x = (n * 2654435761) >>> 0; x ^= x >>> 13; x = Math.imul(x, 0x5bd1e995) >>> 0; x ^= x >>> 15; return (x / 4294967296) * 2 - 1; };
function voice(c, t) {
  const sec = t / SR, inBeat = t % BEAT, beat = Math.floor(t / BEAT), bar = Math.floor(beat / 4), chord = CHORDS[bar % 4];
  const env = (rate) => Math.exp(-(inBeat / SR) * rate);
  switch (c) {
    case 0: { // kick: a pitch-dropping sine on every beat
      const tt = inBeat / SR, f = 50 + 70 * Math.exp(-tt * 30);
      return Math.sin(2 * Math.PI * (50 * tt + (70 / 30) * (1 - Math.exp(-tt * 30)))) * Math.exp(-tt * 7) * 0.5 * (f > 0 ? 1 : 0);
    }
    case 1: return beat % 2 === 1 ? noise(t) * env(18) * 0.25 + Math.sin(2 * Math.PI * 190 * sec) * env(30) * 0.15 : 0; // snare
    case 2: { const e = (t % (BEAT / 2)) / SR; return noise(t + 7) * Math.exp(-e * 60) * 0.08; } // hats
    case 3: case 4: return 0; // toms rest
    case 5: case 6: return (noise(t) * 0.009 + noise(t + c) * 0.003) * (c === 6 ? 0.85 : 1); // overheads: one room of air, a little apart
    case 7: return Math.sin(2 * Math.PI * hz(chord[0] - 24) * sec) * 0.3 * (0.6 + 0.4 * env(3)); // bass
    case 8: case 9: case 10: case 11: { // keys: a soft triad, one voice per channel pair
      // 8 and 9 each play a voice; Keys L/R (10, 11) are one stereo pad, R a touch quieter.
      const m = c >= 10 ? chord[1] + 12 : chord[c % 3];
      return (Math.sin(2 * Math.PI * hz(m) * sec) + 0.3 * Math.sin(4 * Math.PI * hz(m) * sec)) * 0.06 * (c === 11 ? 0.85 : 1);
    }
    case 12: { // lead: a slow melody with vibrato
      const step = Math.floor(sec * 2) % 8, m = chord[step % 3] + 12 + (step > 4 ? 2 : 0);
      return Math.sin(2 * Math.PI * hz(m) * sec + 0.004 * Math.sin(2 * Math.PI * 5 * sec) * hz(m)) * 0.12 * Math.min(1, ((t % (SR / 2)) / SR) * 20);
    }
    case 13: case 14: return voice(12, Math.max(0, t - (c - 12) * 1900)) * 0.5 * (c === 13 ? 1 : 0.7); // doubles, each a little late
    case 15: return noise(t + 99) * 0.004; // room
    default: return 0;
  }
}
function sample(c, t, shape) {
  if (c >= 16 && c < 24) return 0; // unused inputs: digital silence
  if (c >= 28) return 0;
  let v = c >= 24 ? voice(c - 24, t) * 0.5 : voice(c, t); // returns mirror a few channels, lower
  if (shape) v = shape(c, t, v);
  return (Math.round(Math.max(-1, Math.min(1, v)) * 8388607) << 8) | 0;
}

// A longer, show-shaped session (for Storybook and the demo video): songs with gaps between
// them, each song with its own line-up and level, the room mic catching the crowd in the gaps.
// Split into files where the WING splits them (0xFFFF8000 bytes, about 11.6 minutes at 32 ch).
const SPLIT = Math.floor(0xffff8000 / BA);
function show(seconds, seed) {
  const songs = [];
  for (let t = 20, k = 0; t < seconds - 30; k++) {
    const len = 150 + ((noise(seed * 31 + k) + 1) * 60 | 0), gap = 25 + ((noise(seed * 17 + k) + 1) * 15 | 0);
    const end = Math.min(seconds - 20, t + len);
    // Which parts play: keys sit out some songs, the doubles join on others, the toms on a few.
    const n = k + seed;
    songs.push({ start: t, end, gain: 0.7 + 0.3 * ((noise(seed * 5 + k) + 1) / 2), keys: n % 4 !== 2, doubles: n % 3 !== 1, toms: n % 5 === 3 });
    t = end + gap;
  }
  const fade = (x) => Math.max(0, Math.min(1, x));
  const shape = (c, t, v) => {
    const sec = t / SR, song = songs.find((s) => sec >= s.start - 1 && sec < s.end + 1);
    const crowd = noise(t * 3 + 5) * 0.02 * (0.6 + 0.4 * Math.sin(sec * 0.7));
    // Two audience mics (25, 26): the crowd, and the PA from the back of the room.
    if (c === 24 || c === 25) {
      const pa = song ? (voice(0, t) * 0.25 + voice(7, t) * 0.3 + voice(12, t) * 0.4 + voice(1, t) * 0.2) * fade(sec - song.start + 1) * fade(song.end + 1 - sec) : 0;
      return (pa + crowd * (song ? 1.5 : 6)) * (c === 25 ? 0.9 : 1);
    }
    if (c >= 26) return 0;
    if (!song) return c === 15 ? crowd : 0;
    // Each song breathes: quieter verses, a lift into the choruses.
    const into = sec - song.start, swell = 0.72 + 0.28 * Math.max(0, Math.sin((into / (song.end - song.start)) * Math.PI * 3 - 0.6));
    const env = fade(into + 1) * fade(song.end + 1 - sec) * song.gain * swell;
    const k = c;
    if ((k >= 8 && k <= 11 && !song.keys) || ((k === 13 || k === 14) && !song.doubles)) return 0;
    if ((k === 3 || k === 4) && song.toms) return voice(0, t + (k - 2) * 6000) * 0.4 * env;
    return c === 15 ? v * env + crowd * (1 - env) : v * env;
  };
  return { shape, songs };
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

function seLog(FRAMES, opts, songs) {
  const b = new Uint8Array(2048), v = new DataView(b.buffer);
  const id = opts?.start ?? 0x5d8ba000; // 2026-12-11 20:00:00
  v.setUint32(0, id, true); v.setUint32(4, CH, true); v.setUint32(8, SR, true); v.setUint32(12, id, true);
  // Markers: the demo's two, or the start of each song (as an engineer drops them during a show).
  const marks = songs ? songs.slice(0, 125).map((x) => Math.round(x.start * SR)) : [SR * 8, SR * 17];
  v.setUint32(16, FRAMES.length, true); v.setUint32(20, marks.length, true);
  v.setUint32(24, FRAMES.reduce((a, b) => a + b, 0), true);
  FRAMES.forEach((f, i) => v.setUint32(28 + 4 * i, f * CH, true));
  marks.forEach((m, i) => v.setUint32(0x41c + 4 * i, m, true));
  const name = opts ? opts.name ?? '' : 'Demo session';
  for (let i = 0; i < name.length; i++) b[0x7ec + i] = name.charCodeAt(i);
  return b;
}

/**
 * The demo session's files. With options, a show-shaped one instead: `seconds` long, its
 * name, its start (a FAT datetime) and a seed for its set list.
 */
export function demoFiles(opts) {
  const FRAMES = opts ? splitFrames(Math.round(opts.seconds * SR)) : DEMO_FRAMES;
  const set = opts ? show(opts.seconds, opts.seed ?? 1) : undefined, shape = set?.shape;
  const files = new Map();
  const log = seLog(FRAMES, opts, set?.songs);
  files.set(SE_LOG, { name: SE_LOG, size: log.length, read: async (o, l) => log.slice(o, o + l) });
  let start = 0;
  FRAMES.forEach((frames, i) => {
    const name = wavName(i + 1), h = header(frames), first = start, size = DATA_OFF + frames * BA;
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
          const s = sample(c, first + fr, shape);
          if ((within & 3) === 0 && p + 4 <= len) { dv.setInt32(p, s, true); p += 4; }
          else { out[p] = (s >>> ((within & 3) * 8)) & 255; p++; }
        }
        return out;
      },
    });
    start += frames;
  });
  const last = wavName(FRAMES.length + 1);
  files.set(last, { name: last, size: 0, read: async () => new Uint8Array(0) });
  return files;
}

const wavName = (n) => `${n.toString(16).toUpperCase().padStart(8, '0')}.WAV`;

export const demoNames = NAMES;
