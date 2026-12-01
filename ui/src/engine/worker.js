// Export worker: reads the session (File System Access handles, or the demo) and
// writes one mono WAV per channel into an output directory handle.
import { exportStems, infoText, markersCsv } from './core.js';
import { demoFiles } from './demo.js';
import { filesFromHandles } from './fsa.js';

async function writeText(dir, name, text) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(text); await w.close();
}

self.onmessage = async ({ data: job }) => {
  try {
    const files = job.demo ? demoFiles() : await filesFromHandles(job.entries);
    const s = job.session;
    const r = await exportStems(s, files, job.channels, job.bits, async name => {
      const w = await (await job.outDir.getFileHandle(name, { create: true })).createWritable({ keepExistingData: false });
      return {
        write: b => w.write(b),
        writeAt: (position, b) => w.write({ type: 'write', position, data: b }),
        close: () => w.close(),
      };
    }, { onProgress: p => self.postMessage({ type: 'progress', ...p }) });
    await writeText(job.outDir, 'session info.txt', infoText(s, job.channels, job.bits));
    if (s.markers.length) await writeText(job.outDir, 'markers.csv', markersCsv(s));
    self.postMessage({ type: 'done', ...r });
  } catch (e) {
    self.postMessage({ type: 'error', message: e && e.message || String(e) });
  }
};
