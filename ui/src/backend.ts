// Where sessions come from and where the export runs: the browser (File System Access + a
// worker running engine/core.js) or the desktop app (Tauri commands into the Rust engine).
// The UI only ever talks to a Backend.
import { loadSession, previewLevels, sessionLabel, OUT_FOLDER } from './engine/core.js';
import { demoFiles, demoNames } from './engine/demo.js';
import { blockReader, type ReadBlock } from './engine/player';
import { supported as fsaSupported, filesFromHandles, findSessionDirs, uniqueDir } from './engine/fsa.js';

export interface Session {
  id: string; name: string; started: string | null; channels: number; sampleRate: number; bits: number;
  frames: number; duration: number; fileCount: number; inputBytes: number;
  markers: { frame: number; seconds: number }[]; warnings: string[]; volume?: string;
  path?: string; volumeFree?: number | null; [k: string]: unknown;
}
/** Where a session was found: a card, a folder holding sessions, or one session's own folder. */
export interface Location { key: string; name: string; kind: 'card' | 'folder' | 'session' | 'demo'; closable: boolean }
export interface Item { key: string; session: Session; location: Location; demo?: boolean; names?: string[]; [k: string]: unknown }
export interface Progress { done: number; total: number; rate: number; elapsed: number; fileIndex: number; fileCount: number }
export type Dest = 'desktop' | 'card' | 'custom';
export interface ExportCallbacks { progress(p: Progress): void; done(where: string, elapsed: number, reveal?: () => void): void; failed(message: string): void; cancelled(): void }

export interface Backend {
  kind: 'browser' | 'app';
  canOpen: boolean;
  canExport(item: Item): boolean;
  /** Free bytes where a destination would write, when known. */
  free(item: Item, dest: Dest): number | null;
  watch(onItems: (items: Item[], select?: Item) => void): void;
  open(): Promise<void>;
  demo(): Promise<Item>;
  /** Forget a location opened by hand (cards the app finds itself come back on the next scan). */
  close(location: Location): void;
  levels(item: Item): Promise<(number | null)[]>;
  /** Interleaved frames straight from the source, for the preview player. */
  reader(item: Item): ReadBlock;
  export(item: Item, channels: [number, string][], bits: number, dest: Dest, cb: ExportCallbacks): Promise<void>;
  cancel(): void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const T = (window as any).__TAURI__;

let demoOnce: Promise<Item> | null = null;
/** The demo session, made once (React's strict mode asks twice). */
function demoItem(): Promise<Item> { return (demoOnce ??= makeDemo()); }
async function makeDemo(): Promise<Item> {
  const files = demoFiles();
  const session = await loadSession('DEMO', files, { volume: 'Demo' });
  return { key: 'demo', demo: true, session, files, names: demoNames.slice(), location: { key: 'demo', name: 'Demo', kind: 'demo', closable: true } };
}

const byDate = (a: Item, b: Item) => (b.session.started || '').localeCompare(a.session.started || '');

// ---------------------------------------------------------------- browser
function browserBackend(): Backend {
  let items: Item[] = [];
  let notify: (items: Item[], select?: Item) => void = () => {};
  let job: { w: Worker; base: FileSystemDirectoryHandle; label: string } | null = null;

  return {
    kind: 'browser',
    canOpen: fsaSupported,
    canExport: () => fsaSupported,
    free: () => null,
    watch(fn) { notify = fn; },
    async open() {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dir: FileSystemDirectoryHandle = await (window as any).showDirectoryPicker({ id: 'xlive-card', mode: 'read' });
      const found = await findSessionDirs(dir);
      if (!found.length) throw new Error(`No X-Live sessions in “${dir.name}”. Choose the SD card, its X_LIVE folder, or a session folder (one containing SE_LOG.BIN).`);
      let kind: Location['kind'] = 'folder';
      if (found.length === 1 && (await found[0].dir.isSameEntry(dir))) kind = 'session';
      else { try { await dir.getDirectoryHandle('X_LIVE'); kind = 'card'; } catch { /* a plain folder */ } }
      const location: Location = { key: `${dir.name}#${items.length}`, name: dir.name, kind, closable: true };
      let first: Item | undefined;
      for (const f of found) {
        const key = f.path.join('/');
        const old = items.find((i) => i.key === key);
        if (old) { first ??= old; continue; }
        const files = await filesFromHandles(f.entries);
        const session = await loadSession(f.dir.name, files, { volume: f.path[0] });
        const it: Item = { key, session, location, files, entries: f.entries, dirHandle: f.dir, root: dir };
        items.push(it); first ??= it;
      }
      items.sort(byDate); notify([...items], first);
    },
    async demo() {
      const it = await demoItem();
      if (!items.includes(it)) items.push(it);
      notify([...items], it);
      return it;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    levels: (it) => previewLevels(it.session, it.files as any),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reader: (it) => blockReader(it.session as any, it.files as any),
    async export(it, channels, bits, _dest, cb) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parent: FileSystemDirectoryHandle = await (window as any).showDirectoryPicker({ id: 'xlive-out', mode: 'readwrite', startIn: 'desktop' });
      const dirHandle = it.dirHandle as FileSystemDirectoryHandle | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const inside = async (a: any, b: any) => a && ((await a.isSameEntry(b)) || (await a.resolve(b)));
      if (parent.name === 'X_LIVE' || (await inside(dirHandle, parent)))
        throw new Error('Please choose a folder outside X_LIVE: the card’s recordings are never written to.');
      const root = it.root as FileSystemDirectoryHandle | undefined;
      if (root) { const rel = await root.resolve(parent); if (rel && rel.includes('X_LIVE')) throw new Error('Please choose a folder outside X_LIVE.'); }
      const base = parent.name === OUT_FOLDER ? parent : await parent.getDirectoryHandle(OUT_FOLDER, { create: true });
      const [label, outDir] = await uniqueDir(base, sessionLabel(it.session));
      const where = `${parent.name === OUT_FOLDER ? '' : parent.name + '/'}${OUT_FOLDER}/${label}`;
      const w = new Worker(new URL('./engine/worker.js', import.meta.url), { type: 'module' });
      job = { w, base, label };
      const cleanup = async () => { try { await base.removeEntry(label, { recursive: true }); } catch { /* already gone */ } };
      w.onmessage = ({ data: m }) => {
        if (m.type === 'progress') cb.progress(m);
        else if (m.type === 'done') { w.terminate(); job = null; cb.done(where, m.elapsed); }
        else if (m.type === 'error') { w.terminate(); job = null; cleanup(); cb.failed(m.message); }
      };
      w.postMessage({ demo: !!it.demo, entries: it.entries, session: it.session, channels, bits, outDir });
    },
    close(loc) { items = items.filter((i) => i.location.key !== loc.key); notify([...items]); },
    cancel() {
      if (!job) return;
      const { w, base, label } = job; job = null; w.terminate();
      base.removeEntry(label, { recursive: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------- desktop app
function appBackend(): Backend {
  let items: Item[] = [];
  const roots: string[] = [];
  let desktopFree: number | null = null;
  let notify: (items: Item[], select?: Item) => void = () => {};
  let busy = false;

  // A session's location: the hand-opened root it came from, else the card it sits on.
  function locationOf(s: Session): Location {
    const path = String(s.path ?? '');
    const root = roots.filter((r) => path === r || path.startsWith(r.replace(/[\\/]$/, '') + (path.includes('\\') ? '\\' : '/'))).sort((a, b) => b.length - a.length)[0];
    if (root) {
      const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
      return { key: root, name, kind: root === path ? 'session' : 'folder', closable: true };
    }
    const vr = String(s.volumeRoot ?? '');
    return { key: vr, name: String(s.volume || vr), kind: 'card', closable: false };
  }

  async function scan(selectFrom?: string) {
    const r = await T.core.invoke('scan', { extra: roots });
    desktopFree = r.desktopFree ?? null;
    const next: Item[] = items.filter((i) => i.demo);
    for (const s of r.sessions as Session[]) {
      const old = items.find((i) => i.key === s.path);
      const location = locationOf(s);
      next.push(old ? Object.assign(old, { session: s, location }) : { key: s.path!, session: s, location });
    }
    items = next.sort(byDate);
    const pick = selectFrom ? items.find((i) => i.key.startsWith(selectFrom)) : undefined;
    notify([...items], pick);
    if (selectFrom && !pick) throw new Error('No X-Live sessions in that folder. Choose the SD card, its X_LIVE folder, or a session folder (one containing SE_LOG.BIN).');
  }

  return {
    kind: 'app',
    canOpen: true,
    canExport: (it) => !it.demo,
    free: (it, dest) => (dest === 'desktop' ? desktopFree : dest === 'card' ? (it.session.volumeFree ?? null) : null),
    watch(fn) {
      notify = fn;
      scan().catch(console.error);
      window.addEventListener('focus', () => { if (!busy) scan().catch(console.error); });
    },
    async open() {
      const dir = await T.dialog.open({ directory: true, title: 'Open an SD card or X-Live folder' });
      if (!dir) return;
      if (!roots.includes(dir)) roots.push(dir);
      await scan(dir);
    },
    async demo() {
      const it = await demoItem();
      if (!items.includes(it)) items.push(it);
      notify([...items], it);
      return it;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    levels: (it) => (it.demo ? previewLevels(it.session, it.files as any) : T.core.invoke('levels', { path: it.session.path })),
    reader: (it) => it.demo
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? blockReader(it.session as any, it.files as any)
      : async (start, frames) => new Uint8Array(await T.core.invoke('read_block', { path: it.session.path, start, frames })),
    async export(it, channels, bits, dest, cb) {
      let custom: string | null = null;
      if (dest === 'custom') {
        custom = await T.dialog.open({ directory: true, title: 'Save stems in…' });
        if (!custom) throw new DOMException('cancelled', 'AbortError');
      }
      const un: (() => void)[] = [];
      const finish = () => { un.forEach((u) => u()); busy = false; };
      un.push(
        await T.event.listen('export-progress', ({ payload }: { payload: Progress }) => cb.progress(payload)),
        await T.event.listen('export-done', ({ payload }: { payload: { outDir: string; elapsed: number } }) => {
          finish(); cb.done(payload.outDir, payload.elapsed, () => T.opener.revealItemInDir(payload.outDir));
        }),
        await T.event.listen('export-error', ({ payload }: { payload: string }) => { finish(); cb.failed(payload); }),
        await T.event.listen('export-cancelled', () => { finish(); cb.cancelled(); }),
      );
      busy = true;
      try { await T.core.invoke('export', { path: it.session.path, channels, bits, dest, custom }); }
      catch (e) { finish(); throw e instanceof Error ? e : new Error(String(e)); }
    },
    close(loc) {
      const i = roots.indexOf(loc.key);
      if (i >= 0) roots.splice(i, 1);
      items = items.filter((it) => it.location.key !== loc.key || it.location.kind === 'card');
      notify([...items]);
    },
    cancel() { T.core.invoke('cancel_export'); },
  };
}

export const backend: Backend = T ? appBackend() : browserBackend();
export const isApp = !!T;
