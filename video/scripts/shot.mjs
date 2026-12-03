// A still of a story at a moment: node shot.mjs <story-id> <out.png> [seconds after it starts rolling]
import { writeFileSync } from 'node:fs';
import { launch, sleep } from './cdp.mjs';

const [id, out, after = '0'] = process.argv.slice(2);
const base = process.env.STORYBOOK ?? 'http://127.0.0.1:6006';
const b = await launch({ width: +(process.env.W ?? 1920), height: +(process.env.H ?? 1080) });
try {
  await b.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
  const t0 = Date.now();
  while (!(await b.evaluate('!!window.__xliveTour?.rolling || !!document.querySelector(".xl-page")')) && Date.now() - t0 < 30000) await sleep(100);
  await sleep(+after * 1000);
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(data, 'base64'));
  console.log(out, JSON.stringify(await b.evaluate('window.__xliveTour?.marks ?? null')));
  if (b.errors.length) console.log('page errors:\n' + b.errors.join('\n'));
} finally { b.close(); }
