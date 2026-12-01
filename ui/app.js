import { loadSession, previewLevels, outputBytes, sessionLabel, hms, OUT_FOLDER } from './core.js';
import { demoFiles, demoNames } from './demo.js';
import { supported, filesFromHandles, findSessionDirs, uniqueDir } from './fsa.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const gb = b => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(0) + ' MB';

const T = window.__TAURI__;
const state = { items: [], cur: null, bits: 24, dest: 'desktop', worker: null, busy: false, roots: [], desktopFree: null };
// item: { key, session, files, entries?, demo?, dirHandle?, levels?, sel:Set, names:[] }

if (window.__TAURI__) document.documentElement.classList.add('is-app');

// ---------- support ----------
const note = $('#supportNote');
if (T) {
  note.textContent = 'Cards with an X_LIVE folder show up on their own. Nothing on the card is ever changed.';
} else if (!supported) {
  note.className = 'fine warn';
  note.innerHTML = 'This browser can’t open folders. Use Chrome, Edge, Arc or Opera on a computer, or download the app. The demo still works for a look around.';
  for (const b of [$('#openCard'), $('#openCard2')]) b.disabled = true;
} else {
  note.textContent = 'Nothing is uploaded: your recordings never leave this computer.';
}

// ---------- sources (desktop app) ----------
async function tauriScan(selectFrom) {
  let r;
  try { r = await T.core.invoke('scan', { extra: state.roots }); } catch (e) { alert(e); return; }
  state.desktopFree = r.desktopFree;
  const keep = state.items.filter(i => i.demo);
  for (const s of r.sessions) {
    const old = state.items.find(i => i.key === s.path);
    keep.push(old ? Object.assign(old, { session: s }) : { key: s.path, tauri: true, session: s, sel: new Set(), names: [] });
  }
  state.items = keep.sort((a, b) => (b.session.started || '').localeCompare(a.session.started || ''));
  if (state.cur && !state.items.includes(state.cur) && !state.busy) { state.cur = null; $('#session').hidden = true; $('#empty').hidden = false; }
  renderList();
  const pick = selectFrom ? state.items.find(i => i.key.startsWith(selectFrom)) : (!state.cur && state.items[0]);
  if (pick) select(pick);
  else if (selectFrom) alert('No X-Live sessions in that folder. Choose the SD card, its X_LIVE folder, or a session folder (one containing SE_LOG.BIN).');
}

async function tauriAddFolder() {
  const dir = await T.dialog.open({ directory: true, title: 'Open an SD card or X-Live folder' });
  if (!dir) return;
  if (!state.roots.includes(dir)) state.roots.push(dir);
  tauriScan(dir);
}

// ---------- sources (browser) ----------
async function openCard() {
  if (T) return tauriAddFolder();
  let dir;
  try { dir = await window.showDirectoryPicker({ id: 'xlive-card', mode: 'read' }); }
  catch (e) { if (e.name !== 'AbortError') alert(e.message); return; }
  const found = await findSessionDirs(dir);
  if (!found.length) { alert(`No X-Live sessions in “${dir.name}”. Choose the SD card, its X_LIVE folder, or a session folder (one containing SE_LOG.BIN).`); return; }
  let first = null;
  for (const f of found) {
    const key = f.path.join('/');
    const existing = state.items.find(i => i.key === key);
    if (existing) { first ||= existing; continue; }
    try {
      const files = await filesFromHandles(f.entries);
      const session = await loadSession(f.dir.name, files, { volume: f.path[0] });
      const it = { key, session, files, entries: f.entries, dirHandle: f.dir, root: dir, sel: new Set(), names: [] };
      state.items.push(it); first ||= it;
    } catch (e) { console.error(e); alert(`${f.path.join('/')}: ${e.message}`); }
  }
  state.items.sort((a, b) => (b.session.started || '').localeCompare(a.session.started || ''));
  renderList();
  if (first) select(first);
}

async function openDemo() {
  let it = state.items.find(i => i.demo);
  if (!it) {
    const files = demoFiles();
    const session = await loadSession('DEMO', files, { volume: 'Demo' });
    it = { key: 'demo', demo: true, session, files, sel: new Set(), names: demoNames.slice() };
    state.items.push(it);
  }
  renderList(); select(it);
}

// ---------- list ----------
function renderList() {
  const L = $('#list');
  if (!state.items.length) { L.innerHTML = '<div class="none">No card open yet.</div>'; return; }
  L.innerHTML = state.items.map((it, i) => {
    const s = it.session;
    return `<button class="item${it === state.cur ? ' on' : ''}" data-i="${i}" type="button"><b>${esc(s.name || s.started || s.id)}</b><small>${hms(s.duration)} · ${s.channels} ch · ${esc(it.demo ? 'demo' : s.volume)}</small></button>`;
  }).join('');
  L.querySelectorAll('.item').forEach(b => b.onclick = () => select(state.items[+b.dataset.i]));
}

// ---------- session ----------
async function select(it) {
  if (state.busy && it !== state.cur) return;
  state.cur = it; renderList();
  const s = it.session;
  if (!it.sel.size && !it.touched) for (let c = 0; c < s.channels; c++) it.sel.add(c);
  $('#empty').hidden = true; $('#session').hidden = false;
  $('#sTitle').textContent = s.name || `Session ${s.id}`;
  $('#sFacts').innerHTML = [
    s.started && `Recorded <b>${esc(s.started.slice(0, 16))}</b>`,
    `<b>${hms(s.duration)}</b>`, `<b>${s.channels}</b> channels`, `<b>${s.sampleRate / 1000} kHz</b>`,
    `${s.fileCount} file${s.fileCount === 1 ? '' : 's'} · ${gb(s.inputBytes)}`,
    s.markers.length ? `<b>${s.markers.length}</b> markers` : '',
  ].filter(Boolean).map(x => `<span>${x}</span>`).join('');
  $('#sWarn').innerHTML = s.warnings.map(w => `<div>${esc(w)}</div>`).join('');
  renderGrid(); summary();
  if (!it.levels) {
    try { it.levels = it.tauri ? await T.core.invoke('levels', { path: s.path }) : await previewLevels(s, it.files); } catch (e) { console.warn(e); it.levels = []; }
    if (state.cur === it) {
      renderMeters();
      // First look: preselect channels that have signal.
      if (!it.touched && it.levels.length) { it.sel = new Set(it.levels.map((v, i) => v !== null && v > -90 ? i : -1).filter(i => i >= 0)); syncSel(); }
    }
  }
}

function renderGrid() {
  const it = state.cur, s = it.session, G = $('#grid');
  G.innerHTML = Array.from({ length: s.channels }, (_, c) =>
    `<div class="ch${it.sel.has(c) ? ' on' : ''}" data-c="${c}"><span class="n">${c + 1}</span><input value="${esc(it.names[c] || '')}" placeholder="Ch ${c + 1}" aria-label="Name for channel ${c + 1}" spellcheck="false"><div class="meter"><div class="m"><i></i></div><span>…</span></div></div>`).join('');
  G.querySelectorAll('.ch').forEach(el => {
    const c = +el.dataset.c, inp = el.querySelector('input');
    el.onclick = e => { if (e.target === inp) return; it.touched = true; it.sel.has(c) ? it.sel.delete(c) : it.sel.add(c); syncSel(); };
    inp.oninput = () => { it.names[c] = inp.value; };
    inp.onfocus = () => { if (!it.sel.has(c)) { it.touched = true; it.sel.add(c); syncSel(); } };
  });
  renderMeters();
}

function renderMeters() {
  const it = state.cur; if (!it || !it.levels) return;
  document.querySelectorAll('.ch').forEach(el => {
    const v = it.levels[+el.dataset.c]; if (v === undefined) return;
    const i = el.querySelector('.m i'), t = el.querySelector('.meter span');
    i.style.width = v === null ? '0' : Math.max(2, Math.min(100, (v + 80) / 80 * 100)) + '%';
    i.classList.toggle('hot', v !== null && v > -0.5);
    t.textContent = v === null ? 'silent' : v < -120 ? '< -120' : `${v.toFixed(0)} dB`;
  });
}

function syncSel() {
  document.querySelectorAll('.ch').forEach(el => el.classList.toggle('on', state.cur.sel.has(+el.dataset.c)));
  summary();
}

function summary() {
  if (state.busy) return;
  const it = state.cur, n = it.sel.size;
  const need = outputBytes(it.session, n, state.bits);
  const free = T ? (state.dest === 'desktop' ? state.desktopFree : state.dest === 'card' ? it.session.volumeFree : null) : null;
  $('#summary').innerHTML = n ? `<b>${n}</b> stem${n === 1 ? '' : 's'} · about <b>${gb(need)}</b>` +
    (free != null ? ` · ${gb(free)} free${need > free ? ' · <span style="color:var(--hot)">not enough space</span>' : ''}` : '') : 'Select channels to export';
  $('#export').disabled = !n || (T ? !!it.demo : !supported);
  $('#export').textContent = T && state.dest !== 'custom' ? 'Export stems' : 'Export stems…';
}

$('#selAll').onclick = () => { const it = state.cur; it.touched = true; for (let c = 0; c < it.session.channels; c++) it.sel.add(c); syncSel(); };
$('#selNone').onclick = () => { state.cur.touched = true; state.cur.sel.clear(); syncSel(); };
$('#selSignal').onclick = () => { const it = state.cur; if (!it.levels) return; it.touched = true; it.sel = new Set(it.levels.map((v, i) => v !== null && v > -90 ? i : -1).filter(i => i >= 0)); syncSel(); };
document.querySelectorAll('[data-bits]').forEach(b => b.onclick = () => {
  state.bits = +b.dataset.bits; document.querySelectorAll('[data-bits]').forEach(x => x.classList.toggle('on', x === b)); summary();
});

document.querySelectorAll('[data-dest]').forEach(b => b.onclick = () => {
  state.dest = b.dataset.dest; document.querySelectorAll('[data-dest]').forEach(x => x.classList.toggle('on', x === b)); summary();
});

// ---------- export (desktop app: the Rust engine does the work) ----------
let unlisten = [];
async function tauriExport() {
  const it = state.cur, s = it.session;
  let custom = null;
  if (state.dest === 'custom') {
    custom = await T.dialog.open({ directory: true, title: 'Save stems in…' });
    if (!custom) return;
  }
  const channels = [...it.sel].sort((a, b) => a - b).map(c => [c, (it.names[c] || '').trim()]);
  const finish = () => { unlisten.forEach(u => u()); unlisten = []; setBusy(false); };
  unlisten = await Promise.all([
    T.event.listen('export-progress', ({ payload: m }) => progress(m)),
    T.event.listen('export-done', ({ payload: m }) => {
      finish();
      $('#summary').innerHTML = `<span class="ok">✓</span> ${channels.length} stems saved to <a href="#" id="reveal">${esc(m.outDir)}</a> in ${hms(m.elapsed)}`;
      $('#reveal').onclick = e => { e.preventDefault(); T.opener.revealItemInDir(m.outDir); };
    }),
    T.event.listen('export-error', ({ payload }) => { finish(); $('#summary').innerHTML = `<span style="color:var(--hot)">Export failed:</span> ${esc(payload)}`; }),
    T.event.listen('export-cancelled', () => { finish(); $('#summary').textContent = 'Cancelled. Partial files were removed.'; }),
  ]);
  setBusy(true);
  try { await T.core.invoke('export', { path: s.path, channels, bits: state.bits, dest: state.dest, custom }); }
  catch (e) { finish(); $('#summary').innerHTML = `<span style="color:var(--hot)">Export failed:</span> ${esc(e)}`; }
}

function progress(m) {
  const pct = m.done / m.total * 100, eta = m.rate ? (m.total - m.done) / m.rate : 0;
  $('#pFill').style.width = pct + '%';
  $('#pText').textContent = `${pct.toFixed(1)}% · ${(m.rate / 1e6).toFixed(0)} MB/s · ${hms(eta)} left`;
}

// ---------- export (browser) ----------
async function doExport() {
  if (T) return tauriExport();
  const it = state.cur, s = it.session;
  let parent;
  try { parent = await window.showDirectoryPicker({ id: 'xlive-out', mode: 'readwrite', startIn: 'desktop' }); }
  catch (e) { if (e.name !== 'AbortError') alert(e.message); return; }
  if (parent.name === 'X_LIVE' || (it.dirHandle && (await it.dirHandle.isSameEntry(parent) || await it.dirHandle.resolve(parent)))) {
    alert('Please choose a folder outside X_LIVE: the card’s recordings are never written to.'); return;
  }
  if (it.root) { const rel = await it.root.resolve(parent); if (rel && rel.includes('X_LIVE')) { alert('Please choose a folder outside X_LIVE.'); return; } }
  const base = parent.name === OUT_FOLDER ? parent : await parent.getDirectoryHandle(OUT_FOLDER, { create: true });
  const [label, outDir] = await uniqueDir(base, sessionLabel(s));
  const where = `${parent.name === OUT_FOLDER ? '' : parent.name + '/'}${OUT_FOLDER}/${label}`;
  const channels = [...it.sel].sort((a, b) => a - b).map(c => [c, (it.names[c] || '').trim()]);

  setBusy(true);
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  state.worker = { w, base, label };
  w.onmessage = ({ data: m }) => {
    if (m.type === 'progress') progress(m);
    else if (m.type === 'done') {
      w.terminate(); state.worker = null; setBusy(false);
      $('#summary').innerHTML = `<span class="ok">✓</span> ${channels.length} stems saved to <b>${esc(where)}</b> in ${hms(m.elapsed)}`;
    } else if (m.type === 'error') {
      w.terminate(); state.worker = null; setBusy(false);
      cleanup(base, label);
      $('#summary').innerHTML = `<span style="color:var(--hot)">Export failed:</span> ${esc(m.message)}`;
    }
  };
  w.postMessage({ demo: !!it.demo, entries: it.entries, session: s, channels, bits: state.bits, outDir });
}

async function cleanup(base, label) { try { await base.removeEntry(label, { recursive: true }); } catch (e) { console.warn(e); } }

$('#cancel').onclick = async () => {
  if (T) { T.core.invoke('cancel_export'); return; }
  const j = state.worker; if (!j) return;
  j.w.terminate(); state.worker = null; setBusy(false);
  await cleanup(j.base, j.label);
  $('#summary').textContent = 'Cancelled. Partial files were removed.';
};

function setBusy(b) {
  state.busy = b;
  $('#progress').hidden = !b; $('#summary').hidden = b; $('#cancel').hidden = !b; $('#export').hidden = b;
  $('#pFill').style.width = '0'; $('#pText').textContent = 'Starting…';
  document.querySelectorAll('.seg button, .ch, .item, #openCard, #openDemo').forEach(x => x.style.pointerEvents = b ? 'none' : '');
  if (!b) summary();
}

window.addEventListener('beforeunload', e => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

// ---------- wiring ----------
for (const b of [$('#openCard'), $('#openCard2')]) b.onclick = openCard;
for (const b of [$('#openDemo'), $('#openDemo2')]) b.onclick = openDemo;
$('#export').onclick = doExport;
$('#howBtn').onclick = () => $('#how').showModal();
renderList();
if (T) { tauriScan(); window.addEventListener('focus', () => { if (!state.busy) tauriScan(); }); }

if (!T && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
if (new URLSearchParams(location.search).has('demo')) openDemo();

// Download buttons: point at the newest release's installers, or say "soon" until there is one.
(async () => {
  if (T) return;
  const mac = $('#dlMac'), win = $('#dlWin');
  try {
    const r = await fetch('https://api.github.com/repos/openflowfm/xlive/releases/latest');
    if (!r.ok) throw new Error(r.status);
    const assets = (await r.json()).assets || [];
    const find = re => assets.find(a => re.test(a.name));
    const dmg = find(/\.dmg$/i), exe = find(/setup\.exe$/i) || find(/\.msi$/i);
    if (dmg) mac.href = dmg.browser_download_url;
    if (exe) win.href = exe.browser_download_url;
  } catch {
    for (const a of [mac, win]) { a.title = 'Desktop builds are coming soon'; a.insertAdjacentHTML('beforeend', '<small class="soon">soon</small>'); }
  }
})();
