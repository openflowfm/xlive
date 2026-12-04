import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Button, Checkbox, Group, Icon, Modal, Popover, Segmented, Sheet, Stack, StatusDot, Surface, Text, resolveSkin, useSkin, useSystemMode } from '@satoramoto/zen';
import { backend, isApp, type Dest, type Item, type Location, type Progress } from './backend';
import { hms, outputBytes } from './engine/core.js';
import { ThemeChooser } from './Themes';
import { TrackChooser, UpdateButton, savedTrack, type Track } from './Update';
import { OutputChooser } from './AudioOutput';
import { Outputs } from './Outputs';
import { ConsoleView } from './Console';
import { SessionBar } from './Overview';
import { DeskProvider, useDesk } from './live';
import { Console as WebConsole, loadMix, saveMix, withLinks, type MixEngine as Engine } from './audio/console';
import { NativeConsole, nativeAvailable } from './audio/native';
import { overview, stereoHints, type PairStats } from './engine/overview';
import { envelope, findSongs, timeline, type Timeline } from './engine/songs';

const REPO = 'https://github.com/openflowfm/xlive';
const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(0)} MB`);
const withSignal = (lv: (number | null)[]) => new Set(lv.map((v, i) => (v !== null && v > -90 ? i : -1)).filter((i) => i >= 0));
const DESTS: Dest[] = ['desktop', 'card', 'custom'];

type Status =
  | { kind: 'idle' }
  | { kind: 'running'; p?: Progress }
  | { kind: 'done'; where: string; elapsed: number; n: number; reveal?: () => void }
  | { kind: 'error'; message: string }
  | { kind: 'note'; message: string };

interface ItemState { sel: Set<number>; names: string[]; levels?: (number | null)[]; wave?: Float32Array[]; stats?: PairStats; links?: Link[]; touched?: boolean;
  /** Every channel's loudness across the session, finer than `wave`: the overview and the songs come from it. */
  tl?: Timeline }
/** A stereo link: two channels shown and selected as one tile, the first as L. */
type Link = [number, number];

export function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [cur, setCur] = useState<Item | null>(null);
  const [state, setState] = useState<Record<string, ItemState>>({});
  const [bits, setBits] = useState(24);
  const [dest, setDest] = useState<Dest>('desktop');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [sheet, setSheet] = useState<'settings' | 'how' | 'outputs' | null>(null);
  const [track, setTrack] = useState<Track>(savedTrack);
  const busy = status.kind === 'running';
  const [view, setView] = useState(0); // 0: Channels (export), 1: Console (mix)
  const [toolSlot, setToolSlot] = useState<HTMLElement | null>(null); // the console's controls go here, in the app bar
  // The sessions sidebar folds away (kept for next time), to give the console the width.
  const [sideOpen, setSideOpen] = useState(() => { try { return localStorage.getItem('xlive.side') !== 'closed'; } catch { return true; } });
  const toggleSide = () => setSideOpen((o) => { try { localStorage.setItem('xlive.side', o ? 'closed' : 'open'); } catch { /* not kept */ } return !o; });
  // The sidebar's width, dragged at its edge (kept for next time).
  const [sideW, setSideW] = useState(() => { try { const v = Number(localStorage.getItem('xlive.side.w')); return v >= 180 && v <= 420 ? v : 240; } catch { return 240; } });
  const dragSide = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, w0 = sideW;
    let w = w0;
    document.documentElement.dataset.resizing = 'col';
    const move = (ev: PointerEvent) => { w = Math.min(420, Math.max(180, Math.round(w0 + ev.clientX - x0))); setSideW(w); };
    const up = () => {
      delete document.documentElement.dataset.resizing;
      try { localStorage.setItem('xlive.side.w', String(w)); } catch { /* not kept */ }
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const [show, setShow] = useState(0); // Channels filter: 0 all, 1 with signal, 2 silent
  const [engine, setEngine] = useState<Engine | null>(null);
  // The console's strip order, per recording, as dragged (kept like the links, never on the card).
  const [order, setOrder] = useState<number[]>([]);
  useEffect(() => { setOrder(cur ? loadOrder(cur.session.id) : []); }, [cur?.session.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // In a browser the page stands in for the desktop the app's frosted window floats over:
  // the worn pack's own stand-in desktop, so glass packs have something to frost.
  const skin = useSkin(), system = useSystemMode();
  const mode = skin?.mode === 'system' ? system : skin?.mode;
  const desk = !isApp && skin && mode ? resolveSkin(skin.skin).pack.desktop?.[mode] : undefined;

  const patch = useCallback((key: string, f: (s: ItemState) => ItemState) =>
    setState((all) => ({ ...all, [key]: f(all[key] ?? { sel: new Set(), names: [] }) })), []);

  // Which session's waveforms are being read, so a switch stops the old read.
  const reading = useRef<string | null>(null);
  const waved = useRef(new Set<string>());
  const select = useCallback(async (it: Item) => {
    setCur(it);
    reading.current = it.key;
    setStatus((s) => (s.kind === 'running' ? s : { kind: 'idle' }));
    setState((all) => {
      if (all[it.key]) return all;
      // Channels unchecked last time stay unchecked (and off the console) until checked again.
      const off = loadHidden(it.session.id);
      const every = Array.from({ length: it.session.channels }, (_, i) => i);
      return { ...all, [it.key]: { sel: new Set(off ? every.filter((c) => !off.includes(c)) : every), names: it.names ?? [], links: loadLinks(it.session.id), touched: !!off } };
    });
    try {
      const levels = await backend.levels(it);
      patch(it.key, (s) => ({ ...s, levels, sel: s.touched ? s.sel : withSignal(levels) }));
    } catch (e) { console.warn(e); }
    if (waved.current.has(it.key)) return;
    waved.current.add(it.key);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    overview(it.session as any, backend.reader(it), {
      stale: () => reading.current !== it.key,
      onPart: (o) => patch(it.key, (s) => ({ ...s, wave: o.wave, stats: o })),
    }).then((o) => {
      if (reading.current !== it.key) { waved.current.delete(it.key); return; }
      patch(it.key, (s) => ({ ...s, wave: o.wave, stats: o }));
      // Then the finer pass for the session overview and its songs, in the background.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return timeline(it.session as any, backend.reader(it), {
        stale: () => reading.current !== it.key,
        onPart: (t) => patch(it.key, (s) => ({ ...s, tl: t })),
      }).then((t) => { if (reading.current === it.key) patch(it.key, (s) => ({ ...s, tl: t })); else waved.current.delete(it.key); });
    }).catch((e) => { waved.current.delete(it.key); console.warn(e); });
  }, [patch]);

  useEffect(() => {
    backend.watch((next, pick) => {
      setItems(next);
      setCur((c) => {
        const target = pick ?? (c && next.find((i) => i.key === c.key)) ?? (isApp ? next[0] : null) ?? null;
        if (target && target !== c) queueMicrotask(() => select(target));
        return target ?? null;
      });
    });
    if (new URLSearchParams(location.search).has('demo')) backend.demo();
  }, [select]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (busy) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  const open = async () => {
    try { await backend.open(); } catch (e) { if ((e as Error).name !== 'AbortError') setStatus({ kind: 'error', message: (e as Error).message }); }
  };

  const st = cur ? state[cur.key] : undefined;
  const s = cur?.session;
  const n = st?.sel.size ?? 0;

  // Unchecked channels are hidden: off the console and out of the mix, their settings kept. A
  // linked pair goes as one: either side unchecked takes the whole stereo strip with it.
  const off = s && st ? offChannels(s.channels, st.sel, st.links ?? []) : [];
  const offKey = off.join(',');
  useEffect(() => { if (cur && st?.touched) saveHidden(cur.session.id, off); }, [cur, st?.touched, offKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { engine?.setOff(off); }, [engine, offKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const need = s ? outputBytes(s, n, bits) : 0;
  const free = cur && isApp ? backend.free(cur, dest) : null;

  // One console per open session, fed straight from the card; rebuilt when the session changes,
  // and when the stereo links do (a linked pair is one strip in it).
  const liveKey = cur && st?.levels ? cur.key : null;
  const linkKey = JSON.stringify(st?.links ?? []);
  useEffect(() => {
    if (!cur || !liveKey) { setEngine(null); return; }
    const lv = state[cur.key]?.levels ?? [];
    const links: Link[] = state[cur.key]?.links ?? [];
    const live = lv.map((v, i) => (v !== null && v > -90 ? i : -1)).filter((i) => i >= 0);
    const read = new Set(live.length ? live : lv.map((_, i) => i));
    // Both sides of a pair are read when either has signal.
    for (const [a, b] of links) if (read.has(a) || read.has(b)) { read.add(a); read.add(b); }
    const chans = [...read].sort((a, b) => a - b), names = state[cur.key]?.names ?? [];
    // The desktop app mixes natively, where Audio Units and VST3s can go in the inserts; the
    // browser (and the demo, which only exists in the page) mixes with Web Audio.
    const e: Engine = nativeAvailable && cur.session.path && !cur.demo
      ? new NativeConsole(cur.session.path, cur.session, chans, names, links)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      : new WebConsole(cur.session as any, backend.reader(cur), chans, names, undefined, links);
    e.player.onError = (err) => setStatus({ kind: 'error', message: `Playback stopped: ${err.message}` });
    if (e instanceof NativeConsole) e.onOutputNote = (message) => setStatus({ kind: 'note', message });
    // Bring back this recording's last mix (kept in local storage, never on the card), names too.
    const saved = loadMix(cur.session.id);
    if (saved) {
      // Linked since it was saved: L's settings run the pair. Unlinked: both get the pair's.
      e.restore(withLinks(saved, links));
      // Keep it saved with these links, so the change is applied once, not again on every load.
      if (JSON.stringify(saved.links ?? []) !== JSON.stringify(links)) saveMix(cur.session.id, e.snapshot());
      const names = e.strips.map((x) => x.name);
      if (names.some(Boolean)) patch(cur.key, (x) => ({ ...x, names: names.map((n, i) => n || x.names[i] || '') }));
    }
    setEngine(e);
    return () => e.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveKey, linkKey]);
  const live = st?.levels ? st.levels.map((v, i) => (v !== null && v > -90 ? i : -1)).filter((i) => i >= 0) : [];
  // The overview's waveform (every channel with signal, summed) and the songs found in it, once read.
  const tl = st?.tl, liveKey2 = live.join(','), tlDone = tl?.done ?? 0;
  const env = useMemo(() => (tl ? envelope(tl, live) : undefined), [tl, tlDone, liveKey2]); // eslint-disable-line react-hooks/exhaustive-deps
  const songs = useMemo(() => (tl && tl.done === tl.db[0]?.length ? findSongs(tl, live, s?.markers.map((m) => m.seconds)) : []), [tl, tlDone, liveKey2]); // eslint-disable-line react-hooks/exhaustive-deps

  const doExport = async () => {
    if (!cur || !st) return;
    const channels: [number, string][] = [...st.sel].sort((a, b) => a - b).map((c) => [c, (st.names[c] || '').trim()]);
    setStatus({ kind: 'running' });
    try {
      await backend.export(cur, channels, bits, dest, {
        progress: (p) => setStatus({ kind: 'running', p }),
        done: (where, elapsed, reveal) => setStatus({ kind: 'done', where, elapsed, n: channels.length, reveal }),
        failed: (message) => setStatus({ kind: 'error', message: `Export failed: ${message}` }),
        cancelled: () => setStatus({ kind: 'note', message: 'Cancelled. Partial files were removed.' }),
      });
    } catch (e) {
      const err = e as Error;
      setStatus(err.name === 'AbortError' ? { kind: 'idle' } : { kind: 'error', message: err.message });
    }
  };

  const cancel = () => { backend.cancel(); if (!isApp) setStatus({ kind: 'note', message: 'Cancelled. Partial files were removed.' }); };

  // The session's live bus (see live.ts): one clock for the transport, the playheads and the meters.
  const bus = useDesk(engine?.player ?? null, engine, s?.duration ?? 0);

  // The channel tiles' playheads, moved by the bus's frames: each by its own transform, written
  // only when the position changed, so a frame restyles 32 lines and re-renders nothing.
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let last = '';
    return bus.onFrame((f) => {
      const v = f.at.toFixed(5);
      if (v === last) return;
      last = v;
      gridRef.current?.querySelectorAll<HTMLElement>('.xl-wave-ph').forEach((e) => e.style.setProperty('--xl-ph', v));
    });
  }, [bus, view]);

  return (
    <DeskProvider value={bus}>
    <div className="xl-page" data-app={isApp || undefined} data-view={view === 1 ? 'console' : undefined} data-side={sideOpen ? undefined : 'closed'}
      style={{ ...(desk ? { background: desk } : {}), '--xl-side-w': `${sideW}px` } as React.CSSProperties}>
      {/* A control bar after Ableton's: small clusters in sunken wells, readouts in a mono face,
          thin rules between groups, so it holds a lot and still reads calm. */}
      <header className="xl-head xl-compact" data-tauri-drag-region>
        <button type="button" className="xl-side-toggle" aria-pressed={sideOpen} aria-label={sideOpen ? 'Hide sessions' : 'Show sessions'} title={sideOpen ? 'Hide sessions' : 'Show sessions'} onClick={toggleSide}>
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden><rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" /><line x1="6" y1="3" x2="6" y2="13" stroke="currentColor" /></svg>
        </button>
        <a className="xl-brand" href="./" aria-label="xlive[flow] home">
          <img src="assets/icon.svg" alt="" width={16} height={16} />
          <span className="xl-brand-word">xlive<span className="xl-flow">[flow]</span></span>
        </a>
        {cur && s ? (
          <>
            <i className="xl-rule" />
            <div className="xl-cluster xl-head-session" data-tauri-drag-region title={facts(cur)}>
              <span className="xl-head-title">{title(s)}</span>
              <span className="xl-lcd" title="Length">{hms(s.duration)}</span>
              <span className="xl-lcd" title="Channels">{s.channels} ch</span>
              <span className="xl-lcd" title="Sample rate">{s.sampleRate / 1000}k</span>
              <span className="xl-lcd xl-lcd-wide" title="Size on the card">{gb(s.inputBytes)}</span>
              {s.markers.length > 0 && <span className="xl-lcd xl-lcd-wide" title="Markers">{s.markers.length} mk</span>}
            </div>
          </>
        ) : null}
        <span className="xl-head-fill" data-tauri-drag-region />
        {cur && s && st && view === 1 && engine && <span ref={setToolSlot} className="xl-head-tools" />}
        {cur && s && st && (
          <>
            <Segmented label="View" items={['Channels', 'Console']} index={view} onChange={setView} />
            <i className="xl-rule" />
            <ExportMenu status={status} busy={busy}>
              <Text role="caption" tone="secondary">Select channels</Text>
              <Group name="Channels" label={false} direction="row" gap={1} align="center">
                {(['All', 'None', 'With signal'] as const).map((l, i) => (
                  <Button key={l} label={l} variant="quiet" disabled={busy}
                    onPress={() => patch(cur.key, (x) => ({ ...x, touched: true,
                      sel: i === 0 ? new Set(Array.from({ length: s.channels }, (_, c) => c)) : i === 1 ? new Set<number>() : withSignal(x.levels ?? []) }))} />
                ))}
              </Group>
              <Segmented label="Bit depth" items={['24-bit', '32-bit']} index={bits === 24 ? 0 : 1} disabled={busy} onChange={(i) => setBits(i ? 32 : 24)} />
              {isApp && <Segmented label="Save to" items={['Desktop', 'SD card', 'Choose…']} index={DESTS.indexOf(dest)} disabled={busy} onChange={(i) => setDest(DESTS[i])} />}
              <div className="xl-status"><StatusLine status={status} n={n} need={need} free={free} /></div>
              {busy ? <Button label="Cancel" onPress={cancel} />
                : <Button label={isApp && dest !== 'custom' ? `Export ${n} stem${n === 1 ? '' : 's'}` : `Export ${n} stem${n === 1 ? '' : 's'}…`} variant="primary" strong
                    disabled={!n || !backend.canExport(cur)} onPress={doExport} />}
            </ExportMenu>
          </>
        )}
        <i className="xl-rule" />
        <Button label="?" size="icon" variant="quiet" name="How it works" tip="How it works" onPress={() => setSheet('how')} />
        {engine?.native && <Button label="Outputs" variant="quiet" popup="dialog" tip="Direct outs: each channel to its own hardware output" onPress={() => setSheet('outputs')} />}
        <Button label={isApp ? 'Settings' : 'Theme'} variant="quiet" popup="dialog" onPress={() => setSheet('settings')} />
        {!isApp && <Downloads />}
        {isApp && <UpdateButton track={track} />}
      </header>

      {cur && s && (
        <SessionBar player={engine?.player ?? null} duration={s.duration} markers={s.markers} songs={songs}
          env={env} finding={!tl || tl.done < (tl.db[0]?.length ?? 0)} />
      )}

      {!isApp && !cur && (
        <div className="xl-intro">
          <Text as="h1" role="display" size="display">Your X-Live card, as DAW stems.</Text>
          <Text role="body" tone="secondary">Open a WING SD card, pick channels, get one WAV per channel. It runs right here: nothing is uploaded, and the card is never changed.</Text>
        </div>
      )}

      <Surface layer="base" border className="xl-window">
        <nav className="xl-side xl-compact" aria-label="Sessions">
          <div className="xl-side-open"><Button label="Open Location" size="cell" variant="secondary" disabled={!backend.canOpen || busy} onPress={open} tip="Open an SD card, a folder of recordings, or one recording's folder" /></div>
          <Sidebar items={items} cur={cur} busy={busy} onSelect={select} />
          {!isApp && <Button label="Try a demo session" variant="quiet" disabled={busy} onPress={() => backend.demo()} />}
          <i className="xl-side-grip" aria-hidden title="Drag to resize the sidebar" onPointerDown={dragSide}
            onDoubleClick={() => { setSideW(240); try { localStorage.removeItem('xlive.side.w'); } catch { /* not kept */ } }} />
        </nav>

        {!cur || !s || !st ? (
          <Empty onOpen={open} />
        ) : (
          <section className="xl-main" aria-label={title(s)}>
            {s.warnings.map((w) => <Text key={w} role="caption" tone="warning">{w}</Text>)}
            {view === 1 && engine ? <ConsoleView engine={engine} live={(live.length ? live : Array.from({ length: s.channels }, (_, c) => c)).filter((c) => !off.includes(c))}
                hidden={live.filter((c) => off.includes(c) && !(st.links ?? []).some(([a, b]) => b === c && off.includes(a)))
                  .map((c) => { const p = (st.links ?? []).find(([a]) => a === c); return p ? [p[0], p[1]] : [c]; })}
                onChange={() => saveSoon(engine, s.id)}
                order={order} onOrder={(o) => { setOrder(o); saveOrder(s.id, o); }} toolSlot={toolSlot}
                stems={st.sel}
                onStem={(cs, on) => patch(cur.key, (x) => { const sel = new Set(x.sel); for (const c of cs) { if (on) sel.add(c); else sel.delete(c); } return { ...x, sel, touched: true }; })}
                onName={(c, v) => patch(cur.key, (x) => { const names = x.names.slice(); names[c] = v; return { ...x, names }; })} /> : (
            <Channels st={st} channels={s.channels} show={show} onShow={setShow} busy={busy} gridRef={gridRef}
              onSeek={engine ? (f) => engine.player.seek(f * s.duration) : undefined}
              onToggle={(cs, on) => patch(cur.key, (x) => { const sel = new Set(x.sel); for (const c of cs) { if (on) sel.add(c); else sel.delete(c); } return { ...x, sel, touched: true }; })}
              onLinks={(links: Link[]) => { if (engine) keepMix(engine, s.id); saveLinks(s.id, links); patch(cur.key, (x) => ({ ...x, links })); }}
              onName={(c, v) => { if (engine) { engine.set(c, { name: v }); bus.touch(`ch${c}`); saveSoon(engine, s.id); } patch(cur.key, (x) => { const names = x.names.slice(); names[c] = v; const sel = new Set(x.sel); sel.add(c); return { ...x, names, sel, touched: true }; }); }} />
            )}
          </section>
        )}
      </Surface>

      {sheet === 'settings' && (
        <Sheet title={isApp ? 'Settings' : 'Theme'} side="right" modal onClose={() => setSheet(null)}>
          <Stack gap={5}>
            {isApp && (
              <Stack gap={2}>
                <Text role="label">Updates</Text>
                <TrackChooser track={track} onChange={setTrack} />
              </Stack>
            )}
            {isApp && (
              <Stack gap={2}>
                <Text role="label">Audio output</Text>
                <OutputChooser />
              </Stack>
            )}
            <Stack gap={2}>
              {isApp && <Text role="label">Theme</Text>}
              <ThemeChooser />
            </Stack>
          </Stack>
        </Sheet>
      )}
      {sheet === 'how' && <How onClose={() => setSheet(null)} />}
      {sheet === 'outputs' && engine?.native && <Outputs engine={engine} onClose={() => { setSheet(null); if (cur) saveSoon(engine, cur.session.id); }} />}
    </div>
    </DeskProvider>
  );
}

/** The export menu: a header button, the options in a panel under it. Shows progress while exporting. */
function ExportMenu({ status, busy, children }: { status: Status; busy: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  // Open the panel when an export finishes or fails, so the result (and Show) is right there.
  const kind = status.kind;
  useEffect(() => { if (kind === 'done' || kind === 'error') setOpen(true); }, [kind]);
  const p = status.kind === 'running' ? status.p : undefined;
  const label = busy ? (p ? `Exporting ${((p.done / p.total) * 100).toFixed(0)}%` : 'Exporting…') : 'Export';
  return (
    <span ref={anchor} className="xl-export">
      <Button label={label} symbol="caret" variant={busy ? 'secondary' : 'primary'} popup="menu" expanded={open} waiting={busy}
        onPress={() => setOpen((o) => !o)} tip="Export stems: channels, bit depth, where they go" />
      {open && (
        <Popover anchor={anchor} label="Export" role="dialog" className="xl-panel xl-export-panel" onDismiss={() => setOpen(false)}>
          {children}
        </Popover>
      )}
    </span>
  );
}

/** Saves the mix a moment after the last change, so dragging a fader doesn't write on every step. */
let saveTimer: number | undefined;
/**
 * Save the mix now, before its console is replaced (a relink builds a new one). Plug-in states
 * come from the last full save, since the engine is about to go.
 */
function keepMix(engine: Engine, sessionId: string) {
  window.clearTimeout(saveTimer);
  const before = loadMix(sessionId), m = engine.snapshot();
  const states = new Map([...(before?.strips ?? []), ...(before?.groups ?? []).map((g) => g.bus)].flatMap((x) => x.inserts).filter((i) => i.state).map((i) => [i.id, i.state]));
  for (const ins of [...m.strips, ...(m.groups ?? []).map((g) => g.bus)].flatMap((x) => x.inserts)) if (!ins.state && states.has(ins.id)) ins.state = states.get(ins.id);
  saveMix(sessionId, m);
}

function saveSoon(engine: Engine, sessionId: string) {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => { void engine.saveable().then((m) => saveMix(sessionId, m)); }, 400);
}

const KIND: Record<Location['kind'], string> = { card: 'SD card', folder: 'Folder', session: 'Recording folder', demo: 'Demo' };
const when = (started: string | null) => {
  if (!started) return null;
  const d = new Date(started.replace(' ', 'T'));
  return isNaN(+d) ? started : {
    day: d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
    time: d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }),
  };
};

/** A session's details on one line: length, channels, rate, files, where it is. */
function facts(it: Item) {
  const s = it.session;
  return [s.name && s.started && `Recorded ${title({ ...s, name: '' })}`, hms(s.duration), `${s.channels} ch`, `${s.sampleRate / 1000} kHz`,
    `${s.fileCount} file${s.fileCount === 1 ? '' : 's'} · ${gb(s.inputBytes)}`, s.markers.length ? `${s.markers.length} markers` : '', `${it.location.name}/${s.id}`]
    .filter(Boolean).join(' · ');
}

/** A session's title: its name, else when it was recorded. */
function title(s: Item['session']) {
  if (s.name) return s.name;
  const w = when(s.started);
  return w && typeof w === 'object' ? `${w.day} · ${w.time}` : (w ?? `Session ${s.id}`);
}

/** Sessions grouped by where they were found, newest first, each with its length, size and markers. */
function Sidebar({ items, cur, busy, onSelect }: { items: Item[]; cur: Item | null; busy: boolean; onSelect(it: Item): void }) {
  if (!items.length)
    return (
      <div className="xl-list">
        <Text role="caption" tone="muted">{isApp ? 'Insert a card, or open a location.' : 'Nothing open yet.'}</Text>
      </div>
    );
  const groups: { loc: Location; items: Item[] }[] = [];
  for (const it of items) {
    const g = groups.find((x) => x.loc.key === it.location.key);
    if (g) g.items.push(it); else groups.push({ loc: it.location, items: [it] });
  }
  return (
    <div className="xl-list">
      {groups.map(({ loc, items: its }) => (
        <section key={loc.key} className="xl-loc" aria-label={`${KIND[loc.kind]} ${loc.name}`}>
          <div className="xl-loc-head">
            <StatusDot hue={loc.kind === 'card' ? 'ok' : 't'} hollow={loc.kind !== 'card'} name={KIND[loc.kind]} />
            <Text role="label" truncate className="xl-loc-name">{loc.name}</Text>
            <Text role="caption" tone="muted">{KIND[loc.kind]}</Text>
            {loc.closable && <Button label="×" size="icon" variant="quiet" name={`Close ${loc.name}`} title={`Close ${loc.name}`} disabled={busy} onPress={() => backend.close(loc)} />}
          </div>
          {its.map((it) => {
            const s = it.session, w = when(s.started), on = it === cur;
            return (
              <button key={it.key} type="button" className="xl-sess" aria-current={on || undefined} disabled={busy && !on} onClick={() => onSelect(it)}>
                <Text role="body" weight="strong" truncate>{s.name || (typeof w === 'object' && w ? w.day : w) || s.id}</Text>
                <Text role="caption" tone="secondary" tabular truncate>
                  {[s.name && typeof w === 'object' && w ? w.day : null, typeof w === 'object' && w ? w.time : null].filter(Boolean).join(' · ') || s.id}
                </Text>
                <Text role="caption" tone="muted" tabular truncate>
                  {hms(s.duration)} · {s.channels} ch · {gb(s.inputBytes)}{s.markers.length ? ` · ${s.markers.length} mk` : ''}
                </Text>
                {s.warnings.length > 0 && <Text role="caption" tone="warning" truncate>{s.warnings.length} warning{s.warnings.length > 1 ? 's' : ''}</Text>}
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}

const hasSignal = (v: number | null | undefined) => v != null && v > -90;

/**
 * Stereo links kept per recording in local storage (never on the card), as [L, R] channel pairs.
 * Older builds kept only the left channel of each neighbour pair (`n` meaning [n, n + 1]); those read as such.
 */
/** Every channel left unchecked (and so hidden): a pair's two sides go together. */
function offChannels(channels: number, sel: Set<number>, links: Link[]): number[] {
  const off = new Set(Array.from({ length: channels }, (_, c) => c).filter((c) => !sel.has(c)));
  for (const [a, b] of links) if (off.has(a) || off.has(b)) { off.add(a); off.add(b); }
  return [...off].sort((a, b) => a - b);
}

/** Hidden (unchecked) channels, kept per recording like its links. Null when never set. */
function loadHidden(id: string): number[] | null {
  try { const v = JSON.parse(localStorage.getItem(`xlive.hidden.${id}`) ?? 'null'); return Array.isArray(v) ? v.filter((c) => Number.isInteger(c)) : null; } catch { return null; }
}
function saveHidden(id: string, off: number[]) {
  try { localStorage.setItem(`xlive.hidden.${id}`, JSON.stringify(off)); } catch { /* not kept */ }
}

function loadOrder(id: string): number[] {
  try { const v = JSON.parse(localStorage.getItem(`xlive.order.${id}`) ?? '[]'); return Array.isArray(v) ? v.filter((c) => Number.isInteger(c)) : []; } catch { return []; }
}
function saveOrder(id: string, order: number[]) {
  try { if (order.length) localStorage.setItem(`xlive.order.${id}`, JSON.stringify(order)); else localStorage.removeItem(`xlive.order.${id}`); } catch { /* not kept */ }
}

function loadLinks(id: string): Link[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(`xlive.links.${id}`) || '[]');
    if (!Array.isArray(raw)) return [];
    const out: Link[] = [], used = new Set<number>();
    for (const v of raw) {
      const l: Link | null = typeof v === 'number' ? [v, v + 1]
        : Array.isArray(v) && v.length === 2 && v.every((x) => Number.isInteger(x)) ? [Math.min(v[0], v[1]), Math.max(v[0], v[1])] : null;
      if (!l || l[0] < 0 || l[0] === l[1] || used.has(l[0]) || used.has(l[1])) continue;
      used.add(l[0]); used.add(l[1]); out.push(l);
    }
    return out;
  } catch { return []; }
}
function saveLinks(id: string, links: Link[]) {
  try { localStorage.setItem(`xlive.links.${id}`, JSON.stringify([...links].sort((a, b) => a[0] - b[0]))); } catch { /* not kept */ }
}

/**
 * The Channels view: a filter (all, with signal, silent), likely stereo pairs offered for linking,
 * and a tile per channel, or per linked pair (in its first channel's place). Any two channels can
 * be linked by hand from a tile's Link… menu.
 */
function Channels({ st, channels, show, onShow, busy, gridRef, onSeek, onToggle, onLinks, onName }: {
  st: ItemState; channels: number; show: number; onShow(i: number): void; busy: boolean; gridRef: RefObject<HTMLDivElement | null>;
  onSeek?(f: number): void; onToggle(cs: number[], on: boolean): void; onLinks(l: Link[]): void; onName(c: number, v: string): void;
}) {
  const links = (st.links ?? []).filter(([a, b]) => a < channels && b < channels);
  const lv = st.levels ?? [];
  const linkOf = new Map<number, Link>();
  for (const l of links) { linkOf.set(l[0], l); linkOf.set(l[1], l); }
  const hints = st.stats && st.levels ? stereoHints(st.stats, lv, st.names).filter((h) => !linkOf.has(h.left) && !linkOf.has(h.left + 1)) : [];
  const hintAt = new Map(hints.map((h) => [h.left, h]));
  const units: number[][] = [];
  for (let c = 0; c < channels; c++) {
    const l = linkOf.get(c);
    if (!l) units.push([c]);
    else if (l[0] === c) units.push([l[0], l[1]]);
  }
  const live = units.filter((u) => u.some((c) => hasSignal(lv[c])));
  const shown = show === 1 ? live : show === 2 ? units.filter((u) => !live.includes(u)) : units;
  const free = units.filter((u) => u.length === 1).map((u) => u[0]);
  const link = (a: number, b: number) => onLinks([...links, [Math.min(a, b), Math.max(a, b)]]);
  const unlink = (a: number) => onLinks(links.filter((l) => l[0] !== a));
  return (
    <>
      <div className="xl-chbar xl-compact">
        <Segmented label="Show" items={[`All ${units.length}`, `With signal ${live.length}`, `Silent ${units.length - live.length}`]} index={show} onChange={onShow} />
        <span className="xl-chbar-fill" />
        {hints.length > 0 && (
          <>
            <Text role="caption" tone="secondary" truncate title={hints.map((h) => `${h.left + 1}–${h.left + 2}: ${h.why}`).join('\n')}>
              <span className="xl-hint-dot" aria-hidden /> {hints.length} likely stereo pair{hints.length > 1 ? 's' : ''}: {hints.map((h) => `${h.left + 1}–${h.left + 2}`).join(', ')}
            </Text>
            <Button label={hints.length > 1 ? 'Link all' : 'Link'} variant="secondary" disabled={busy}
              onPress={() => onLinks([...links, ...hints.map((h): Link => [h.left, h.left + 1])])}
              tip="Show each pair as one stereo tile, selected together" />
          </>
        )}
      </div>
      <div className="xl-grid" ref={gridRef}>
        {shown.map((u) => {
          const h = u.length === 1 ? hintAt.get(u[0]) ?? hintAt.get(u[0] - 1) : undefined;
          const hint = h && { with: h.left === u[0] ? h.left + 1 : h.left, why: h.why };
          return (
            <Tile key={u[0]} chans={u} st={st} disabled={busy} onSeek={onSeek} onToggle={(on) => onToggle(u, on)} onName={onName} hint={hint}
              partners={u.length === 1 ? free.filter((c) => c !== u[0]) : undefined} onLink={(b) => link(u[0], b)}
              onUnlink={u.length === 2 ? () => unlink(u[0]) : undefined} />
          );
        })}
        {!shown.length && <Text role="caption" tone="muted">{show === 1 ? 'No channel has signal.' : 'Every channel has signal.'}</Text>}
      </div>
    </>
  );
}

const levelLabel = (level: number | null | undefined) => level === undefined ? '…' : level === null ? 'silent' : level < -120 ? '< -120' : `${level.toFixed(0)} dB`;

/** One channel, or a linked stereo pair (both waveforms stacked, selected together). Linking is out
 *  of sight until wanted: a link button that shows on hover or focus, and the same menu on right-click.
 *  A likely partner is marked with a quiet dot whose tooltip says why. */
function Tile({ chans, st, disabled, hint, partners, onSeek, onToggle, onName, onLink, onUnlink }: {
  chans: number[]; st: ItemState; disabled: boolean; hint?: { with: number; why: string };
  /** Channels this one could be linked with by hand (the unlinked ones). */
  partners?: number[]; onLink?(c: number): void;
  onSeek?(f: number): void; onToggle(on: boolean): void; onName(c: number, v: string): void; onUnlink?(): void;
}) {
  const on = chans.every((c) => st.sel.has(c));
  const pair = chans.length === 2;
  const nums = pair ? `${chans[0] + 1}${chans[1] === chans[0] + 1 ? '–' : ' + '}${chans[1] + 1}` : `${chans[0] + 1}`;
  const [menu, setMenu] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const canMenu = !disabled && (pair ? !!onUnlink : !!(partners?.length && onLink));
  const chName = (c: number) => `${c + 1}${st.names[c]?.trim() ? ` ${st.names[c].trim()}` : ''}`;
  const others = hint && partners?.includes(hint.with) ? [hint.with, ...partners.filter((c) => c !== hint.with)] : partners ?? [];
  return (
    <Surface layer={on ? 'raised' : 'ground'} border={on} className="xl-ch" data-on={on || undefined} data-pair={pair || undefined} data-hint={hint ? true : undefined}
      onContextMenu={(e) => {
        // A name being edited with text selected keeps the system's copy and paste menu.
        const t = e.target as HTMLInputElement;
        if (!canMenu || (t.tagName === 'INPUT' && t.selectionStart !== t.selectionEnd)) return;
        e.preventDefault(); setMenu(true);
      }}>
      <div className="xl-ch-top xl-compact">
        <Checkbox checked={on} disabled={disabled} onChange={onToggle} aria-label={`Show and export channel ${nums} (unchecked: hidden from the console, out of the mix)`} size="small" />
        <Text role="label" tone={on ? 'accent' : 'muted'} tabular className="xl-ch-n">{nums}</Text>
        {chans.map((c) => (
          <input key={c} className="xl-ch-name" value={st.names[c] ?? ''} placeholder={pair ? (c === chans[0] ? 'L' : 'R') : `Ch ${c + 1}`} spellCheck={false} disabled={disabled}
            aria-label={`Name for channel ${c + 1}`} onChange={(e) => onName(c, e.target.value)} />
        ))}
        {pair && <span className="xl-tag" title="Linked as a stereo pair">L R</span>}
        {hint && <span className="xl-hint-dot" role="img" aria-label={`Likely stereo with ${hint.with + 1}`} title={`Likely stereo with ${hint.with + 1} (${hint.why})`} />}
        {!pair && <Text role="caption" tone="faint" tabular title="Peak, sampled across the recording" data-hot={(st.levels?.[chans[0]] ?? -999) > -0.5 || undefined}>{levelLabel(st.levels?.[chans[0]])}</Text>}
        {canMenu && (
          <button ref={anchor} type="button" className="xl-ch-act" aria-haspopup="menu" aria-expanded={menu}
            aria-label={pair ? `Stereo pair ${nums}: unlink` : `Link channel ${nums} with another`} title={pair ? 'Unlink…' : 'Link with…'} onClick={() => setMenu((m) => !m)}>
            <Icon size="caption"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1" /><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" /></Icon>
          </button>
        )}
        {menu && canMenu && (
          <Popover anchor={anchor} label={pair ? `Stereo pair ${nums}` : `Link ${nums} with`} role="dialog" className="xl-panel xl-menu" onDismiss={() => setMenu(false)}>
            {pair ? (
              <button type="button" className="xl-menu-row" autoFocus onClick={() => { setMenu(false); onUnlink?.(); }}>Unlink {nums}</button>
            ) : (
              <>
                <Text role="caption" tone="muted" className="xl-menu-head">Link {chName(chans[0])} with…</Text>
                <div className="xl-menu-list">
                  {others.map((c, i) => (
                    <button key={c} type="button" className="xl-menu-row" autoFocus={i === 0} onClick={() => { setMenu(false); onLink?.(c); }}>
                      <span>{chName(c)}</span>{hint?.with === c && <span className="xl-menu-note">likely pair</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </Popover>
        )}
      </div>
      <div className="xl-ch-waves">
        {chans.map((c) => {
          const level = st.levels?.[c];
          return <Wave key={c} wave={st.wave?.[c]} silent={level === null} hot={level != null && level > -0.5} onSeek={onSeek}
            label={`Channel ${c + 1} waveform`} tag={pair ? `${c === chans[0] ? 'L' : 'R'} · ${levelLabel(level)}` : undefined} />;
        })}
      </div>
    </Surface>
  );
}

/**
 * A channel's whole recording at a glance: one peak per column, mirrored about the centre, on a
 * square-root scale so quiet sources still read without every loud one turning into a block. Click to move the playhead there.
 */
function Wave({ wave, silent, hot, onSeek, label, tag }: { wave?: Float32Array; silent: boolean; hot: boolean; onSeek?(f: number): void; label: string; tag?: string }) {
  const n = wave?.length ?? 0;
  // The shape is built once per waveform, not on every render of the grid (a keystroke in a name).
  const d = useMemo(() => {
    if (!wave || !n) return '';
    const h = (v: number) => Math.max(0.004, Math.min(1, Math.sqrt(v)));
    const top: string[] = [], bot: string[] = [];
    for (let i = 0; i < n; i++) { const y = h(wave[i]); top.push(`${i} ${(1 - y).toFixed(3)}`, `${i + 1} ${(1 - y).toFixed(3)}`); bot.push(`${i + 1} ${(1 + y).toFixed(3)}`, `${i} ${(1 + y).toFixed(3)}`); }
    return `M${top.join('L')}L${bot.reverse().join('L')}Z`;
  }, [wave, n]);
  return (
    <div className="xl-wave" data-silent={silent || undefined} data-hot={hot || undefined} role="img" aria-label={label}
      onPointerDown={onSeek ? (e) => { if (e.button !== 0) return; const r = e.currentTarget.getBoundingClientRect(); onSeek(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))); } : undefined}>
      {d ? (
        <svg viewBox={`0 0 ${n} 2`} preserveAspectRatio="none" aria-hidden="true"><path d={d} /></svg>
      ) : <span className="xl-wave-wait" />}
      <i className="xl-wave-ph" />
      {tag && <span className="xl-wave-tag">{tag}</span>}
    </div>
  );
}

function StatusLine({ status, n, need, free }: { status: Status; n: number; need: number; free: number | null }) {
  if (status.kind === 'running') {
    const p = status.p, pct = p ? (p.done / p.total) * 100 : 0, eta = p?.rate ? (p.total - p.done) / p.rate : 0;
    return (
      <Stack direction="row" gap={3} align="center" className="xl-progress">
        <span className="xl-progress-rail" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${pct}%` }} /></span>
        <Text role="caption" tone="secondary" tabular>{p ? `${pct.toFixed(1)}% · ${(p.rate / 1e6).toFixed(0)} MB/s · ${hms(eta)} left` : 'Starting…'}</Text>
      </Stack>
    );
  }
  if (status.kind === 'done')
    return (
      <Stack direction="row" gap={2} align="center">
        <StatusDot hue="ok" name="Done" />
        <Text role="caption" truncate>{status.n} stems saved to {status.where} in {hms(status.elapsed)}</Text>
        {status.reveal && <Button label="Show" variant="quiet" onPress={status.reveal} />}
      </Stack>
    );
  if (status.kind === 'error') return <Text role="caption" tone="danger">{status.message}</Text>;
  if (status.kind === 'note') return <Text role="caption" tone="secondary">{status.message}</Text>;
  if (!n) return <Text role="caption" tone="muted">Select channels to export</Text>;
  return (
    <Text role="caption" tone="secondary">
      {n} stem{n === 1 ? '' : 's'} · about {gb(need)}
      {free != null && <> · {gb(free)} free{need > free && <Text as="span" role="caption" tone="danger"> · not enough space</Text>}</>}
    </Text>
  );
}

function Empty({ onOpen }: { onOpen(): void }) {
  return (
    <div className="xl-empty">
      <Stack gap={3} align="center">
        <Text role="heading">{isApp ? 'Insert your WING’s SD card' : 'Open your WING’s SD card'}</Text>
        <Text role="body" tone="secondary">
          {isApp ? 'Cards with an X_LIVE folder show up here on their own. Or open any location: a card, a folder of recordings, or one recording’s own folder.'
            : 'Open the card itself, a folder of recordings, or one recording’s own folder (the one holding SE_LOG.BIN). Your browser will ask to let this page read it.'}
        </Text>
        <Stack direction="row" gap={2}>
          <Button label="Open Location" variant="primary" disabled={!backend.canOpen} onPress={onOpen} />
          {!isApp && <Button label="Try a demo" variant="quiet" onPress={() => backend.demo()} />}
        </Stack>
        <Text role="caption" tone={backend.canOpen ? 'muted' : 'warning'}>
          {isApp ? 'Nothing on the card is ever changed.'
            : backend.canOpen ? 'Nothing is uploaded: your recordings never leave this computer.'
              : 'This browser can’t open folders. Use Chrome, Edge, Arc or Opera on a computer, or download the app. The demo still works for a look around.'}
        </Text>
      </Stack>
    </div>
  );
}

function How({ onClose }: { onClose(): void }) {
  return (
    <Modal title="How it works" onClose={onClose} width={560} actions={<Button label="Got it" variant="primary" onPress={onClose} />}>
      <Stack gap={3}>
        <Text role="body"><b>Record</b> on your WING or X32 with X-Live as usual.</Text>
        <Text role="body"><b>Open the SD card</b> here or in the desktop app. Sessions are listed by date with their length and channel count.</Text>
        <Text role="body"><b>Pick channels.</b> Peak meters sample the whole recording, so unused inputs are left out from the start.</Text>
        <Text role="body"><b>Export.</b> X-Live splits long recordings into 4 GB files; each stem is stitched back together, sample-exact, and every stem starts at the same moment so they line up in any DAW.</Text>
        <Text role="caption" tone="secondary">
          The card is only ever read. Stems go into a new “X-Live Stems” folder and nothing is overwritten. 24-bit stems are a quarter smaller and keep the full 24-bit resolution of the console’s inputs; choose 32-bit for a bit-for-bit copy of what X-Live wrote.
        </Text>
        {!isApp && <Text role="caption" tone="muted">Part of <a href="https://openflow.fm/">open[flow]</a>. Free and open source. Works in Chrome, Edge, Arc and Opera on desktop. Not affiliated with Behringer.</Text>}
      </Stack>
    </Modal>
  );
}

function Downloads() {
  const [links, setLinks] = useState<{ mac?: string; win?: string } | null>(null);
  useEffect(() => {
    fetch('https://api.github.com/repos/openflowfm/xlive/releases/latest')
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((rel: { assets?: { name: string; browser_download_url: string }[] }) => {
        const a = rel.assets ?? [];
        const find = (re: RegExp) => a.find((x) => re.test(x.name))?.browser_download_url;
        setLinks({ mac: find(/\.dmg$/i), win: find(/setup\.exe$/i) ?? find(/\.msi$/i) });
      })
      .catch(() => setLinks({}));
  }, []);
  const go = (url?: string) => () => window.open(url ?? `${REPO}/releases`, '_blank', 'noopener');
  // One button: the installer for this computer when there is one, else the releases page.
  const mac = /Mac/.test(navigator.platform);
  const url = links ? (mac ? links.mac : links.win) : undefined;
  // The Mac build is signed and notarised; the Windows one isn't signed yet, so SmartScreen warns once.
  const tip = !url ? 'The desktop app for macOS and Windows'
    : mac ? 'The desktop app for macOS: signed and notarised by Apple'
    : 'The desktop app for Windows. It isn’t signed yet, so Windows may warn the first time: choose More info, then Run anyway';
  return <Button label={url ? 'Get the app' : 'App (soon)'} variant="secondary" onPress={go(url)} tip={tip} />;
}

