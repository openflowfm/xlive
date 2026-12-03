// A contact sheet of a recording, for checking it without playing it:
// node contact.mjs <rec-dir> <out.png> <seconds…>
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launch } from './cdp.mjs';

const [dir, out, ...times] = process.argv.slice(2);
const { frames } = JSON.parse(readFileSync(join(dir, 'frames.json'), 'utf8'));
const pick = times.map(Number).map((s) => frames.reduce((a, f) => (Math.abs(f.t - s * 1000) < Math.abs(a.t - s * 1000) ? f : a)));
const cols = 3, w = 640, h = 360, rows = Math.ceil(pick.length / cols);
const html = `<body style="margin:0;background:#111;display:grid;grid-template-columns:repeat(${cols},${w}px);gap:4px;font:14px sans-serif;color:#fff">${pick.map((f) =>
  `<div style="position:relative"><img src="file://${resolve(dir, f.name)}" width=${w} height=${h}><b style="position:absolute;left:6px;top:4px;background:#000a;padding:2px 6px">${(f.t / 1000).toFixed(1)} s</b></div>`).join('')}</body>`;
const page = resolve(dir, 'contact.html');
writeFileSync(page, html);
const b = await launch({ width: cols * (w + 4), height: rows * (h + 4) });
await b.goto(`file://${page}`);
const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(data, 'base64'));
b.close();
