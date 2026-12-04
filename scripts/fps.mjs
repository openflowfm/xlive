// Frames per second of the app's main views, in a real browser window (so with the GPU).
//
//   npm run build && npx vite preview --port 4173 &
//   node scripts/fps.mjs http://127.0.0.1:4173 [chrome|webkit|chromium]
//
// Needs Playwright (`npm i --no-save playwright`); `chrome` uses the installed Google Chrome,
// `webkit` is Safari's engine, the one the desktop app runs in on a Mac.
import { chromium, webkit } from 'playwright';

const url = (process.argv[2] ?? 'http://127.0.0.1:4173').replace(/\/$/, '') + '/?demo';
const engine = process.argv[3] ?? 'chrome';
const browser = engine === 'webkit' ? await webkit.launch({ headless: !!process.env.HEADLESS })
  : await chromium.launch({ headless: !!process.env.HEADLESS, channel: engine === 'chrome' ? 'chrome' : undefined, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

/** rAF rate over 3 seconds, and the slowest frame. */
const fps = () => page.evaluate(() => new Promise((done) => {
  const ts = [];
  const f = (t) => { ts.push(t); if (t - ts[0] < 3000) requestAnimationFrame(f); else {
    const gaps = ts.slice(1).map((x, i) => x - ts[i]);
    done({ fps: +((ts.length - 1) * 1000 / (t - ts[0])).toFixed(1), worstMs: +Math.max(...gaps).toFixed(1), over20ms: gaps.filter((g) => g > 20).length });
  } };
  requestAnimationFrame(f);
}));
const row = async (name) => console.log(name.padEnd(36), JSON.stringify(await fps()));
const play = () => page.getByRole('button', { name: /^(Play|Pause)$/ }).first().click();

await page.goto(url);
await page.waitForSelector('.xl-wave svg', { timeout: 30000 });
await page.waitForTimeout(2500);
console.log(engine, url);
await row('channels idle');
await play(); await page.waitForTimeout(500);
await row('channels playing');
await play();
await page.getByText('Console', { exact: true }).click();
await page.waitForSelector('.xl-strip'); await page.waitForTimeout(1000);
await row('console idle');
await play(); await page.waitForTimeout(500);
await row('console playing');
await page.addStyleTag({ content: '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}' });
await page.waitForTimeout(300);
await row('console playing, no glass blur');
await browser.close();
