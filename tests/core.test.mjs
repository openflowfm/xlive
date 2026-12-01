// Runs the export engine on the synthetic demo session and checks every stem
// against the interleaved source, including across the file splits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSession, exportStems, parseWavHeader, previewLevels, wavHeader } from '../ui/src/engine/core.js';
import { demoFiles } from '../ui/src/engine/demo.js';

async function run(bits, chans) {
  const files = demoFiles();
  const s = await loadSession('DEMO', files);
  const out = new Map();
  await exportStems(s, files, chans.map(c => [c, '']), bits, async name => {
    const parts = []; let header;
    const w = { write: b => { parts.push(b.slice()); }, writeAt: (p, b) => { header = b; }, close: () => {
      const total = parts.reduce((a, b) => a + b.length, 0), buf = new Uint8Array(total); let o = 0;
      for (const p of parts) { buf.set(p, o); o += p.length; } buf.set(header, 0); out.set(name, buf);
    } };
    return w;
  }, { chunkBytes: 1 << 20 });
  return { s, files, out };
}

test('session model', async () => {
  const s = await loadSession('DEMO', demoFiles());
  assert.equal(s.channels, 32); assert.equal(s.sampleRate, 48000); assert.equal(s.fileCount, 3);
  assert.equal(s.frames, 48000 * 24); assert.equal(s.markers.length, 2); assert.equal(s.name, 'Demo session');
  assert.deepEqual(s.warnings, []);
});

for (const bits of [24, 32]) test(`stems are sample-exact (${bits}-bit)`, async () => {
  const chans = [0, 7, 24, 31];
  const { s, files, out } = await run(bits, chans);
  const dw = bits / 8;
  for (const [j, c] of chans.entries()) {
    const name = String(c + 1).padStart(2, '0') + '.wav', b = out.get(name);
    const h = await parseWavHeader({ size: b.length, read: async (o, l) => b.slice(o, o + l) });
    assert.equal(h.channels, 1); assert.equal(h.bits, bits); assert.equal(h.dataSize, s.frames * dw);
    let frame = 0;
    for (const p of s.files) {
      const src = await files.get(p.name).read(p.dataOffset, p.dataSize);
      for (let i = 0; i < p.frames; i += 101) for (let k = 0; k < dw; k++)
        assert.equal(b[h.dataOffset + (frame + i) * dw + k], src[i * 128 + c * 4 + (4 - dw) + k]);
      // the frames either side of each split
      for (const i of [0, p.frames - 1]) for (let k = 0; k < dw; k++)
        assert.equal(b[h.dataOffset + (frame + i) * dw + k], src[i * 128 + c * 4 + (4 - dw) + k]);
      frame += p.frames;
    }
  }
});

test('levels: silent channels are null', async () => {
  const files = demoFiles(); const s = await loadSession('DEMO', files);
  const lv = await previewLevels(s, files);
  assert.equal(lv[16], null); assert.ok(lv[0] > -20);
});

test('RF64 header above 4 GB', () => {
  const h = wavHeader(5e9, 48000, 24), t = String.fromCharCode(...h.subarray(0, 4)), d = String.fromCharCode(...h.subarray(12, 16));
  assert.equal(t, 'RF64'); assert.equal(d, 'ds64');
});
