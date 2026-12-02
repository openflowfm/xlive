// A contact sheet of the finished video (no playback, no sound): node sheet.mjs <video> <out.png> <seconds…>
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { launch } from './cdp.mjs';

const [video, out, ...times] = process.argv.slice(2);
const cols = 3, w = 640, h = 360, rows = Math.ceil(times.length / cols);
const page = resolve(dirname(video), 'sheet.html');
writeFileSync(page, `<body style="margin:0;background:#111;display:grid;grid-template-columns:repeat(${cols},${w}px);gap:4px">
<video id=v src="file://${resolve(video)}" muted style="display:none"></video>${times.map((t) => `<div style="position:relative"><canvas width=${w} height=${h} data-t="${t}"></canvas><b style="position:absolute;left:6px;top:4px;color:#fff;font:14px sans-serif;background:#000a;padding:2px 6px">${t} s</b></div>`).join('')}
<script>window.ready = (async () => { const v = document.getElementById('v'); v.muted = true; await new Promise(r => v.readyState >= 1 ? r() : v.onloadedmetadata = r);
for (const c of document.querySelectorAll('canvas')) { v.currentTime = +c.dataset.t; await new Promise(r => v.onseeked = r); c.getContext('2d').drawImage(v, 0, 0, ${w}, ${h}); } return true; })();</script></body>`);
const b = await launch({ width: cols * (w + 4), height: rows * (h + 4) });
await b.goto(`file://${page}`);
await b.evaluate('window.ready');
const { data } = await b.send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(data, 'base64'));
b.close();
