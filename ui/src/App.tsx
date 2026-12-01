import { useCallback, useEffect, useState } from 'react';
import { Button, Checkbox, Group, Modal, Region, Segmented, Sheet, Stack, StatusDot, Surface, Text, ThemeSettings } from '@satoramoto/zen';
import { backend, isApp, type Dest, type Item, type Progress } from './backend';
import { hms, outputBytes } from './engine/core.js';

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

interface ItemState { sel: Set<number>; names: string[]; levels?: (number | null)[]; touched?: boolean }

export function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [cur, setCur] = useState<Item | null>(null);
  const [state, setState] = useState<Record<string, ItemState>>({});
  const [bits, setBits] = useState(24);
  const [dest, setDest] = useState<Dest>('desktop');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [sheet, setSheet] = useState<'settings' | 'how' | null>(null);
  const busy = status.kind === 'running';

  const patch = useCallback((key: string, f: (s: ItemState) => ItemState) =>
    setState((all) => ({ ...all, [key]: f(all[key] ?? { sel: new Set(), names: [] }) })), []);

  const select = useCallback(async (it: Item) => {
    setCur(it);
    setStatus((s) => (s.kind === 'running' ? s : { kind: 'idle' }));
    setState((all) => all[it.key] ? all : {
      ...all, [it.key]: { sel: new Set(Array.from({ length: it.session.channels }, (_, i) => i)), names: it.names ?? [] },
    });
    try {
      const levels = await backend.levels(it);
      patch(it.key, (s) => ({ ...s, levels, sel: s.touched ? s.sel : withSignal(levels) }));
    } catch (e) { console.warn(e); }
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
  const need = s ? outputBytes(s, n, bits) : 0;
  const free = cur && isApp ? backend.free(cur, dest) : null;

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

  return (
    <div className="xl-page" data-app={isApp || undefined}>
      <header className="xl-head">
        <a className="xl-brand" href="./" aria-label="xlive[flow] home">
          <img src="assets/icon.svg" alt="" width={24} height={24} />
          <Text role="heading" weight="strong">xlive<span className="xl-flow">[flow]</span></Text>
        </a>
        <Stack direction="row" gap={2} align="center">
          <Button label="How it works" variant="quiet" onPress={() => setSheet('how')} />
          <Button label="Theme" variant="quiet" popup="dialog" onPress={() => setSheet('settings')} />
          {!isApp && <Downloads />}
        </Stack>
      </header>

      {!isApp && (
        <div className="xl-intro">
          <Text as="h1" role="display" size="display">Your X-Live card, as DAW stems.</Text>
          <Text role="body" tone="secondary">Open a WING SD card, pick channels, get one WAV per channel. It runs right here: nothing is uploaded, and the card is never changed.</Text>
        </div>
      )}

      <Surface layer="base" border className="xl-window">
        <Region name="Sessions" label="Sessions" fit="fill" className="xl-side">
          <div className="xl-list">
            {items.length === 0 && <Text role="caption" tone="muted">No card open yet.</Text>}
            {items.map((it) => (
              <Button key={it.key} size="band" variant="quiet" chosen={it === cur} disabled={busy && it !== cur}
                label={`${it.session.name || it.session.started || it.session.id}`}
                tip={`${hms(it.session.duration)} · ${it.session.channels} ch · ${it.demo ? 'demo' : it.session.volume}`}
                onPress={() => select(it)} />
            ))}
          </div>
          <Group name="Open" label={false} direction="column" gap={1}>
            <Button label={isApp ? 'Open folder…' : 'Open SD card…'} variant="primary" disabled={!backend.canOpen || busy} onPress={open} />
            {!isApp && <Button label="Try a demo session" variant="quiet" disabled={busy} onPress={() => backend.demo()} />}
          </Group>
        </Region>

        {!cur || !s || !st ? (
          <Empty onOpen={open} />
        ) : (
          <Region name={s.name || `Session ${s.id}`} label={s.name || `Session ${s.id}`} fit="fill" className="xl-main"
            aside={
              <Group name="Select" label={false} direction="row" gap={1} align="center">
                {(['All', 'None', 'With signal'] as const).map((l, i) => (
                  <Button key={l} label={l} variant="quiet" disabled={busy}
                    onPress={() => patch(cur.key, (x) => ({ ...x, touched: true,
                      sel: i === 0 ? new Set(Array.from({ length: s.channels }, (_, c) => c)) : i === 1 ? new Set<number>() : withSignal(x.levels ?? []) }))} />
                ))}
              </Group>
            }>
            <Text role="caption" tone="secondary" className="xl-facts">
              {[s.started && `Recorded ${s.started.slice(0, 16)}`, hms(s.duration), `${s.channels} channels`, `${s.sampleRate / 1000} kHz`,
                `${s.fileCount} file${s.fileCount === 1 ? '' : 's'} · ${gb(s.inputBytes)}`, s.markers.length ? `${s.markers.length} markers` : '']
                .filter(Boolean).join('  ·  ')}
            </Text>
            {s.warnings.map((w) => <Text key={w} role="caption" tone="warning">{w}</Text>)}
            <div className="xl-grid">
              {Array.from({ length: s.channels }, (_, c) => (
                <Channel key={c} c={c} on={st.sel.has(c)} name={st.names[c] ?? ''} level={st.levels?.[c]} disabled={busy}
                  onToggle={(on) => patch(cur.key, (x) => { const sel = new Set(x.sel); if (on) sel.add(c); else sel.delete(c); return { ...x, sel, touched: true }; })}
                  onName={(v) => patch(cur.key, (x) => { const names = x.names.slice(); names[c] = v; const sel = new Set(x.sel); sel.add(c); return { ...x, names, sel, touched: true }; })} />
              ))}
            </div>
            <div className="xl-bar">
              <Segmented label="Bit depth" items={['24-bit', '32-bit']} index={bits === 24 ? 0 : 1} disabled={busy} onChange={(i) => setBits(i ? 32 : 24)} />
              {isApp && <Segmented label="Save to" items={['Desktop', 'SD card', 'Choose…']} index={DESTS.indexOf(dest)} disabled={busy} onChange={(i) => setDest(DESTS[i])} />}
              <div className="xl-status">
                <StatusLine status={status} n={n} need={need} free={free} />
              </div>
              {busy ? <Button label="Cancel" onPress={cancel} />
                : <Button label={isApp && dest !== 'custom' ? 'Export stems' : 'Export stems…'} variant="primary" strong
                    disabled={!n || !backend.canExport(cur)} onPress={doExport} />}
            </div>
          </Region>
        )}
      </Surface>

      {!isApp && (
        <footer className="xl-foot">
          <Text role="caption" tone="muted">Part of <a href="https://openflow.fm/">open[flow]</a>. Free and open source.</Text>
          <Text role="caption" tone="muted">Works in Chrome, Edge, Arc and Opera on desktop. Not affiliated with Behringer.</Text>
        </footer>
      )}

      {sheet === 'settings' && (
        <Sheet title="Settings" side="right" modal onClose={() => setSheet(null)}>
          <ThemeSettings />
        </Sheet>
      )}
      {sheet === 'how' && <How onClose={() => setSheet(null)} />}
    </div>
  );
}

function Channel({ c, on, name, level, disabled, onToggle, onName }: {
  c: number; on: boolean; name: string; level: number | null | undefined; disabled: boolean;
  onToggle(on: boolean): void; onName(v: string): void;
}) {
  const pct = level == null ? 0 : Math.max(2, Math.min(100, ((level + 80) / 80) * 100));
  const label = level === undefined ? '…' : level === null ? 'silent' : level < -120 ? '< -120' : `${level.toFixed(0)} dB`;
  return (
    <Surface layer={on ? 'raised' : 'ground'} border={on} className="xl-ch" data-on={on || undefined}>
      <div className="xl-ch-top">
        <Checkbox checked={on} disabled={disabled} onChange={onToggle} aria-label={`Export channel ${c + 1}`} size="small" />
        <Text role="label" tone={on ? 'accent' : 'muted'} tabular className="xl-ch-n">{c + 1}</Text>
        <input className="xl-ch-name" value={name} placeholder={`Ch ${c + 1}`} spellCheck={false} disabled={disabled}
          aria-label={`Name for channel ${c + 1}`} onChange={(e) => onName(e.target.value)} />
      </div>
      <div className="xl-meter" title="Peak, sampled across the recording">
        <span className="xl-meter-rail"><i style={{ width: `${pct}%` }} data-hot={level != null && level > -0.5 || undefined} /></span>
        <Text role="caption" tone="faint" tabular>{label}</Text>
      </div>
    </Surface>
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
          {isApp ? 'Cards with an X_LIVE folder show up here on their own. Or open any folder holding X-Live sessions.'
            : 'Choose the card itself, its X_LIVE folder, or a single session folder. Your browser will ask to let this page read it.'}
        </Text>
        <Stack direction="row" gap={2}>
          <Button label={isApp ? 'Open folder…' : 'Open SD card…'} variant="primary" disabled={!backend.canOpen} onPress={onOpen} />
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
  const soon = links !== null && !links.mac && !links.win;
  return (
    <Group name="Download" label={false} direction="row" gap={1} align="center">
      <Button label={soon ? 'Mac (soon)' : 'Mac'} variant="secondary" onPress={go(links?.mac)} tip="Download the desktop app for macOS" />
      <Button label={soon ? 'Windows (soon)' : 'Windows'} variant="secondary" onPress={go(links?.win)} tip="Download the desktop app for Windows" />
      <Button label="GitHub" variant="quiet" onPress={go(REPO)} />
    </Group>
  );
}

