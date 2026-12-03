// The stories' backend: the browser's own engine (session parsing, levels, waveforms, the
// player, the Web Audio console) over a made-up WING card, so every story is the real UI on
// reproducible data. Open Location "finds" the card; Export runs a timed stand-in that never
// writes anything. main.ts swaps this in for every `./backend` the app imports.
import { loadSession, previewLevels, outputBytes, sessionLabel, OUT_FOLDER } from '../engine/core.js';
import { demoFiles, demoNames } from '../engine/demo.js';
import { blockReader } from '../engine/player';
import type { Backend, Item, Location, Session } from '../backend';

export type { Backend, Dest, ExportCallbacks, Item, Location, Progress, Session } from '../backend';

/** FAT date-time, as the WING stamps a session. */
const fat = (y: number, mo: number, d: number, h: number, mi: number) => (((y - 1980) << 25) | (mo << 21) | (d << 16) | (h << 11) | (mi << 5)) >>> 0;

/** The card: three nights of a band's run, newest first in the sidebar. */
export const CARD = {
  name: 'XLIVE',
  sessions: [
    { id: '5D8BA000', name: 'Friday at the Roxy', seconds: 2 * 3600 + 11 * 60 + 40, start: fat(2026, 11, 27, 21, 5), seed: 3 },
    { id: '5D7AB240', name: 'Thursday at the Roxy', seconds: 1 * 3600 + 52 * 60 + 8, start: fat(2026, 11, 26, 21, 12), seed: 7 },
    { id: '5D7A9C00', name: 'Soundcheck', seconds: 18 * 60 + 30, start: fat(2026, 11, 26, 17, 30), seed: 11 },
  ],
};
/** How the band labelled the WING's inputs; the console shows these on the scribble strips. */
export const NAMES = [...demoNames, ...Array(8).fill(''), 'Aud L', 'Aud R'];

export interface World {
  /** How much faster than the card's real speed the stand-in export runs (the video says so). */
  exportSpeedup: number;
  /** The card's read speed, bytes a second (about what a WING card reads at). */
  readRate: number;
  /** In the desktop app: how long after it opens the card in the reader is found (ms). */
  cardAfter: number;
}
const DEFAULTS: World = { exportSpeedup: 60, readRate: 90e6, cardAfter: 1400 };
const world: World = { ...DEFAULTS };

let items: Item[] = [];
let notify: (items: Item[], select?: Item) => void = () => {};
let job: { cancel(): void } | null = null;
let demoOnce: Promise<Item> | null = null;

/** A clean card reader before each story: nothing open, settings back to defaults. */
export function reset(w: Partial<World> = {}) {
  job?.cancel(); job = null;
  items = []; notify = () => {};
  Object.assign(world, DEFAULTS, w);
  for (const k of Object.keys(localStorage)) if (k.startsWith('xlive.')) localStorage.removeItem(k);
}

async function cardItems(): Promise<Item[]> {
  const location: Location = { key: CARD.name, name: CARD.name, kind: 'card', closable: !isApp };
  return Promise.all(CARD.sessions.map(async (c) => {
    const files = demoFiles(c);
    const session = await loadSession(c.id, files, { volume: CARD.name }) as Session;
    return { key: `${CARD.name}/X_LIVE/${c.id}`, session, location, files, names: NAMES.slice() };
  }));
}

const byDate = (a: Item, b: Item) => (b.session.started || '').localeCompare(a.session.started || '');

/** The stories run as the desktop app when its shell is faked (tauri.ts); else as the web page. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isApp = !!(window as any).__TAURI__;
/** Free space where the app would write: the Mac's disk, and the card. */
const FREE = { desktop: 412e9, card: 61e9 };

export const backend: Backend = {
  kind: isApp ? 'app' : 'browser',
  canOpen: true,
  canExport: () => true,
  free: (_it, dest) => (isApp ? (dest === 'desktop' ? FREE.desktop : dest === 'card' ? FREE.card : null) : null),
  watch(fn) {
    notify = fn;
    // The app finds a mounted card by itself as it starts (the page needs Open Location).
    if (isApp) setTimeout(() => { if (notify === fn) void backend.open(); }, world.cardAfter);
  },
  async open() {
    const found = await cardItems();
    items = [...items.filter((i) => i.location.key !== CARD.name), ...found].sort(byDate);
    notify([...items], items.find((i) => i.location.key === CARD.name));
  },
  async demo() {
    const it = await (demoOnce ??= (async () => {
      const files = demoFiles();
      const session = await loadSession('DEMO', files, { volume: 'Demo' }) as Session;
      return { key: 'demo', demo: true, session, files, names: demoNames.slice(), location: { key: 'demo', name: 'Demo', kind: 'demo', closable: true } } as Item;
    })());
    if (!items.includes(it)) items.push(it);
    notify([...items], it);
    return it;
  },
  close(loc) { items = items.filter((i) => i.location.key !== loc.key); notify([...items]); },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  levels: (it) => previewLevels(it.session, it.files as any),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reader: (it) => blockReader(it.session as any, it.files as any),
  async export(it, channels, bits, _dest, cb) {
    // What the real export would write and how long the card would take to read it, played
    // `exportSpeedup` times faster. Nothing is written.
    const total = outputBytes(it.session, channels.length, bits), read = it.session.inputBytes;
    const seconds = read / world.readRate, t0 = performance.now();
    let stop = false;
    job = { cancel() { stop = true; } };
    const where = `Desktop/${OUT_FOLDER}/${sessionLabel(it.session)}`;
    const tick = () => {
      if (stop) return;
      const elapsed = ((performance.now() - t0) / 1000) * world.exportSpeedup, f = Math.min(1, elapsed / seconds);
      if (f >= 1) { job = null; cb.done(where, seconds, isApp ? () => {} : undefined); return; }
      cb.progress({ done: total * f, total, rate: (total / seconds), elapsed, fileIndex: Math.floor(f * it.session.fileCount), fileCount: it.session.fileCount });
      setTimeout(tick, 100);
    };
    setTimeout(tick, 250);
  },
  cancel() { job?.cancel(); job = null; },
};

