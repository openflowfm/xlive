import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Fader, Knob, Popover, SearchField, StatusDot, Surface, Text } from '@satoramoto/zen';
import {
  BUILTINS, MAX_RETURNS, SLOTS, builtin, faderDb, letter, pairName, uid,
  type BuiltinId, type GroupState, type InsertState, type MasterState, type MixEngine, type ReturnState, type StripState,
} from './audio/mix';
import { plugins, type PluginInfo } from './audio/native';
import { hms } from './engine/core.js';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const signed = (v: number, d = 1) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;
/** Each return keeps one colour, on its send knobs and its strip. */
const HUES = [3, 4, 5, 1, 2] as const;
const hueOf = (r: number) => HUES[r % HUES.length];

/** Transport: play, where we are, a scrub bar with the session's markers. */
export function Transport({ engine, markers, duration }: { engine: MixEngine | null; markers: { seconds: number }[]; duration: number }) {
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  useEffect(() => {
    if (!engine) return;
    let raf = 0;
    const tick = () => { setT(engine.player.position()); setPlaying(engine.player.isPlaying); raf = requestAnimationFrame(tick); };
    tick();
    engine.player.onEnded = () => setPlaying(false);
    return () => cancelAnimationFrame(raf);
  }, [engine]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!engine || e.code !== 'Space' || (e.target as HTMLElement)?.closest('input,textarea,[contenteditable]')) return;
      e.preventDefault();
      if (engine.player.isPlaying) engine.player.pause(); else void engine.player.play();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [engine]);
  const shown = drag ?? t;
  return (
    <div className="xl-transport">
      <Button label={playing ? 'Pause' : 'Play'} variant="primary" strong disabled={!engine}
        onPress={() => (engine?.player.isPlaying ? engine.player.pause() : engine?.player.play())} tip="Space" />
      <Button label="⏮" size="icon" variant="quiet" name="Back to start" disabled={!engine} onPress={() => engine?.player.seek(0)} />
      <Text role="numeral" tabular className="xl-time">{hms(shown)}</Text>
      <div className="xl-scrub">
        <input type="range" min={0} max={duration} step={0.01} value={shown} aria-label="Position" disabled={!engine}
          onChange={(e) => setDrag(+e.target.value)}
          onPointerUp={(e) => { engine?.player.seek(+(e.target as HTMLInputElement).value); setDrag(null); }}
          onKeyUp={(e) => { engine?.player.seek(+(e.target as HTMLInputElement).value); setDrag(null); }} />
        {markers.map((m, i) => (
          <button key={i} type="button" className="xl-marker" style={{ left: `${(m.seconds / duration) * 100}%` }}
            title={`Marker ${i + 1} · ${hms(m.seconds)}`} onClick={() => engine?.player.seek(m.seconds)} />
        ))}
      </div>
      <Text role="caption" tone="muted" tabular>{hms(duration)}</Text>
    </div>
  );
}

function useMeters(engine: MixEngine | null) {
  const empty = { strips: [] as number[], returns: [] as number[], groups: [] as number[], master: 0 };
  const [m, setM] = useState(empty);
  useEffect(() => {
    if (!engine) return;
    // Peaks as meters read them: a dB scale from -60 to +6.
    const scale = (p: number) => (p <= 0.001 ? 0 : clamp((20 * Math.log10(p) + 60) / 66, 0, 1));
    const id = window.setInterval(() => {
      if (!engine.player.isPlaying) return setM(empty);
      const l = engine.levels();
      setM({ strips: l.strips.map(scale), returns: l.returns.map(scale), groups: (l.groups ?? []).map(scale), master: scale(l.master) });
    }, 60);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);
  return m;
}

/** A vertical meter beside the fader: segments from -60 to +6 dB, amber near 0, red over. */
function VU({ value, label }: { value: number; label: string }) {
  const SEG = 24;
  const lit = Math.round(value * SEG);
  return (
    <Surface as="span" material="well" className="xl-vu" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={1} aria-valuenow={+value.toFixed(2)}>
      {Array.from({ length: SEG }, (_, i) => {
        const n = SEG - 1 - i; // top segment first
        const zone = n >= SEG - 2 ? 'red' : n >= SEG - 5 ? 'amber' : 'green';
        return <i key={i} data-zone={zone} data-on={n < lit || undefined} />;
      })}
    </Surface>
  );
}

/** A knob over a numeric range, stepping by `step` per notch; a click resets a centred one. */
function K({ label, value, min, max, step, text, center, onChange, hue }: {
  label: string; value: number; min: number; max: number; step: number; text: string; center?: boolean; hue?: 1 | 2 | 3 | 4 | 5; onChange(v: number): void;
}) {
  return (
    <Knob label={label} value="" tip={`${label} ${text}`} name={`${label} ${text}`} fraction={(value - min) / (max - min)} origin={center ? 'center' : 'min'} hue={hue}
      onstep={(d) => onChange(clamp(Math.round((value + d * step) / step) * step, min, max))}
      onpress={() => center && onChange(0)} />
  );
}

const db = (v: number) => (v <= -36 ? 'Kill' : signed(v));

// ---------------------------------------------------------------- inserts

/** A built-in effect's own controls. `mix` shows where it blends (on a channel); a return is wet. */
function BuiltinKnobs({ ins, hue, mix, onParams }: { ins: InsertState; hue: 1 | 2 | 3 | 4 | 5; mix: boolean; onParams(p: Record<string, number>): void }) {
  const p = ins.params;
  const set = (k: string) => (v: number) => onParams({ ...p, [k]: v });
  return (
    <>
      {ins.plugin === 'reverb' && <>
        <K label="Dcy" value={p.decay ?? 2.2} min={0.2} max={8} step={0.1} hue={hue} text={`${(p.decay ?? 2.2).toFixed(1)}s`} onChange={set('decay')} />
        <K label="Tone" value={p.tone ?? 55} min={0} max={100} step={2} hue={hue} text={`${p.tone ?? 55}`} onChange={set('tone')} />
      </>}
      {ins.plugin === 'delay' && <>
        <K label="Time" value={p.time ?? 375} min={40} max={1500} step={5} hue={hue} text={`${p.time ?? 375}ms`} onChange={set('time')} />
        <K label="Fdbk" value={p.feedback ?? 30} min={0} max={90} step={2} hue={hue} text={`${p.feedback ?? 30}`} onChange={set('feedback')} />
        <K label="Tone" value={p.tone ?? 45} min={0} max={100} step={2} hue={hue} text={`${p.tone ?? 45}`} onChange={set('tone')} />
      </>}
      {mix && <K label="Mix" value={p.mix ?? 30} min={0} max={100} step={2} hue={hue} text={`${p.mix ?? 30}%`} onChange={set('mix')} />}
    </>
  );
}

type Pick = { kind: 'builtin'; id: BuiltinId } | { kind: 'plugin'; p: PluginInfo };

/** Everything that can go in a slot: the console's own effects, then this machine's plug-ins. */
function Picker({ native, onPick }: { native: boolean; onPick(p: Pick): void }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<PluginInfo[] | null>(native ? null : []);
  useEffect(() => { if (native) void plugins().then(setList); }, [native]);
  const f = q.trim().toLowerCase();
  const hit = (s: string) => !f || s.toLowerCase().includes(f);
  const groups = useMemo(() => {
    const g = new Map<string, PluginInfo[]>();
    for (const p of list ?? []) if (hit(`${p.vendor} ${p.name} ${p.kind}`)) { const v = p.vendor || 'Other'; g.set(v, [...(g.get(v) ?? []), p]); }
    return [...g.entries()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, f]);
  return (
    <div className="xl-pick">
      <SearchField label="Find a plug-in" placeholder="Find…" value={q} onInput={setQ} />
      <div className="xl-pick-list">
        <Text role="caption" tone="muted" className="xl-pick-head">Built in</Text>
        {(Object.keys(BUILTINS) as BuiltinId[]).filter((id) => hit(BUILTINS[id].name)).map((id) => (
          <button key={id} type="button" className="xl-pick-row" onClick={() => onPick({ kind: 'builtin', id })}>{BUILTINS[id].name}</button>
        ))}
        {native ? (list === null ? <Text role="caption" tone="muted">Looking for plug-ins…</Text> : groups.map(([vendor, ps]) => (
          <div key={vendor}>
            <Text role="caption" tone="muted" className="xl-pick-head">{vendor}</Text>
            {ps.map((p) => (
              <button key={p.kind + p.id} type="button" className="xl-pick-row" onClick={() => onPick({ kind: 'plugin', p })}>
                <span>{p.name}</span><span className="xl-pick-kind">{p.kind === 'au' ? 'AU' : 'VST3'}</span>
              </button>
            ))}
          </div>
        ))) : <Text role="caption" tone="muted" className="xl-pick-note">Audio Units and VST3 plug-ins load in the desktop app.</Text>}
        {native && list && !list.length && <Text role="caption" tone="muted" className="xl-pick-note">No plug-ins found in the standard folders.</Text>}
      </div>
    </div>
  );
}

/** One insert slot: its plug-in's name (or empty), and a panel with what you can do to it. */
function Slot({ engine, ins, index, onReturn, hue, failed, onSet, onRemove }: {
  engine: MixEngine; ins?: InsertState; index: number; onReturn: boolean; hue: 1 | 2 | 3 | 4 | 5; failed?: string;
  onSet(next: InsertState): void; onRemove(): void;
}) {
  const [open, setOpen] = useState<'menu' | 'pick' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const slot = String.fromCharCode(97 + index);
  const pick = (p: Pick) => {
    const next: InsertState = p.kind === 'builtin' ? builtin(p.id, onReturn)
      : { id: uid(), kind: p.p.kind, plugin: p.p.id, name: p.p.name, vendor: p.p.vendor, bypass: false, params: {} };
    onSet(next);
    setOpen(null);
    // A plug-in opens its editor as it goes in, like dropping one on a track in a DAW.
    if (next.kind !== 'builtin' && engine.openEditor) window.setTimeout(() => engine.openEditor?.(next.id).catch(() => {}), 150);
  };
  const edit = () => {
    if (!ins || ins.kind === 'builtin') return;
    setErr(null);
    engine.openEditor?.(ins.id).then(() => setOpen(null)).catch((e) => setErr(String(e)));
  };
  const label = ins ? ins.name : '';
  return (
    <span ref={anchor} className="xl-slot-wrap">
      <button type="button" className="xl-slot" data-empty={!ins || undefined} data-bypass={ins?.bypass || undefined} data-failed={failed ? true : undefined}
        data-plugin={ins && ins.kind !== 'builtin' ? true : undefined}
        title={ins ? `${slot.toUpperCase()}: ${ins.name}${ins.vendor ? ` · ${ins.vendor}` : ''}${ins.bypass ? ' (bypassed)' : ''}${failed ? ` — ${failed}` : ''}` : `Insert ${slot.toUpperCase()}: add an effect`}
        aria-label={ins ? `Insert ${slot}: ${ins.name}` : `Insert ${slot}: empty`}
        onClick={(e) => {
          if (ins && e.altKey) return onSet({ ...ins, bypass: !ins.bypass });
          if (ins && ins.kind !== 'builtin' && !failed && engine.native && !e.shiftKey) return edit();
          setOpen(ins ? 'menu' : 'pick');
        }}
        onContextMenu={(e) => { if (ins) { e.preventDefault(); setOpen('menu'); } }}>
        {label || '·'}
      </button>
      {open && (
        <Popover anchor={anchor} label={ins ? ins.name : 'Add an insert'} role="dialog" className="xl-panel xl-slot-panel" onDismiss={() => setOpen(null)}>
          {open === 'pick' || !ins ? <Picker native={engine.native} onPick={pick} /> : (
            <div className="xl-slot-menu">
              <Text role="label" weight="strong">{ins.name}</Text>
              {ins.vendor && <Text role="caption" tone="muted">{ins.vendor} · {ins.kind === 'au' ? 'Audio Unit' : 'VST3'}</Text>}
              {failed && <Text role="caption" tone="warning">{failed}</Text>}
              {!engine.native && ins.kind !== 'builtin' && <Text role="caption" tone="muted">Plays in the desktop app; passed through here.</Text>}
              {ins.kind === 'builtin' && (
                <div className="xl-slot-knobs"><BuiltinKnobs ins={ins} hue={hue} mix={!onReturn} onParams={(params) => onSet({ ...ins, params })} /></div>
              )}
              {err && <Text role="caption" tone="warning">{err}</Text>}
              <div className="xl-slot-actions">
                {ins.kind !== 'builtin' && engine.native && <Button label="Edit" variant="primary" disabled={!!failed} onPress={edit} />}
                <Button label={ins.bypass ? 'Turn on' : 'Bypass'} on={ins.bypass} onPress={() => onSet({ ...ins, bypass: !ins.bypass })} tip="⌥-click the slot" />
                <Button label="Replace…" variant="quiet" onPress={() => setOpen('pick')} />
                <Button label="Remove" variant="quiet" onPress={() => { onRemove(); setOpen(null); }} />
              </div>
            </div>
          )}
        </Popover>
      )}
    </span>
  );
}

/** A strip's insert slots, a to e: `rows` of them so every strip's controls line up. */
function Inserts({ engine, list, rows, onReturn, hue, onChange }: { engine: MixEngine; list: InsertState[]; rows: number; onReturn: boolean; hue: 1 | 2 | 3 | 4 | 5; onChange(next: InsertState[]): void }) {
  return (
    <div className="xl-sec xl-inserts" aria-label="Inserts">
      {Array.from({ length: rows }, (_, i) => {
        const ins = list[i];
        // Only the first empty slot takes a new insert; the ones after it stay blank.
        if (!ins && i > list.length) return <span key={i} className="xl-slot xl-slot-blank" />;
        return (
          <Slot key={ins?.id ?? `empty-${i}`} engine={engine} ins={ins} index={i} onReturn={onReturn} hue={hue} failed={ins ? engine.failed[ins.id] : undefined}
            onSet={(next) => { const l = list.slice(); l[i] = next; onChange(l); }}
            onRemove={() => onChange(list.filter((_, k) => k !== i))} />
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- strips

/** One input module, top to bottom as on a Tascam Model 16 (with Pro Tools' inserts on top): inserts, trim, EQ and the one-knob comp, sends, pan, mute/solo, the fader with its meter beside it, label. */
/** A group's bus, shown as a strip of its own: its name and the fold on the scribble strip. */
interface BusOf { g: GroupState; onName(name: string): void; onFold(): void }

function Strip({ engine, c, x, rows, returns, level, set, bus, selected, onSelect, pair }: {
  engine: MixEngine; c: number; x: StripState; rows: number; returns: ReturnState[]; level: number; set(p: Partial<StripState>): void;
  bus?: BusOf; selected?: boolean; onSelect?(e: React.MouseEvent): void;
  /** A linked stereo pair: its R channel, R's meter, R's name, and how to name both at once. */
  pair?: StereoPair;
}) {
  const nums = pair ? `${c + 1}${pair.r === c + 1 ? '–' : '+'}${pair.r + 1}` : `${c + 1}`;
  const who = bus ? `${bus.g.name || 'Group'} bus` : `channel ${nums}`;
  return (
    <Surface layer="raised" border className={bus ? 'xl-strip xl-strip-group' : 'xl-strip'} data-muted={x.mute || undefined} data-hue={bus?.g.hue}
      data-selected={selected || undefined} data-stereo={pair ? true : undefined}>
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn={false} hue={2} onChange={(inserts) => set({ inserts })} />
      <div className="xl-sec">
        <K label="Gain" value={x.trim} min={-24} max={24} step={0.5} center text={signed(x.trim)} onChange={(v) => set({ trim: v })} />
      </div>
      <div className="xl-sec" aria-label="EQ">
        <K label="Hi" value={x.high} min={-36} max={12} step={0.5} center hue={1} text={db(x.high)} onChange={(v) => set({ high: v })} />
        <K label="Mid" value={x.mid} min={-36} max={12} step={0.5} center hue={1} text={db(x.mid)} onChange={(v) => set({ mid: v })} />
        <K label="Lo" value={x.low} min={-36} max={12} step={0.5} center hue={1} text={db(x.low)} onChange={(v) => set({ low: v })} />
        <K label="Comp" value={x.comp} min={0} max={100} step={2} hue={2} text={x.comp ? `${x.comp}` : 'Off'} onChange={(v) => set({ comp: v })} />
      </div>
      {returns.length > 0 && (
        <div className="xl-sec" aria-label="Sends">
          {returns.map((r, i) => (
            <K key={i} label={letter(i)} value={x.sends[i] ?? 0} min={0} max={100} step={2} hue={hueOf(i)} text={`→ ${r.name || `Return ${letter(i)}`} ${x.sends[i] ?? 0}`}
              onChange={(v) => { const sends = x.sends.slice(); sends[i] = v; set({ sends }); }} />
          ))}
        </div>
      )}
      <div className="xl-sec xl-sec-pan">
        {pair ? <StereoKnobs x={x} set={set} /> : (
          <K label="Pan" value={x.pan} min={-100} max={100} step={2} center text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
        )}
      </div>
      <div className="xl-strip-ms">
        <Button label="M" size="icon" on={x.mute} pressed={x.mute} name={`Mute ${who}`} onPress={() => set({ mute: !x.mute })} />
        <Button label="S" size="icon" on={x.solo} pressed={x.solo} hue="t" name={`Solo ${who}`} onPress={() => set({ solo: !x.solo })} />
      </div>
      <div className="xl-strip-fader">
        <Fader name={`${bus ? who : x.name || `Channel ${c + 1}`} level`} value={faderDb(x.fader)} level={x.fader} meter={level} kind={bus ? 'group' : 'part'} fillHeight onlevel={(v) => set({ fader: v })} />
        <VU value={level} label={pair ? `Channel ${c + 1} (L) level` : `${who} level`} />
        {pair && <VU value={pair.level} label={`Channel ${pair.r + 1} (R) level`} />}
      </div>
      {bus ? (
        <Surface as="label" material="screen" className="xl-scribble" title="Name this group">
          <button type="button" className="xl-fold" aria-expanded={!bus.g.folded} title={bus.g.folded ? 'Show its channels' : 'Fold to the bus'} onClick={(e) => { e.preventDefault(); bus.onFold(); }}>
            {bus.g.folded ? '▸' : '▾'}
          </button>
          <input value={bus.g.name} placeholder="Group" spellCheck={false} aria-label="Group name" onChange={(e) => bus.onName(e.target.value)} />
        </Surface>
      ) : (
        <Surface as="label" material="screen" className="xl-scribble" title={pair ? 'Name this stereo pair' : 'Name this track'}>
          <button type="button" className="xl-chnum" aria-pressed={!!selected} title="Select (⇧ a range, ⌘ more); ⌘G groups the selection"
            onClick={(e) => { e.preventDefault(); onSelect?.(e); }}>{nums}</button>
          {pair ? (
            <input value={pairName(x.name, pair.name)} placeholder={`St ${nums}`} spellCheck={false} aria-label={`Name for stereo pair ${nums}`}
              onChange={(e) => pair.rename(e.target.value)} />
          ) : (
            <input value={x.name} placeholder={`Ch ${c + 1}`} spellCheck={false} aria-label={`Name for channel ${c + 1}`}
              onChange={(e) => set({ name: e.target.value })} />
          )}
        </Surface>
      )}
    </Surface>
  );
}

// ---------------------------------------------------------------- stereo pairs

/** A pair linked in the Channels view, as its L strip sees it. */
interface StereoPair { r: number; level: number; name: string; rename(name: string): void }

/** A stereo pair's balance (in place of pan: the far side fades) and its width. */
function StereoKnobs({ x, set }: { x: StripState; set(p: Partial<StripState>): void }) {
  const w = x.width ?? 100;
  return (
    <>
      <K label="Bal" value={x.pan} min={-100} max={100} step={2} center text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
      <K label="Width" value={w - 100} min={-100} max={100} step={5} center text={`${w}%`} onChange={(v) => set({ width: v + 100 })} />
    </>
  );
}

/**
 * The strips to show, in channel order: each channel with signal, a linked pair once at its L
 * channel's place (shown if either side has signal), and the pair's R nowhere else.
 */
function consoleStrips(live: number[], links: [number, number][]): { c: number; r?: number }[] {
  const right = new Map(links.map(([a, b]) => [a, b])), left = new Set(links.map(([, b]) => b));
  const at = new Set(live);
  for (const [a, b] of links) if (at.has(b)) at.add(a);
  return [...at].sort((a, b) => a - b).filter((c) => !left.has(c)).map((c) => ({ c, r: right.get(c) }));
}

/** A return track: its inserts, the first built-in's controls where an input has its EQ, then mute and a fader. */
function Return({ engine, r, x, rows, level, count, set, onRemove }: {
  engine: MixEngine; r: number; x: ReturnState; rows: number; level: number; count: number; set(p: Partial<ReturnState>): void; onRemove(): void;
}) {
  const hue = hueOf(r);
  const fx = x.inserts.find((i) => i.kind === 'builtin' && !i.bypass);
  const name = x.name || `Return ${letter(r)}`;
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-return" data-muted={x.mute || undefined} data-hue={hue}>
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn hue={hue} onChange={(inserts) => set({ inserts })} />
      <div className="xl-sec xl-sec-grow" aria-label={`${name} controls`}>
        {fx && <BuiltinKnobs ins={fx} hue={hue} mix={false} onParams={(params) => set({ inserts: x.inserts.map((i) => (i.id === fx.id ? { ...i, params } : i)) })} />}
      </div>
      <div className="xl-strip-ms">
        <Button label="M" size="icon" on={x.mute} pressed={x.mute} name={`Mute ${name}`} onPress={() => set({ mute: !x.mute })} />
        {count > 1 && <Button label="×" size="icon" variant="quiet" name={`Remove ${name}`} tip={`Remove ${name}`} onPress={onRemove} />}
      </div>
      <div className="xl-strip-fader">
        <Fader name={`${name} level`} value={faderDb(x.fader)} level={x.fader} meter={level} kind="group" fillHeight onlevel={(v) => set({ fader: v })} />
        <VU value={level} label={`${name} level`} />
      </div>
      <Surface as="label" material="screen" className="xl-scribble" title="Name this return">
        <Text role="caption">{letter(r)}</Text>
        <input value={x.name} placeholder={`Ret ${letter(r)}`} spellCheck={false} aria-label={`Name for return ${letter(r)}`} onChange={(e) => set({ name: e.target.value })} />
      </Surface>
    </Surface>
  );
}

function Master({ m, rows, level, set }: { m: MasterState; rows: number; level: number; set(p: Partial<MasterState>): void }) {
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-master">
      <div className="xl-sec xl-inserts" aria-hidden>{Array.from({ length: rows }, (_, i) => <span key={i} className="xl-slot xl-slot-blank" />)}</div>
      <div className="xl-sec xl-sec-grow">
        <StatusDot hue={level > 0.97 ? 'd' : level > 0.01 ? 'ok' : 't'} glow={level > 0.01} name="Signal" />
      </div>
      <div className="xl-strip-fader">
        <Fader name="Master level" value={faderDb(m.fader)} level={m.fader} meter={level} kind="master" fillHeight onlevel={(v) => set({ fader: v })} />
        <VU value={level} label="Master level" />
      </div>
      <Surface as="span" material="screen" className="xl-scribble"><Text role="caption">L+R</Text><Text role="label">Master</Text></Surface>
    </Surface>
  );
}

/** The console: an input module for every channel with signal, the return tracks, and the master. */
export function ConsoleView({ engine, live, onChange, onName }: { engine: MixEngine; live: number[]; onChange(): void; onName(c: number, name: string): void }) {
  const [, bump] = useState(0);
  useEffect(() => { engine.onUpdate = () => bump((n) => n + 1); return () => { engine.onUpdate = undefined; }; }, [engine]);
  const meters = useMeters(engine);
  const changed = () => { bump((n) => n + 1); onChange(); };
  const set = (c: number) => (p: Partial<StripState>) => { engine.set(c, p); if ('name' in p) onName(c, p.name ?? ''); changed(); };
  const setR = (r: number) => (p: Partial<ReturnState>) => { engine.setReturn(r, p); changed(); };
  const setM = (p: Partial<MasterState>) => { engine.setMaster(p); changed(); };
  const setG = (g: number) => (p: Parameters<MixEngine['setGroup']>[1]) => { engine.setGroup(g, p); changed(); };

  // Selecting channels to group them: click a channel number, ⇧ for a range, ⌘ to add one.
  const [sel, setSel] = useState<number[]>([]);
  const anchor = useRef<number | null>(null);
  const select = (c: number, e: React.MouseEvent) => {
    if (e.shiftKey && anchor.current !== null) {
      const [a, b] = [live.indexOf(anchor.current), live.indexOf(c)].sort((x, y) => x - y);
      setSel(live.slice(a, b + 1));
    } else if (e.metaKey || e.ctrlKey) setSel((s) => (s.includes(c) ? s.filter((x) => x !== c) : [...s, c]));
    else setSel((s) => (s.length === 1 && s[0] === c ? [] : [c]));
    anchor.current = c;
  };
  const groupSel = () => { if (!sel.length) return; engine.group(sel); setSel([]); changed(); };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input,textarea,[contenteditable]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'g' && sel.length) { e.preventDefault(); groupSel(); }
      if (e.key === 'Escape') setSel([]);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  // One more slot than the fullest strip has, so there's always somewhere to add one.
  const used = Math.max(0, ...live.map((c) => engine.strips[c].inserts.length), ...engine.returns.map((r) => r.inserts.length), ...engine.groups.map((g) => g.bus.inserts.length));
  // A linked pair is one strip at its L channel's place; its R has none (see consoleStrips).
  const order = consoleStrips(live, engine.links);
  const rightOf = new Map(order.filter((u) => u.r !== undefined).map((u) => [u.c, u.r!]));
  const hiddenR = new Set(engine.links.map(([, b]) => b));
  // A pair's name is its two channels' names: "Keys" names them "Keys L" and "Keys R".
  const renamePair = (a: number, b: number) => (v: string) => {
    const t = v.trim(), l = t ? `${t} L` : '', r = t ? `${t} R` : '';
    engine.set(a, { name: l }); engine.set(b, { name: r }); onName(a, l); onName(b, r); changed();
  };
  const rows = clamp(used + 1, 1, SLOTS);
  const strip = (c: number) => {
    const r = rightOf.get(c);
    return (
      <Strip key={c} engine={engine} c={c} x={engine.strips[c]} rows={rows} returns={engine.returns} level={meters.strips[c] ?? 0} set={set(c)}
        selected={sel.includes(c)} onSelect={(e) => select(c, e)}
        pair={r === undefined ? undefined : { r, level: meters.strips[r] ?? 0, name: engine.strips[r].name, rename: renamePair(c, r) }} />
    );
  };

  // Strips in channel order; a group stands where its first member would, its bus first, then its
  // members under one coloured bar (or the bus alone when folded), as in Ableton.
  const groupOf = new Map<number, number>();
  engine.groups.forEach((g, i) => g.members.forEach((c) => { if (!groupOf.has(c)) groupOf.set(c, i); }));
  const shown = new Set<number>();
  const blocks: React.ReactNode[] = [];
  for (const { c } of order) {
    const gi = groupOf.get(c);
    if (gi === undefined) { blocks.push(strip(c)); continue; }
    if (shown.has(gi)) continue;
    shown.add(gi);
    const g = engine.groups[gi], members = g.members.filter((m) => order.some((u) => u.c === m) && !hiddenR.has(m));
    blocks.push(
      <div key={g.id} className="xl-group" data-hue={g.hue} data-folded={g.folded || undefined} role="group" aria-label={`${g.name || 'Group'}, ${members.length} channels`}>
        <div className="xl-group-bar">
          <button type="button" className="xl-group-name" aria-expanded={!g.folded} onClick={() => setG(gi)({ folded: !g.folded })}
            title={g.folded ? 'Show its channels' : 'Fold to the bus'}>{g.folded ? '▸' : '▾'} {g.name || 'Group'}</button>
          {!g.folded && <span className="xl-group-count">{members.length} ch</span>}
          <button type="button" className="xl-group-x" title="Ungroup (the channels stay as they are)" aria-label={`Ungroup ${g.name}`}
            onClick={() => { engine.ungroup(gi); changed(); }}>×</button>
        </div>
        <div className="xl-group-strips">
          <Strip engine={engine} c={-1} x={g.bus} rows={rows} returns={engine.returns} level={meters.groups[gi] ?? 0}
            set={(p) => setG(gi)({ bus: p })}
            bus={{ g, onName: (name) => setG(gi)({ name }), onFold: () => setG(gi)({ folded: !g.folded }) }} />
          {!g.folded && members.map(strip)}
        </div>
      </div>,
    );
  }

  return (
    <div className="xl-console" data-grouped={engine.groups.length ? true : undefined}>
      <div className="xl-strips">{blocks}</div>
      {sel.length > 0 && (
        <Surface layer="float" border className="xl-selbar" role="toolbar" aria-label="Selected channels">
          <Text role="caption" tone="secondary">{sel.length} selected</Text>
          <Button label={`Group ${sel.length}`} variant="primary" onPress={groupSel} tip="⌘G" />
          <Button label="Clear" variant="quiet" onPress={() => setSel([])} tip="Esc" />
        </Surface>
      )}
      <div className="xl-bus">
        {engine.returns.map((x, r) => (
          <Return key={r} engine={engine} r={r} x={x} rows={rows} level={meters.returns[r] ?? 0} count={engine.returns.length} set={setR(r)}
            onRemove={() => { engine.removeReturn(r); changed(); }} />
        ))}
        {engine.returns.length < MAX_RETURNS && (
          <button type="button" className="xl-add-return" title="Add a return track" aria-label="Add a return track" onClick={() => { engine.addReturn(); changed(); }}>+</button>
        )}
        <Master m={engine.masterState} rows={rows} level={meters.master} set={setM} />
      </div>
    </div>
  );
}
