import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Fader, Knob, Popover, SearchField, Surface, Text } from '@satoramoto/zen';
import {
  BUILTINS, MAX_RETURNS, SLOTS, builtin, faderDb, letter, pairName, uid,
  type BuiltinId, type GroupState, type InsertState, type MasterState, type MixEngine, type ReturnState, type StripState,
} from './audio/mix';
import { plugins, type PluginInfo } from './audio/native';
import { hms } from './engine/core.js';
import './knobs.css';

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

interface Meter {
  strips: number[]; returns: number[]; groups: number[]; master: number;
  /** Gain reduction in dB, per channel and group bus, and the master's. */
  gr: number[]; groupGr: number[]; masterGr: number;
  /** EQ bands' engagement (LF, MF, HF), 0–1, per channel and group bus (none from the browser). */
  eq: [number, number, number][]; groupEq: [number, number, number][];
  /** The master's sides on the meter scale, their RMS (linear) for the VUs, and LUFS. */
  lr: [number, number]; vu: [number, number]; lufs: number;
}
const EMPTY: Meter = { strips: [], returns: [], groups: [], master: 0, gr: [], groupGr: [], masterGr: 0, eq: [], groupEq: [], lr: [0, 0], vu: [0, 0], lufs: -70 };

function useMeters(engine: MixEngine | null) {
  const [m, setM] = useState(EMPTY);
  useEffect(() => {
    if (!engine) return;
    // Peaks as meters read them: a dB scale from -60 to +6.
    const scale = (p: number) => (p <= 0.001 ? 0 : clamp((20 * Math.log10(p) + 60) / 66, 0, 1));
    const id = window.setInterval(() => {
      if (!engine.player.isPlaying) return setM(EMPTY);
      const l = engine.levels();
      setM({
        strips: l.strips.map(scale), returns: l.returns.map(scale), groups: (l.groups ?? []).map(scale), master: scale(l.master),
        gr: l.gr ?? [], groupGr: l.groupGr ?? [], masterGr: l.masterGr ?? 0, eq: l.eq ?? [], groupEq: l.groupEq ?? [],
        lr: [scale(l.lr?.[0] ?? l.master), scale(l.lr?.[1] ?? l.master)], vu: l.vu ?? [0, 0], lufs: l.lufs ?? -70,
      });
    }, 60);
    return () => window.clearInterval(id);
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

type Hue = 1 | 2 | 3 | 4 | 5;

/** A knob over a numeric range, stepping by `step` per notch; a click resets a centred one. */
function K({ label, value, min, max, step, text, center, onChange, hue, size = 'md', glow }: {
  label: string; value: number; min: number; max: number; step: number; text: string; center?: boolean; hue?: Hue; onChange(v: number): void;
  /** lg the main controls (gain, comp, EQ gains), md most, sm a band's frequency, xs its Q. */
  size?: 'lg' | 'md' | 'sm' | 'xs';
  /** How hard this control is working right now, 0–1: a ring and a soft glow (Serum/Massive-style). */
  glow?: number;
}) {
  const g = glow === undefined ? undefined : clamp(glow, 0, 1);
  return (
    <span className="xl-k" data-size={size} data-hue={hue} data-glow={g === undefined ? undefined : true}
      style={g === undefined ? undefined : ({ '--xl-glow': g.toFixed(3) } as React.CSSProperties)}>
      <Knob label={label} value="" tip={`${label} ${text}`} name={`${label} ${text}`} fraction={(value - min) / (max - min)} origin={center ? 'center' : 'min'} hue={hue}
        onstep={(d) => onChange(clamp(Math.round((value + d * step) / step) * step, min, max))}
        onpress={() => center && onChange(0)} />
    </span>
  );
}

const fmtHz = (f: number) => (f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz` : `${Math.round(f)} Hz`);

/** A frequency knob: log travel, so every octave is the same turn. */
function KF({ label, hz, lo, hi, onChange, hue, size = 'sm', glow }: { label: string; hz: number; lo: number; hi: number; onChange(hz: number): void; hue?: Hue; size?: 'md' | 'sm'; glow?: number }) {
  const round = (f: number) => (f >= 1000 ? Math.round(f / 10) * 10 : Math.round(f));
  return (
    <K label={label} value={Math.log2(clamp(hz, lo, hi))} min={Math.log2(lo)} max={Math.log2(hi)} step={1 / 12} hue={hue} size={size} glow={glow} text={fmtHz(hz)}
      onChange={(x) => onChange(round(2 ** x))} />
  );
}

/** A key, as the console prints them: a small hardware button whose cap lights when it's in.
 *  (zen's LampButton carries a lamp beside its label, too wide for a strip's columns.) */
type KeyHue = 'amber' | 'green' | 'red';
function Key({ label, on, onToggle, hue = 'amber', tip, wide }: { label: string; on: boolean; onToggle(on: boolean): void; hue?: KeyHue; tip?: string; wide?: boolean }) {
  return (
    <button type="button" className="xl-key" data-hue={hue} data-wide={wide || undefined} aria-pressed={on} title={tip ?? label} aria-label={tip ?? label}
      onClick={() => onToggle(!on)}>{label}</button>
  );
}

/** Gain reduction as a ladder of LEDs, 1 to 15 dB. */
function GR({ db, label = 'GR' }: { db: number; label?: string }) {
  const steps = [15, 10, 6, 4, 2, 1];
  return (
    <span className="xl-gr" role="meter" aria-label={`Gain reduction ${db.toFixed(1)} dB`} aria-valuenow={+db.toFixed(1)}>
      {steps.map((s) => <i key={s} data-on={db >= s || undefined} data-hot={s >= 10 || undefined} />)}
      <b>{label}</b>
    </span>
  );
}

/** A strip section's header: its printed name and its IN key, as on the master's sections,
 *  so the EQ and the compressor each switch in and out for an A/B without a row of their own. */
function SecHead({ name, on, onToggle, tip }: { name: string; on: boolean; onToggle(on: boolean): void; tip: string }) {
  return (
    <div className="xl-sechead" data-off={!on || undefined}>
      <span>{name}</span>
      <Key label="IN" on={on} onToggle={onToggle} tip={tip} />
    </div>
  );
}

/** One band of a strip, between printed lines, its name at the right edge (88R style). */
function Band({ name, children, className, off }: { name?: string; children: React.ReactNode; className?: string; off?: boolean }) {
  return <div className={`xl-band${className ? ` ${className}` : ''}`} data-band={name} data-off={off || undefined}>{children}</div>;
}

const db = (v: number) => `${signed(v)} dB`;

// ---------------------------------------------------------------- inserts

/** A built-in effect's own controls. `mix` shows where it blends (on a channel); a return is wet. */
function BuiltinKnobs({ ins, hue, mix, onParams }: { ins: InsertState; hue: Hue; mix: boolean; onParams(p: Record<string, number>): void }) {
  const p = ins.params;
  const set = (k: string) => (v: number) => onParams({ ...p, [k]: v });
  const flag = (k: string) => (on: boolean) => onParams({ ...p, [k]: on ? 1 : 0 });
  return (
    <>
      {ins.plugin === 'reverb' && <>
        <Band className="xl-band-fx">
          <K label="Decay" value={p.decay ?? 2.2} min={0.2} max={8} step={0.1} hue={hue} size="lg" text={`${(p.decay ?? 2.2).toFixed(1)} s`} onChange={set('decay')} />
          <K label="Size" value={p.size ?? 100} min={50} max={150} step={2} hue={hue} size="sm" text={`${p.size ?? 100}%`} onChange={set('size')} />
        </Band>
        <Band className="xl-band-fx">
          <K label="Pre" value={p.pre ?? 0} min={0} max={200} step={2} hue={hue} size="sm" text={`${p.pre ?? 0} ms`} onChange={set('pre')} />
          <K label="Damp" value={p.tone ?? 55} min={0} max={100} step={2} hue={hue} size="sm" text={`${p.tone ?? 55}`} onChange={set('tone')} />
        </Band>
        <div className="xl-keys-row"><Key label="FREEZE" on={(p.freeze ?? 0) > 0.5} onToggle={flag('freeze')} tip="Freeze: hold the tail, let nothing new in" /></div>
      </>}
      {ins.plugin === 'delay' && <>
        <Band className="xl-band-fx">
          <K label="Time" value={p.time ?? 375} min={40} max={1500} step={5} hue={hue} size="lg" text={`${p.time ?? 375} ms`} onChange={set('time')} />
          <Key label="PING" on={(p.ping ?? 0) > 0.5} onToggle={flag('ping')} tip="Ping-pong: repeats cross from side to side" />
        </Band>
        <Band className="xl-band-fx">
          <K label="Fdbk" value={p.feedback ?? 30} min={0} max={90} step={2} hue={hue} size="sm" text={`${p.feedback ?? 30}%`} onChange={set('feedback')} />
          <K label="Tone" value={p.tone ?? 45} min={0} max={100} step={2} hue={hue} size="sm" text={`${p.tone ?? 45}`} onChange={set('tone')} />
        </Band>
        <div className="xl-keys-row"><Key label="FREEZE" on={(p.freeze ?? 0) > 0.5} onToggle={flag('freeze')} tip="Freeze: the repeats go round for good" /></div>
      </>}
      {mix && <K label="Mix" value={p.mix ?? 30} min={0} max={100} step={2} hue={hue} text={`${p.mix ?? 30}%`} onChange={set('mix')} />}
    </>
  );
}

/** What a return's display says: its effect and the setting that matters most. */
function fxReadout(ins?: InsertState): [string, string] {
  if (!ins) return ['—', 'no effect'];
  const p = ins.params ?? {};
  if (ins.kind === 'builtin' && ins.plugin === 'delay') return [(p.ping ?? 0) > 0.5 ? 'PING' : 'DELAY', `${p.time ?? 375} ms · ${p.feedback ?? 30}%`];
  if (ins.kind === 'builtin' && ins.plugin === 'reverb') return [(p.freeze ?? 0) > 0.5 ? 'FREEZE' : 'HALL', `${(p.decay ?? 2.2).toFixed(1)} s · ${p.pre ?? 0} ms`];
  return [ins.name.toUpperCase().slice(0, 10), ins.vendor || (ins.kind === 'au' ? 'Audio Unit' : 'VST3')];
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
  engine: MixEngine; ins?: InsertState; index: number; onReturn: boolean; hue: Hue; failed?: string;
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
function Inserts({ engine, list, rows, onReturn, hue, onChange }: { engine: MixEngine; list: InsertState[]; rows: number; onReturn: boolean; hue: Hue; onChange(next: InsertState[]): void }) {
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

/** A group's bus, shown as a strip of its own: its name and the fold on the scribble strip. */
interface BusOf { g: GroupState; onName(name: string): void; onFold(): void }

/**
 * One input module after a Neve 88R: two staggered columns of knobs between printed band lines
 * (IN; DYN and EQ, each under a header with its IN key; SEND), then pan; under the split mute and
 * solo, a fader with its meter, and the scribble strip. Pro Tools' insert slots sit on top.
 */
function Strip({ engine, c, x, rows, returns, level, gr, eq, set, bus, selected, onSelect, pair }: {
  engine: MixEngine; c: number; x: StripState; rows: number; returns: ReturnState[]; level: number; gr: number; set(p: Partial<StripState>): void;
  /** How hard each EQ band is working (LF, MF, HF), from the engine; absent, it's judged from the gain and the level. */
  eq?: [number, number, number];
  bus?: BusOf; selected?: boolean; onSelect?(e: React.MouseEvent): void;
  /** A linked stereo pair: its R channel, R's meter, R's name, and how to name both at once. */
  pair?: StereoPair;
}) {
  const nums = pair ? `${c + 1}${pair.r === c + 1 ? '–' : '+'}${pair.r + 1}` : `${c + 1}`;
  const who = bus ? `${bus.g.name || 'Group'} bus` : `channel ${nums}`;
  const eqOn = x.eqOn ?? true, compOn = x.compOn ?? true;
  // The knobs' glow: each band by how far it moves the level, the comp by its gain reduction,
  // the gain and sends by the signal through them.
  const live = level > 0.02 ? 1 : 0;
  const band = (i: 0 | 1 | 2, gain: number) => (!eqOn ? 0 : eq ? eq[i] : (Math.abs(gain) / 12) * live);
  const [gLf, gMf, gHf] = [band(0, x.low), band(1, x.mid), band(2, x.high)];
  return (
    <Surface layer="raised" border className={bus ? 'xl-strip xl-strip-group' : 'xl-strip'} data-muted={x.mute || undefined} data-hue={bus?.g.hue}
      data-selected={selected || undefined} data-stereo={pair ? true : undefined}>
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn={false} hue={2} onChange={(inserts) => set({ inserts })} />
      <div className="xl-knobs">
        <Band name="IN">
          <span className="xl-col">
            <K label="Gain" value={x.trim} min={-24} max={24} step={0.5} center hue={5} size="lg" glow={level * 0.8} text={`${signed(x.trim)} dB`} onChange={(v) => set({ trim: v })} />
            <i className="xl-led" data-on={level > 0.02 || undefined} data-hot={level > 0.97 || undefined} title="Signal" />
          </span>
          <span className="xl-col xl-keys">
            <Key label="LO CUT" on={!!x.locut} onToggle={(on) => set({ locut: on })} tip="Low cut, 80 Hz" />
            <Key label="Ø" on={!!x.phase} onToggle={(on) => set({ phase: on })} tip="Polarity" />
          </span>
        </Band>
        <SecHead name="Dyn" on={compOn} onToggle={(on) => set({ compOn: on })} tip={`Compressor in (${who})`} />
        <Band className="xl-band-dyn" off={!compOn}>
          <GR db={compOn ? gr : 0} />
          <K label="Comp" value={x.comp} min={0} max={100} step={2} hue={3} size="lg" glow={compOn ? gr / 12 : 0} text={x.comp ? `${x.comp}${compOn ? '' : ' (out)'}` : 'off'} onChange={(v) => set({ comp: v })} />
        </Band>
        <SecHead name="EQ" on={eqOn} onToggle={(on) => set({ eqOn: on })} tip={`EQ in (${who})`} />
        <Band name="HF" className="xl-eqband" off={!eqOn}>
          <K label="Gain" value={x.high} min={-18} max={18} step={0.5} center hue={1} size="lg" glow={gHf} text={db(x.high)} onChange={(v) => set({ high: v })} />
          <KF label="kHz" hz={x.hfFreq ?? 8000} lo={1500} hi={18000} hue={1} glow={gHf * 0.6} onChange={(v) => set({ hfFreq: v })} />
        </Band>
        <Band name="MF" className="xl-eqband" off={!eqOn}>
          <K label="Gain" value={x.mid} min={-18} max={18} step={0.5} center hue={1} size="lg" glow={gMf} text={db(x.mid)} onChange={(v) => set({ mid: v })} />
          <span className="xl-col">
            <KF label="kHz" hz={x.mfFreq ?? 1200} lo={200} hi={8000} hue={1} glow={gMf * 0.6} onChange={(v) => set({ mfFreq: v })} />
            <K label="Q" value={x.mfQ ?? 0.7} min={0.3} max={4} step={0.1} hue={1} size="xs" text={`${(x.mfQ ?? 0.7).toFixed(1)}`} onChange={(v) => set({ mfQ: v })} />
          </span>
        </Band>
        <Band name="LF" className="xl-eqband" off={!eqOn}>
          <K label="Gain" value={x.low} min={-18} max={18} step={0.5} center hue={1} size="lg" glow={gLf} text={db(x.low)} onChange={(v) => set({ low: v })} />
          <KF label="Hz" hz={x.lfFreq ?? 100} lo={30} hi={450} hue={1} glow={gLf * 0.6} onChange={(v) => set({ lfFreq: v })} />
        </Band>
        {returns.length > 0 && (
          <Band name="SEND" className="xl-sends">
            {returns.map((r, i) => (
              <K key={i} label={(r.name || letter(i)).slice(0, 4)} value={x.sends[i] ?? 0} min={0} max={100} step={2} hue={hueOf(i)} size="md" glow={level * ((x.sends[i] ?? 0) / 100)} text={`→ ${r.name || `Return ${letter(i)}`} ${x.sends[i] ?? 0}`}
                onChange={(v) => { const sends = x.sends.slice(); sends[i] = v; set({ sends }); }} />
            ))}
          </Band>
        )}
        <Band className="xl-band-pan">
          {pair ? <StereoKnobs x={x} set={set} /> : (
            <K label={bus ? 'Bal' : 'Pan'} value={x.pan} min={-100} max={100} step={2} center size="md" text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
          )}
        </Band>
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys">
          <div className="xl-strip-ms">
            <Key label="MUTE" on={x.mute} tip={`Mute ${who}`} onToggle={(on) => set({ mute: on })} />
            <Key label="SOLO" on={x.solo} hue="green" tip={`Solo ${who}`} onToggle={(on) => set({ solo: on })} />
          </div>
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
      </div>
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

/** A return track: its inserts, a display naming its effect, the effect's own controls, its
 *  shelves and balance filling the height an input's knobs take; then mute and a fader. */
function Return({ engine, r, x, rows, level, count, set, onRemove }: {
  engine: MixEngine; r: number; x: ReturnState; rows: number; level: number; count: number; set(p: Partial<ReturnState>): void; onRemove(): void;
}) {
  const hue = hueOf(r);
  const fx = x.inserts.find((i) => i.kind === 'builtin' && !i.bypass);
  const first = fx ?? x.inserts.find((i) => !i.bypass);
  const name = x.name || `Return ${letter(r)}`;
  const [big, small] = fxReadout(first);
  const bal = x.bal ?? 0;
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-return" data-muted={x.mute || undefined} data-hue={hue}>
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn hue={hue} onChange={(inserts) => set({ inserts })} />
      <div className="xl-knobs">
        <Surface material="screen" className="xl-lcd-fx" aria-label={`${name}: ${big}, ${small}`}><b>{big}</b><span>{small}</span></Surface>
        {fx && <BuiltinKnobs ins={fx} hue={hue} mix={false} onParams={(params) => set({ inserts: x.inserts.map((i) => (i.id === fx.id ? { ...i, params } : i)) })} />}
        <Band name="EQ" className="xl-eqband">
          <K label="HF" value={x.hf ?? 0} min={-18} max={18} step={0.5} center hue={1} size="md" text={db(x.hf ?? 0)} onChange={(v) => set({ hf: v })} />
          <K label="LF" value={x.lf ?? 0} min={-18} max={18} step={0.5} center hue={1} size="md" text={db(x.lf ?? 0)} onChange={(v) => set({ lf: v })} />
        </Band>
        <Band className="xl-band-pan">
          <K label="Bal" value={bal} min={-100} max={100} step={2} center size="md" text={bal === 0 ? 'C' : bal < 0 ? `L${-bal}` : `R${bal}`} onChange={(v) => set({ bal: v })} />
        </Band>
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys">
          <div className="xl-strip-ms">
            <Key label="MUTE" on={x.mute} tip={`Mute ${name}`} onToggle={(on) => set({ mute: on })} />
            {count > 1 && <Button label="×" size="icon" variant="quiet" name={`Remove ${name}`} tip={`Remove ${name}`} onPress={onRemove} />}
          </div>
        </div>
        <div className="xl-strip-fader">
          <Fader name={`${name} level`} value={faderDb(x.fader)} level={x.fader} meter={level} kind="group" fillHeight onlevel={(v) => set({ fader: v })} />
          <VU value={level} label={`${name} level`} />
        </div>
        <Surface as="label" material="screen" className="xl-scribble" title="Name this return">
          <Text role="caption">{letter(r)}</Text>
          <input value={x.name} placeholder={`Ret ${letter(r)}`} spellCheck={false} aria-label={`Name for return ${letter(r)}`} onChange={(e) => set({ name: e.target.value })} />
        </Surface>
      </div>
    </Surface>
  );
}

/** An analog VU: a needle over a printed scale, -20 to +3 VU with 0 VU at -18 dBFS RMS. */
function NeedleVU({ rms, label }: { rms: number; label: string }) {
  const dbfs = rms > 1e-6 ? 20 * Math.log10(rms) : -80;
  const vu = clamp(dbfs + 18, -20, 3);
  // The printed scale follows voltage, so the bottom is squeezed and 0 VU sits far right, as on a real one.
  const t = (v: number) => clamp((10 ** (v / 20) - 0.1) / (10 ** (3 / 20) - 0.1), 0, 1);
  const deg = (v: number) => -48 + 96 * t(v);
  const at = (v: number, r: number) => { const a = (deg(v) * Math.PI) / 180; return [50 + r * Math.sin(a), 58 - r * Math.cos(a)]; };
  return (
    <Surface material="screen" className="xl-needle" role="meter" aria-label={label} aria-valuenow={+vu.toFixed(1)} aria-valuemin={-20} aria-valuemax={3}>
      <svg viewBox="0 0 100 62" aria-hidden>
        {[-20, -10, -7, -5, -3, -1, 0, 1, 2, 3].map((v) => {
          const [x1, y1] = at(v, 40), [x2, y2] = at(v, v === 0 || v === -20 || v === 3 ? 48 : 45);
          return <line key={v} x1={x1} y1={y1} x2={x2} y2={y2} className={v > 0 ? 'xl-needle-red' : 'xl-needle-tick'} />;
        })}
        <text x="50" y="44" className="xl-needle-vu">VU</text>
        <line x1="50" y1="58" x2="50" y2="12" className="xl-needle-hand" style={{ transform: `rotate(${deg(vu)}deg)`, transformOrigin: '50px 58px' }} />
      </svg>
    </Surface>
  );
}

/** A master section: its printed name, its IN key, its controls. */
function Section({ name, on, onToggle, children }: { name: string; on: boolean; onToggle(on: boolean): void; children: React.ReactNode }) {
  return (
    <section className="xl-msec" data-off={!on || undefined} aria-label={name}>
      <header><span>{name}</span><Key label="IN" on={on} tip={`${name} in`} onToggle={onToggle} /></header>
      <div className="xl-msec-body">{children}</div>
    </section>
  );
}

/** The master: a mastering chain top to bottom (input and drive, EQ, bus compressor, stereo
 *  image, limiter and output) under the VU pair, then the main fader with both sides metered. */
function Master({ m, rows, meters, set }: { m: MasterState; rows: number; meters: Meter; set(p: Partial<MasterState>): void }) {
  const gain = (k: 'trim' | 'low' | 'mid' | 'air' | 'out', label: string, hue?: Hue) =>
    <K label={label} value={m[k]} min={-12} max={12} step={0.5} center hue={hue} size="md" text={db(m[k])} onChange={(v) => set({ [k]: v })} />;
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-master">
      <div className="xl-sec xl-inserts" aria-hidden>{Array.from({ length: rows }, (_, i) => <span key={i} className="xl-slot xl-slot-blank" />)}</div>
      <div className="xl-knobs">
        <div className="xl-vus"><NeedleVU rms={meters.vu[0]} label="Left VU" /><NeedleVU rms={meters.vu[1]} label="Right VU" /></div>
        <Section name="Input · Drive" on={m.inOn} onToggle={(on) => set({ inOn: on })}>
          {gain('trim', 'Trim')}
          <KF label="HPF" hz={m.hpf} lo={20} hi={300} size="md" onChange={(v) => set({ hpf: v })} />
          <K label="Drive" value={m.drive} min={0} max={100} step={2} hue={4} size="md" text={`${m.drive}`} onChange={(v) => set({ drive: v })} />
        </Section>
        <Section name="Master EQ" on={m.eqOn} onToggle={(on) => set({ eqOn: on })}>
          <KF label="Hz" hz={m.lowF} lo={30} hi={300} hue={1} onChange={(v) => set({ lowF: v })} />
          <KF label="kHz" hz={m.midF} lo={300} hi={6000} hue={1} onChange={(v) => set({ midF: v })} />
          <KF label="kHz" hz={m.airF} lo={6000} hi={20000} hue={1} onChange={(v) => set({ airF: v })} />
          {gain('low', 'Low', 1)}{gain('mid', 'Mid', 1)}{gain('air', 'Air', 1)}
        </Section>
        <Section name="Bus comp" on={m.compOn} onToggle={(on) => set({ compOn: on })}>
          <K label="Thresh" value={m.thresh} min={-40} max={0} step={0.5} hue={3} size="md" text={`${m.thresh} dB`} onChange={(v) => set({ thresh: v })} />
          <K label="Ratio" value={m.ratio} min={1} max={10} step={0.5} hue={3} size="md" text={`${m.ratio}:1`} onChange={(v) => set({ ratio: v })} />
          <K label="Attack" value={m.attack} min={0.5} max={100} step={0.5} hue={3} size="md" text={`${m.attack} ms`} onChange={(v) => set({ attack: v })} />
          <K label="Release" value={m.release} min={50} max={1200} step={10} hue={3} size="md" text={`${m.release} ms`} onChange={(v) => set({ release: v })} />
          <K label="Makeup" value={m.makeup} min={0} max={20} step={0.5} hue={3} size="md" text={`+${m.makeup} dB`} onChange={(v) => set({ makeup: v })} />
          <span className="xl-gr-wide"><GR db={meters.masterGr} label="GR" /></span>
        </Section>
        <Section name="Stereo image" on={m.imageOn} onToggle={(on) => set({ imageOn: on })}>
          <K label="Width" value={m.width - 100} min={-100} max={100} step={5} center hue={2} size="md" text={`${m.width}%`} onChange={(v) => set({ width: v + 100 })} />
          <Key label="MONO" on={m.mono} onToggle={(on) => set({ mono: on })} tip="Sum the mix to mono" />
        </Section>
        <Section name="Limit · Out" on={m.limitOn} onToggle={(on) => set({ limitOn: on })}>
          <K label="Ceiling" value={m.ceiling} min={-6} max={0} step={0.1} hue={5} size="md" text={`${m.ceiling.toFixed(1)} dBFS`} onChange={(v) => set({ ceiling: +v.toFixed(1) })} />
          {gain('out', 'Out')}
          <Surface material="screen" className="xl-lufs" role="meter" aria-label="Momentary loudness"><b>{meters.lufs > -69 ? meters.lufs.toFixed(1) : '—'}</b><span>LUFS-M</span></Surface>
        </Section>
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys" />
        <div className="xl-strip-fader">
          <Fader name="Main mix level" value={faderDb(m.fader)} level={m.fader} meter={meters.master} kind="master" fillHeight onlevel={(v) => set({ fader: v })} />
          <VU value={meters.lr[0]} label="Main mix left" />
          <VU value={meters.lr[1]} label="Main mix right" />
        </div>
        <Surface as="span" material="screen" className="xl-scribble"><Text role="label">Main mix</Text></Surface>
      </div>
    </Surface>
  );
}

/** The console: an input module for every channel with signal, the return tracks, and the master. */
export function ConsoleView({ engine, live, onChange, onName, onStem, hidden }: {
  engine: MixEngine; live: number[]; onChange(): void; onName(c: number, name: string): void;
  /** Channels with signal unchecked in the Channels view, so not shown (a pair as one), to show again. */
  hidden?: number[][];
  /** The channels going out as stems, and how to change that (the Channels view's selection):
   *  the console only uses it to bring hidden channels back; groups mark the rest. */
  stems?: Set<number>; onStem?(channels: number[], on: boolean): void;
}) {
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
      <Strip key={c} engine={engine} c={c} x={engine.strips[c]} rows={rows} returns={engine.returns} level={meters.strips[c] ?? 0} gr={meters.gr[c] ?? 0} eq={meters.eq[c]} set={set(c)}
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
          <Strip engine={engine} c={-1} x={g.bus} rows={rows} returns={engine.returns} level={meters.groups[gi] ?? 0} gr={meters.groupGr[gi] ?? 0} eq={meters.groupEq[gi]}
            set={(p) => setG(gi)({ bus: p })}
            bus={{ g, onName: (name) => setG(gi)({ name }), onFold: () => setG(gi)({ folded: !g.folded }) }} />
          {!g.folded && members.map(strip)}
        </div>
      </div>,
    );
  }

  // Layout: the split between knobs and faders (drag the line), and how wide a track is.
  const lower = useStored('xlive.console.lower', 190);
  const track = useStored('xlive.console.track', 80);
  const bodyRef = useRef<HTMLDivElement>(null), rackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragSplit = (e: React.PointerEvent) => {
    const body = bodyRef.current, rack = rackRef.current; if (!body || !rack) return;
    e.preventDefault();
    setDragging(true);
    // Measured from the rack's foot, where every fader section ends; the knobs keep at least 120 px
    // of the visible height, and past that the whole console scrolls.
    const bottom = rack.getBoundingClientRect().bottom;
    const move = (ev: PointerEvent) => lower.set(clamp(Math.round(bottom - ev.clientY), 150, Math.max(160, body.clientHeight - 120)));
    const up = () => { setDragging(false); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  return (
    <div className="xl-console" data-grouped={engine.groups.length ? true : undefined} data-dragging={dragging || undefined}
      style={{ '--xl-lower': `${lower.value}px`, '--xl-track': `${track.value}px` } as React.CSSProperties}>
      {/* The console's own bar, above the strips so it never covers them: grouping, returns, track width. */}
      <div className="xl-ctools" role="toolbar" aria-label="Console">
        <Text role="caption" tone={sel.length ? 'secondary' : 'muted'} className="xl-ctools-hint">
          {sel.length ? `${sel.length} channel${sel.length === 1 ? '' : 's'} selected` : 'Click channel numbers to select; ⇧ a range, ⌘ more'}
        </Text>
        <Button label={sel.length ? `Group ${sel.length}` : 'Group'} variant={sel.length ? 'primary' : 'quiet'} disabled={!sel.length} onPress={groupSel} tip="⌘G" />
        {sel.length > 0 && <Button label="Clear" variant="quiet" onPress={() => setSel([])} tip="Esc" />}
        {hidden && hidden.length > 0 && onStem && <HiddenChip engine={engine} hidden={hidden} onShow={(cs) => onStem(cs, true)} />}
        <span className="xl-ctools-fill" />
        {engine.returns.length < MAX_RETURNS && (
          <Button label="+ Return" variant="quiet" onPress={() => { engine.addReturn(); changed(); }} tip="Add a return track" />
        )}
        <label className="xl-ctools-width" title="Track width">
          <span aria-hidden>|↔|</span>
          <input type="range" min={64} max={120} step={2} value={track.value} aria-label="Track width" onChange={(e) => track.set(+e.target.value)} />
          <Text role="caption" tone="muted" tabular>{track.value} px</Text>
        </label>
      </div>
      {/* One scroller for the whole console, both ways; the strips never scroll on their own. */}
      <div className="xl-console-body" ref={bodyRef}>
        <div className="xl-rack" ref={rackRef}>
          <div className="xl-strips">{blocks}</div>
          <div className="xl-bus">
            {engine.returns.map((x, r) => (
              <Return key={r} engine={engine} r={r} x={x} rows={rows} level={meters.returns[r] ?? 0} count={engine.returns.length} set={setR(r)}
                onRemove={() => { engine.removeReturn(r); changed(); }} />
            ))}
            <Master m={engine.masterState} rows={rows} meters={meters} set={setM} />
          </div>
          <div className="xl-split" role="separator" aria-orientation="horizontal" aria-label="Knobs and faders: drag to resize" tabIndex={0}
            aria-valuenow={lower.value} aria-valuemin={150} onPointerDown={dragSplit}
            onKeyDown={(e) => { if (e.key === 'ArrowUp') lower.set(lower.value + 10); if (e.key === 'ArrowDown') lower.set(Math.max(150, lower.value - 10)); }}
            onDoubleClick={() => lower.set(190)} title="Drag to give the faders or the knobs more room (double-click resets)" />
        </div>
      </div>
    </div>
  );
}

/** A number kept in local storage (per browser / per app), for layout preferences. */
export function useStored(key: string, initial: number) {
  const [value, setValue] = useState(() => { try { const v = Number(localStorage.getItem(key)); return Number.isFinite(v) && v > 0 ? v : initial; } catch { return initial; } });
  return { value, set: (v: number) => { setValue(v); try { localStorage.setItem(key, String(v)); } catch { /* not kept */ } } };
}

/**
 * "3 hidden": the channels unchecked in the Channels view (off the console and out of the mix),
 * with a list to bring any of them back, or all at once. Their settings come back as they were.
 */
function HiddenChip({ engine, hidden, onShow }: { engine: MixEngine; hidden: number[][]; onShow(channels: number[]): void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const label = (u: number[]) => {
    const nums = u.length === 2 ? `${u[0] + 1}${u[1] === u[0] + 1 ? '–' : '+'}${u[1] + 1}` : `${u[0] + 1}`;
    const name = u.length === 2 ? pairName(engine.strips[u[0]]?.name ?? '', engine.strips[u[1]]?.name ?? '') : engine.strips[u[0]]?.name?.trim();
    return { nums, name };
  };
  return (
    <span ref={anchor} className="xl-hidden-chip">
      <Button label={`${hidden.length} hidden`} symbol="caret" variant="quiet" popup="menu" expanded={open} onPress={() => setOpen((o) => !o)}
        tip="Channels unchecked in the Channels view: off the console and out of the mix" />
      {open && (
        <Popover anchor={anchor} label="Hidden channels" role="dialog" className="xl-panel xl-menu" onDismiss={() => setOpen(false)}>
          <Text role="caption" tone="muted" className="xl-menu-head">Unchecked in Channels: out of the mix</Text>
          <div className="xl-menu-list">
            {hidden.map((u, i) => {
              const { nums, name } = label(u);
              return (
                <button key={u.join('-')} type="button" className="xl-menu-row" autoFocus={i === 0} onClick={() => { onShow(u); if (hidden.length === 1) setOpen(false); }}>
                  <span><span className="xl-menu-num">{nums}</span> {name || `Ch ${nums}`}</span><span className="xl-menu-note">show</span>
                </button>
              );
            })}
          </div>
          <button type="button" className="xl-menu-row xl-menu-all" onClick={() => { onShow(hidden.flat()); setOpen(false); }}>Show all {hidden.length}</button>
        </Popover>
      )}
    </span>
  );
}
