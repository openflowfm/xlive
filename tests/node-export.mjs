// Usage: node tests/node-export.mjs <sessionDir> <outDir> <bits> <ch,ch,...>
import fs from 'node:fs'; import path from 'node:path';
import { loadSession, previewLevels, exportStems, sessionLabel, hms } from '../ui/src/engine/core.js';
const [dir, out, bits = '24', chs = '1'] = process.argv.slice(2);
const files = new Map();
for (const name of fs.readdirSync(dir)) {
  const p = path.join(dir, name); const st = fs.statSync(p); if (!st.isFile()) continue;
  files.set(name, { name, size: st.size, read: async (off, len) => { const fd = fs.openSync(p, 'r'); const b = Buffer.allocUnsafe(len); const n = fs.readSync(fd, b, 0, len, off); fs.closeSync(fd); return new Uint8Array(b.buffer, b.byteOffset, n); } });
}
const s = await loadSession(path.basename(dir), files);
console.log(s.id, s.started, hms(s.duration), s.channels, s.sampleRate, s.bits, s.fileCount, s.warnings);
console.log('levels', (await previewLevels(s, files)).join(' '));
const od = path.join(out, sessionLabel(s)); fs.mkdirSync(od, { recursive: true });
const chans = chs.split(',').map(c => [parseInt(c) - 1, '']);
const r = await exportStems(s, files, chans, +bits, async name => {
  const fd = fs.openSync(path.join(od, name), 'wx');
  return { write: async b => { fs.writeSync(fd, b); }, writeAt: async (pos, b) => { fs.writeSync(fd, b, 0, b.length, pos); }, close: async () => fs.closeSync(fd) };
}, { onProgress: p => process.stderr.write(`\r${(100 * p.done / p.total).toFixed(1)}% ${p.file} ${(p.rate / 1e6).toFixed(0)} MB/s  `) });
console.log('\ndone', r.elapsed, 's ->', od);
