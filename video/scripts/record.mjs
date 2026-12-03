// Records a user story from Storybook, muted, as frames: node record.mjs <story-id> <out-dir>
// Chrome's screencast sends a frame whenever the page paints; each is kept with its time, and
// frames.json lists them with the story's chapter marks, for the video to place titles on.
// The page is drawn at VIEW (1440x810 by default) and captured at 1920x1080, so the UI reads
// at a size a phone can show.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, sleep } from './cdp.mjs';

const [id, out] = process.argv.slice(2);
if (!id || !out) { console.error('usage: node record.mjs <story-id> <out-dir>'); process.exit(1); }
const base = process.env.STORYBOOK ?? 'http://127.0.0.1:6006';
const [vw, vh] = (process.env.VIEW ?? '1440x810').split('x').map(Number);
// Pixels per page px in the recording: the page story fills 1920 wide; the app's window is
// recorded sharper (SCALE=1.6), since the video places it smaller and moves in close.
const scale = +(process.env.SCALE ?? 1920 / vw);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const b = await launch({ width: vw, height: vh, scale });
const frames = [];
let t0 = null, first = null, n = 0, writing = Promise.resolve();
b.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
  b.send('Page.screencastFrameAck', { sessionId });
  if (t0 === null) return;
  first ??= metadata.timestamp * 1000;
  const t = metadata.timestamp * 1000 - first + t0, name = `${String(n++).padStart(5, '0')}.jpg`;
  frames.push({ name, t });
  writing = writing.then(() => writeFileSync(join(out, name), Buffer.from(data, 'base64')));
});
try {
  await b.evaluate('window.__xliveCapture = true');
  await b.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
  await b.evaluate('window.__xliveCapture = true');
  while (!(await b.evaluate('!!window.__xliveTour?.rolling'))) await sleep(20);
  await b.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: Math.round(vw * scale), maxHeight: Math.round(vh * scale), everyNthFrame: 1 });
  // The story's clock and the screencast's: both in ms, page time.
  // The first frame comes about when the screencast starts: place it at the story's time then.
  t0 = await b.evaluate('performance.now() - window.__xliveTour.t0');
  const started = Date.now();
  while (!(await b.evaluate('!!window.__xliveTour?.done'))) {
    if (Date.now() - started > 240000) throw new Error(`the story never finished; page errors:\n${b.errors.join('\n')}`);
    await sleep(100);
  }
  await sleep(600);
  await b.send('Page.stopScreencast');
  await writing;
  const tour = await b.evaluate('window.__xliveTour');
  writeFileSync(join(out, 'frames.json'), JSON.stringify({ story: id, page: { width: vw, height: vh }, scale, width: Math.round(vw * scale), height: Math.round(vh * scale), marks: tour.marks, path: tour.path, frames }, null, 1));
  const span = frames.length ? frames.at(-1).t / 1000 : 0;
  console.log(`${frames.length} frames over ${span.toFixed(1)} s (${(frames.length / span).toFixed(1)} fps); marks: ${tour.marks.map((m) => `${m.name}@${(m.at / 1000).toFixed(1)}`).join(' ')}`);
  if (b.errors.length) console.log('page errors:\n' + [...new Set(b.errors)].join('\n'));
} finally { b.close(); }
