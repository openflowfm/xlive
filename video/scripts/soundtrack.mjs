// The video's sound, rendered offline (never played): Friday's show from the stories' card,
// mixed to stereo straight from the generated card data, the way the console's defaults
// would hear it. node soundtrack.mjs <out.wav> <session seconds to start at> <seconds>
import { writeFileSync } from 'node:fs';
import { demoFiles } from '../../ui/src/engine/demo.js';
import { loadSession } from '../../ui/src/engine/core.js';

const [out, from = '443', len = '60'] = process.argv.slice(2);
// Friday at the Roxy, as ui/src/stories/backend.ts puts it on the card.
const files = demoFiles({ seconds: 2 * 3600 + 11 * 60 + 40, name: 'Friday at the Roxy', seed: 3 });
const s = await loadSession('5D8BA000', files);
const SR = s.sampleRate, CH = s.channels, BA = s.blockAlign;
// Gain (dB) and pan (-1 L … 1 R) per channel: drums, bass, guitars, keys, vocals, room, audience.
const MIX = {
  0: [-3, 0], 1: [-4, 0.05], 2: [-12, 0.3], 3: [-6, -0.25], 4: [-6, 0.25], 5: [-6, -1], 6: [-6, 1], 7: [-3, 0],
  8: [-6, -0.5], 9: [-6, 0.5], 10: [-7, -1], 11: [-7, 1], 12: [0, 0], 13: [-8, -0.35], 14: [-8, 0.35], 15: [-14, 0],
  24: [-14, -1], 25: [-14, 1],
};
const start = Math.round(+from * SR), frames = Math.round(+len * SR);
const L = new Float32Array(frames), R = new Float32Array(frames);
const gains = Object.entries(MIX).map(([c, [db, pan]]) => {
  const g = 10 ** (db / 20), a = ((pan + 1) * Math.PI) / 4;
  return [+c, g * Math.cos(a) * Math.SQRT2, g * Math.sin(a) * Math.SQRT2];
});
const BLOCK = SR;
for (let f = 0; f < frames; f += BLOCK) {
  const n = Math.min(BLOCK, frames - f);
  // Find the file and offset for this block (blocks never straddle a file: the split is far apart).
  let t = start + f, part = null;
  for (const p of s.files) { if (t < p.frames) { part = p; break; } t -= p.frames; }
  const m = Math.min(n, part.frames - t);
  const b = await files.get(part.name).read(part.dataOffset + t * BA, m * BA);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < m; i++) {
    let l = 0, r = 0;
    for (const [c, gl, gr] of gains) { const v = dv.getInt32(i * BA + c * 4, true) / 2147483648; l += v * gl; r += v * gr; }
    L[f + i] = l; R[f + i] = r;
  }
}
// Level: RMS to -16 dBFS, then a soft clip so nothing goes over.
let sum = 0; for (let i = 0; i < frames; i++) sum += L[i] * L[i] + R[i] * R[i];
const rms = Math.sqrt(sum / (2 * frames)), k = 10 ** (-16 / 20) / (rms || 1);
const pcm = Buffer.alloc(44 + frames * 4);
const soft = (x) => Math.tanh(x * k * 1.1) / 1.1;
let peak = 0;
for (let i = 0; i < frames; i++) {
  const l = soft(L[i]), r = soft(R[i]); peak = Math.max(peak, Math.abs(l), Math.abs(r));
  pcm.writeInt16LE(Math.round(l * 32767), 44 + i * 4); pcm.writeInt16LE(Math.round(r * 32767), 46 + i * 4);
}
pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + frames * 4, 4); pcm.write('WAVEfmt ', 8); pcm.writeUInt32LE(16, 16);
pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(2, 22); pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 4, 28); pcm.writeUInt16LE(4, 32); pcm.writeUInt16LE(16, 34);
pcm.write('data', 36); pcm.writeUInt32LE(frames * 4, 40);
writeFileSync(out, pcm);
console.log(`${out}: ${len} s from ${from} s, peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS, gain ${(20 * Math.log10(k)).toFixed(1)} dB`);
