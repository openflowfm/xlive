import { createPortal } from 'react-dom';
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Fader, InsertSlot, Knob, Popover, SearchField, Segmented, Surface, Text } from '@satoramoto/zen';
import {
  BUILTINS, MAX_RETURNS, SLOTS, builtin, faderDb, letter, pairName, uid,
  type BuiltinId, type GroupState, type InsertState, type MasterState, type MixEngine, type ReturnState, type StripState,
} from './audio/mix';
import { plugins, type PluginInfo } from './audio/native';
import { useConsole, useTrack, type Frame, type TrackId } from './live';
import './knobs.css';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const signed = (v: number, d = 1) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;
/** Each return keeps one colour, on its send knobs and its strip. */
const HUES = [3, 4, 5, 1, 2] as const;
const hueOf = (r: number) => HUES[r % HUES.length];

/**
 * The meters, painted from the live bus (see live.ts): each frame's levels go straight onto the
 * meter elements the strips render (each fader's meter, the VU segments, the signal LED, the GR
 * ladders, the knobs' glow, the master's needles and LUFS). A frame re-renders nothing, and only
 * the elements whose reading changed are touched.
 */
const STEPS = [15, 10, 6, 4, 2, 1];
// Peaks as meters read them: a dB scale from -60 to +6.
const scale = (p: number) => (p <= 0.001 ? 0 : clamp((20 * Math.log10(p) + 60) / 66, 0, 1));
function useMeterPainter(root: React.RefObject<HTMLElement | null>) {
  const [, desk] = useConsole();
  const engine = desk.engine!;
  const paint = useMemo(() => {
    const put = (el: Element | null | undefined, k: string, v: string) => { const st = (el as HTMLElement | null)?.style; if (st && st.getPropertyValue(k) !== v) st.setProperty(k, v); };
    const flag = (el: Element, a: string, on: boolean) => { if (el.hasAttribute(a) !== on) { if (on) el.setAttribute(a, ''); else el.removeAttribute(a); } };
    const vu = (el: Element | undefined, v: number) => {
      const win = el?.lastElementChild; if (!win) return;
      const off = (1 - Math.round(v * 24) / 24) * 100; // whole segments
      put(win, 'transform', `translateY(${off}%)`); put(win.firstElementChild, 'transform', `translateY(${-off}%)`);
    };
    const ladder = (el: Element | null, gr: number) => { if (el) el.querySelectorAll('i').forEach((i, k) => flag(i, 'data-on', gr >= STEPS[k])); };
    const strip = (el: Element, sig: number, gr: number, eq: [number, number, number] | undefined, sigR?: number) => {
      put(el.querySelector('.yh-fader__meter'), '--yh-fader-m', sig.toFixed(3));
      const vus = el.querySelectorAll(':scope :is(.xl-strip-fader, .xl-rot-level, .xl-rot-meters) > .xl-vu');
      vu(vus[0], sig); if (sigR !== undefined) vu(vus[1], sigR);
      const led = el.querySelector('.xl-led'); if (led) { flag(led, 'data-on', sig > 0.02); flag(led, 'data-hot', sig > 0.97); }
      ladder(el.querySelector('.xl-band-dyn:not([data-off]) .xl-gr'), gr);
      for (const k of el.querySelectorAll<HTMLElement>('.xl-k[data-gsrc]')) {
        const src = k.dataset.gsrc!, mul = +k.dataset.gmul!;
        // An EQ band without the engine's own reading (the browser's) goes by its gain while there's signal.
        const v = src === 'sig' ? sig : src === 'gr' ? gr : eq ? eq[+src.slice(2)] : (sig > 0.02 ? +k.dataset.galt! / (mul || 1) : 0);
        put(k, '--xl-glow', clamp(v * mul, 0, 1).toFixed(3));
      }
    };
    let quiet = false;
    return (f: Frame) => {
      const r = root.current; if (!r) return;
      const l = f.levels;
      // Stopped: one pass to bring everything down, then nothing until it plays again.
      if (!l) { if (quiet) return; quiet = true; } else quiet = false;
      const S = (i: number) => (l ? scale(l.strips[i] ?? 0) : 0);
      const right = new Map(engine.links.map(([a, b]) => [a, b]));
      for (const el of r.querySelectorAll<HTMLElement>('.xl-strip[data-ch]')) {
        const c = +el.dataset.ch!, rr = right.get(c);
        strip(el, S(c), l?.gr?.[c] ?? 0, l?.eq?.[c], rr === undefined ? undefined : S(rr));
      }
      for (const el of r.querySelectorAll<HTMLElement>('.xl-strip[data-gbus]')) { const g = +el.dataset.gbus!; strip(el, l ? scale(l.groups?.[g] ?? 0) : 0, l?.groupGr?.[g] ?? 0, l?.groupEq?.[g]); }
      r.querySelectorAll('.xl-strip-return').forEach((el, i) => strip(el, l ? scale(l.returns[i] ?? 0) : 0, 0, undefined));
      const m = r.querySelector('.xl-strip-master');
      if (m) {
        put(m.querySelector('.yh-fader__meter'), '--yh-fader-m', (l ? scale(l.master) : 0).toFixed(3));
        const vus = m.querySelectorAll(':is(.xl-strip-fader, .xl-rot-level, .xl-rot-meters) > .xl-vu');
        vu(vus[0], l ? scale(l.lr?.[0] ?? l.master) : 0); vu(vus[1], l ? scale(l.lr?.[1] ?? l.master) : 0);
        m.querySelectorAll('.xl-needle-hand').forEach((h, i) => put(h, 'transform', `rotate(${needleDeg(l?.vu?.[i] ?? 0)}deg)`));
        ladder(m.querySelector('.xl-gr-wide .xl-gr'), l?.masterGr ?? 0);
        // The readout's own text node, so React's stays the one it knows.
        const lu = m.querySelector('.xl-lufs b')?.firstChild, t = l && (l.lufs ?? -70) > -69 ? l.lufs!.toFixed(1) : '—';
        if (lu && lu.nodeValue !== t) lu.nodeValue = t;
      }
    };
  }, [engine, root]);
  useEffect(() => desk.onFrame(paint), [desk, paint]);
}

/** The needle's angle for an RMS level: -20 to +3 VU, 0 VU at -18 dBFS, on a printed scale that
 *  follows voltage (the bottom squeezed, 0 VU far right, as on a real one). */
function needleDeg(rms: number) {
  const dbfs = rms > 1e-6 ? 20 * Math.log10(rms) : -80;
  const vu = clamp(dbfs + 18, -20, 3);
  const t = (v: number) => clamp((10 ** (v / 20) - 0.1) / (10 ** (3 / 20) - 0.1), 0, 1);
  return -48 + 96 * t(vu);
}

/** A vertical meter beside the fader: segments from -60 to +6 dB, amber near 0, red over. */
function VU({ label }: { label: string }) {
  const SEG = 24;
  const segs = (on?: boolean) => Array.from({ length: SEG }, (_, i) => {
    const n = SEG - 1 - i; // top segment first
    const zone = n >= SEG - 2 ? 'red' : n >= SEG - 5 ? 'amber' : 'green';
    return <i key={i} data-zone={zone} data-on={on || undefined} />;
  });
  // The unlit ladder, and over it the lit one seen through a window from the bottom up. The meters
  // slide the window and its contents in opposite directions (two transforms), so the lit segments
  // stay put and a reading is compositor work: no style, layout or paint per frame.
  return (
    <Surface as="span" material="well" className="xl-vu" role="meter" aria-label={label}>
      {segs()}
      <span className="xl-vu-lit" aria-hidden><span>{segs(true)}</span></span>
    </Surface>
  );
}

type Hue = 1 | 2 | 3 | 4 | 5;
type Tone = 'hf' | 'mf' | 'lf';

/** A knob's glow: a fixed 0–1, or live: [source, factor], the source being the strip's signal
 *  (`sig`), its gain reduction (`gr`), or an EQ band's work (`eq0`–`eq2`, with what to use, while
 *  there's signal, where the engine doesn't read the band). */
type Glow = number | ['sig' | 'gr', number] | [`eq${0 | 1 | 2}`, number, number];

/** A knob over a numeric range, stepping by `step` per notch; a click resets a centred one.
 *  Its value (`text`, with its unit) shows in a small readout above the dial only while the knob is
 *  hovered, turned or focused from the keyboard, so a bank of knobs stays quiet at rest. The readout
 *  is shown by CSS (and a data attribute set straight on the DOM for a drag), so hovering renders
 *  nothing; only a change of value updates its text, as it does the knob's. */
function K({ label, value, min, max, step, text, name, center, onChange, hue, tone, size = 'md', glow }: {
  label: string; value: number; min: number; max: number; step: number; text: string; center?: boolean; hue?: Hue; onChange(v: number): void;
  /** An EQ band's colour, as a console colour-codes its bands (HF red, MF green, LF brown), in
   *  place of a theme hue. */
  tone?: Tone;
  /** What a screen reader says it is, when the printed label is short for it (a send's return). */
  name?: string;
  /** xl a rotary strip's level, lg the main controls (gain, comp, EQ gains), md most, sm a band's
   *  frequency, xs its Q. */
  size?: 'xl' | 'lg' | 'md' | 'sm' | 'xs';
  /** How hard this control is working right now, 0–1: a ring and a soft glow (Serum/Massive-style).
   *  A live source is painted by the meters every frame (see useMeterPainter). */
  glow?: Glow;
}) {
  const src = Array.isArray(glow) ? glow : undefined;
  const g = glow === undefined || src ? undefined : clamp(glow as number, 0, 1);
  const spoken = `${name ?? label} ${text}`;
  // The knob's turn (−135° to +135°), for the hardware look's pointer (see .xl-hw in app.css).
  const turn = -135 + clamp((value - min) / (max - min), 0, 1) * 270;
  const style = { '--xl-a': `${turn.toFixed(1)}deg`, ...(g === undefined ? {} : { '--xl-glow': g.toFixed(3) }) } as React.CSSProperties;
  return (
    <span className="xl-k" data-size={size} data-hue={hue} data-tone={tone} data-glow={glow === undefined ? undefined : true} data-gsrc={src?.[0]} data-gmul={src?.[1]} data-galt={src?.[2]}
      style={style}
      onPointerDown={turning}>
      <Knob label={label} value="" tip={spoken} name={spoken} fraction={(value - min) / (max - min)} origin={center ? 'center' : 'min'} hue={hue}
        onstep={(d) => onChange(clamp(Math.round((value + d * step) / step) * step, min, max))}
        onpress={() => center && onChange(0)} />
      <Surface as="span" material="screen" className="xl-k-read" aria-hidden>{readout(text)}</Surface>
    </span>
  );
}

/** A knob's readout as printed: a true minus sign, so −3.5 dB lines up with +3.5 dB. */
const readout = (text: string) => text.replace(/(^|\s)-(?=\d)/g, '$1\u2212');

/** Marks a knob as being turned for as long as the pointer is down (the drag can leave the knob,
 *  and :active isn't reliable once the knob captures the pointer), straight on the DOM. */
function turning(e: React.PointerEvent<HTMLElement>) {
  const el = e.currentTarget;
  el.dataset.turning = '';
  const done = () => { delete el.dataset.turning; removeEventListener('pointerup', done, true); removeEventListener('pointercancel', done, true); };
  addEventListener('pointerup', done, true);
  addEventListener('pointercancel', done, true);
}

const fmtHz = (f: number) => (f >= 1000 ? `${+(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz` : `${Math.round(f)} Hz`);

/** A frequency knob: log travel, so every octave is the same turn. */
function KF({ label, hz, lo, hi, onChange, hue, tone, name, size = 'sm', glow }: { label: string; hz: number; lo: number; hi: number; onChange(hz: number): void; hue?: Hue; tone?: Tone; name?: string; size?: 'md' | 'sm'; glow?: Glow }) {
  const round = (f: number) => (f >= 1000 ? Math.round(f / 10) * 10 : Math.round(f));
  return (
    <K label={label} name={name} value={Math.log2(clamp(hz, lo, hi))} min={Math.log2(lo)} max={Math.log2(hi)} step={1 / 12} hue={hue} tone={tone} size={size} glow={glow} text={fmtHz(hz)}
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
    <div className="xl-sechead" data-part={name.toLowerCase()} data-off={!on || undefined}>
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
/** A send's level: its knob is 0–100 and its gain the square of that (console.ts), so 100 is unity. */
const sendDb = (v: number) => (v <= 0 ? 'Off' : db(40 * Math.log10(v / 100)));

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
          <K label="Damp" value={p.tone ?? 55} min={0} max={100} step={2} hue={hue} size="sm" text={`${p.tone ?? 55}%`} onChange={set('tone')} />
        </Band>
        <div className="xl-keys-row"><Key label="FRZ" on={(p.freeze ?? 0) > 0.5} onToggle={flag('freeze')} tip="Freeze: hold the tail, let nothing new in" /></div>
      </>}
      {ins.plugin === 'delay' && <>
        <Band className="xl-band-fx">
          <K label="Time" value={p.time ?? 375} min={40} max={1500} step={5} hue={hue} size="lg" text={`${p.time ?? 375} ms`} onChange={set('time')} />
          <Key label="PING" on={(p.ping ?? 0) > 0.5} onToggle={flag('ping')} tip="Ping-pong: repeats cross from side to side" />
        </Band>
        <Band className="xl-band-fx">
          <K label="Fdbk" value={p.feedback ?? 30} min={0} max={90} step={2} hue={hue} size="sm" text={`${p.feedback ?? 30}%`} onChange={set('feedback')} />
          <K label="Tone" value={p.tone ?? 45} min={0} max={100} step={2} hue={hue} size="sm" text={`${p.tone ?? 45}%`} onChange={set('tone')} />
        </Band>
        <div className="xl-keys-row"><Key label="FRZ" on={(p.freeze ?? 0) > 0.5} onToggle={flag('freeze')} tip="Freeze: the repeats go round for good" /></div>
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

/**
 * One insert slot, as in Pro Tools: power (bypass) and remove keys sit on the slot itself. The
 * name opens the insert: a plug-in's editor, or a built-in's knobs; an empty slot opens the
 * picker. Shift-press replaces, ⌘/⌥-press bypasses, Delete on a focused name removes.
 */
function Slot({ engine, ins, index, onReturn, hue, failed, onSet, onRemove }: {
  engine: MixEngine; ins?: InsertState; index: number; onReturn: boolean; hue: Hue; failed?: string;
  onSet(next: InsertState): void; onRemove(): void;
}) {
  const [open, setOpen] = useState<'panel' | 'pick' | null>(null);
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
  // A plug-in that can open its own window does; anything else shows its panel here.
  const editable = !!ins && ins.kind !== 'builtin' && !failed && engine.native && !!engine.openEditor;
  const openIt = ({ shift }: { shift: boolean }) => {
    if (!ins || shift) return setOpen('pick');
    if (!editable) return setOpen('panel');
    setErr(null);
    engine.openEditor!(ins.id).catch((e) => { setErr(String(e)); setOpen('panel'); });
  };
  return (
    <span ref={anchor} className="xl-slot-wrap">
      <InsertSlot slot={slot} name={ins?.name} vendor={ins?.vendor} bypass={ins?.bypass} failed={failed}
        kind={ins?.kind === 'builtin' ? 'builtin' : 'plugin'} hue={hue}
        action={!ins ? 'Adds an effect' : editable ? 'Opens its editor' : ins.kind === 'builtin' ? 'Shows its controls' : 'Shows it'}
        onOpen={openIt}
        onBypass={(bypass) => ins && onSet({ ...ins, bypass })}
        onRemove={() => { setOpen(null); onRemove(); }} />
      {open && (
        <Popover anchor={anchor} label={open === 'pick' || !ins ? (ins ? `Replace ${ins.name}` : 'Add an insert') : ins.name} role="dialog" className="xl-panel xl-slot-panel" onDismiss={() => setOpen(null)}>
          {open === 'pick' || !ins ? <Picker native={engine.native} onPick={pick} /> : (
            <div className="xl-slot-menu">
              <div className="xl-slot-head">
                <Text role="label" weight="strong">{ins.name}</Text>
                <Button label="Replace…" variant="quiet" onPress={() => setOpen('pick')} tip="Shift-click the slot" />
              </div>
              {ins.vendor && <Text role="caption" tone="muted">{ins.vendor} · {ins.kind === 'au' ? 'Audio Unit' : 'VST3'}</Text>}
              {failed && <Text role="caption" tone="warning">{failed}</Text>}
              {!engine.native && ins.kind !== 'builtin' && <Text role="caption" tone="muted">Plays in the desktop app; passed through here.</Text>}
              {ins.kind === 'builtin' && (
                <div className="xl-slot-knobs"><BuiltinKnobs ins={ins} hue={hue} mix={!onReturn} onParams={(params) => onSet({ ...ins, params })} /></div>
              )}
              {err && <Text role="caption" tone="warning">{err}</Text>}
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
interface BusOf { g: GroupState; index: number; onName(name: string): void; onFold(): void }

/** How a strip is taken hold of (see ConsoleView): pointer handlers and whether it's being moved. */
interface StripHand { onHandle(e: React.PointerEvent): void; onBody(e: React.PointerEvent): void; onMenu(e: React.MouseEvent): void; onSelect(e: React.MouseEvent): void }

/** The console's own handlers that every strip reaches without being handed them. */
const Layout = createContext<{ widthDown(e: React.PointerEvent): void } | null>(null);

/** Rotary mode: a level knob in place of each fader (as on a DJ or rotary mixer), with pan and
 *  width moved down beside it and the meters kept, so a strip is as tall as its controls and the
 *  console fits the window with no split to drag. */
const Rotary = createContext(false);

/** A strip's level as a knob (rotary mode): the fader's 0–127 travel, its dB as the readout, and
 *  a glow from the signal through it. */
function LevelKnob({ name, value, onChange }: { name: string; value: number; onChange(v: number): void }) {
  return <K label="Level" value={value} min={0} max={127} step={1} size="xl" glow={['sig', 0.9]} text={`${faderDb(value)} dB (${name})`} onChange={onChange} />;
}

/** The line between two EQ bands, as printed on a console: it steps across the strip along the
 *  knobs' stagger, down to the right under a band whose right knob sits low (HF), up to the right
 *  over one whose right knob sits high (LF). */
function EqLine({ dir }: { dir: 'down' | 'up' }) {
  return (
    <svg className="xl-eqline" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden>
      <polyline points={dir === 'down' ? '0,1 38,1 56,9 100,9' : '0,9 38,9 56,1 100,1'} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * The channel EQ laid out like a British console's EQ section: each band colour-coded (HF red,
 * MF green, LF brown), its gain at the left and its frequency at the right, staggered, with
 * stepped lines between the bands. MF's Q sits under its gain, and the section's name and IN key
 * (the console's EQ select) sit across from it, between the bands, where the console prints
 * EQUALISER.
 */
function EqSection({ x, on, who, set, glow }: {
  x: StripState; on: boolean; who: string; set(p: Partial<StripState>): void;
  glow(i: 0 | 1 | 2, gain: number, f?: number): Glow;
}) {
  return (
    <div className="xl-eq" data-off={!on || undefined}>
      <div className="xl-eqb" data-band="hf">
        <span className="xl-col">
          <b className="xl-eqb-name">HF</b>
          <K label="dB" name="HF gain" value={x.high} min={-18} max={18} step={0.5} center tone="hf" size="lg" glow={glow(2, x.high)} text={db(x.high)} onChange={(v) => set({ high: v })} />
        </span>
        <span className="xl-col">
          <KF label="kHz" name="HF frequency" hz={x.hfFreq ?? 8000} lo={1500} hi={18000} tone="hf" glow={glow(2, x.high, 0.6)} onChange={(v) => set({ hfFreq: v })} />
        </span>
      </div>
      <EqLine dir="down" />
      <div className="xl-eqb" data-band="mf">
        <span className="xl-col">
          <K label="dB" name="MF gain" value={x.mid} min={-18} max={18} step={0.5} center tone="mf" size="lg" glow={glow(1, x.mid)} text={db(x.mid)} onChange={(v) => set({ mid: v })} />
          <b className="xl-eqb-name">MF</b>
          <K label="Q" name="MF Q" value={x.mfQ ?? 0.7} min={0.3} max={4} step={0.1} tone="mf" size="xs" text={(x.mfQ ?? 0.7).toFixed(1)} onChange={(v) => set({ mfQ: v })} />
        </span>
        <span className="xl-col">
          <KF label="kHz" name="MF frequency" hz={x.mfFreq ?? 1200} lo={200} hi={8000} tone="mf" glow={glow(1, x.mid, 0.6)} onChange={(v) => set({ mfFreq: v })} />
          <span className="xl-eq-select" data-part="eq">
            <span>EQ</span>
            <Key label="IN" on={on} onToggle={(v) => set({ eqOn: v })} tip={`EQ in (${who})`} />
          </span>
        </span>
      </div>
      <EqLine dir="up" />
      <div className="xl-eqb" data-band="lf">
        <span className="xl-col">
          <b className="xl-eqb-name">LF</b>
          <K label="dB" name="LF gain" value={x.low} min={-18} max={18} step={0.5} center tone="lf" size="lg" glow={glow(0, x.low)} text={db(x.low)} onChange={(v) => set({ low: v })} />
        </span>
        <span className="xl-col">
          <KF label="Hz" name="LF frequency" hz={x.lfFreq ?? 100} lo={30} hi={450} tone="lf" glow={glow(0, x.low, 0.6)} onChange={(v) => set({ lfFreq: v })} />
        </span>
      </div>
    </div>
  );
}

/** The strip's right edge: drag it to make every track wider or narrower, as in Ableton. */
function WidthGrip() {
  const l = useContext(Layout);
  if (!l) return null;
  return <i className="xl-wgrip" aria-hidden title="Drag to make the tracks wider or narrower (double-click resets)" onPointerDown={l.widthDown} />;
}

/**
 * One input module after a Neve 88R: two staggered columns of knobs between printed band lines
 * (IN; DYN and EQ, each under a header with its IN key; SEND), then pan; under the split mute and
 * solo, a fader with its meter, and the scribble strip. Pro Tools' insert slots sit on top.
 */
function StripView({ c, group, rows, selected, moving, pairR, hand }: {
  /** The channel (a pair's L), or -1 for a group's bus. */
  c: number;
  /** The group whose bus this strip is. */
  group?: number;
  rows: number; selected?: boolean; moving?: boolean;
  /** A linked stereo pair's R channel. */
  pairR?: number;
  /** Taking hold of it: the name plate moves it, the strip's body selects (and sweeps). Stable, so
   *  the strip re-renders only for its own track, the layout, or how it's shown. */
  hand?: StripHand;
}) {
  // Each strip holds its own track on the desk: a fader move re-renders this strip and no other.
  const id: TrackId = group === undefined ? `ch${c}` : `grp${group}`;
  const t = useTrack(id);
  const [, desk] = useConsole();
  const engine = desk.engine!, returns = engine.returns;
  const g = group === undefined ? undefined : (t.x as GroupState);
  const x = g ? g.bus : (t.x as StripState);
  const set = (p: Partial<StripState>) => (g ? desk.setGroup(group!, { bus: p }) : desk.setStrip(c, p));
  const bus: BusOf | undefined = g && { g, index: group!, onName: (name) => desk.setGroup(group!, { name }), onFold: () => desk.setGroup(group!, { folded: !g.folded }) };
  const pair: StereoPair | undefined = pairR === undefined ? undefined : {
    r: pairR, name: engine.strips[pairR].name,
    // A pair's name is its two channels' names: "Keys" names them "Keys L" and "Keys R".
    rename: (v) => { const n = v.trim(); desk.setStrip(c, { name: n ? `${n} L` : '' }); desk.setStrip(pairR, { name: n ? `${n} R` : '' }); },
  };
  const onSelect = hand?.onSelect;
  const nums = pair ? `${c + 1}${pair.r === c + 1 ? '–' : '+'}${pair.r + 1}` : `${c + 1}`;
  const who = bus ? `${bus.g.name || 'Group'} bus` : `channel ${nums}`;
  const eqOn = x.eqOn ?? true, compOn = x.compOn ?? true;
  const pressed = useRef(false);
  // The knobs' glow: each band by how far it moves the level, the comp by its gain reduction,
  // the gain and sends by the signal through them.
  // (An EQ band goes by the engine's reading of it where there is one, else by its gain while there's signal.)
  const band = (i: 0 | 1 | 2, gain: number, f = 1): Glow => (!eqOn ? 0 : [`eq${i}`, f, (Math.abs(gain) / 12) * f]);
  const rotary = useContext(Rotary);
  const levelName = `${bus ? who : x.name || `Channel ${c + 1}`} level`;
  // In rotary mode pan sits over the level knob, big; a pair's balance and width share that room.
  const panKnobs = pair ? <StereoKnobs x={x} set={set} size={rotary ? 'sm' : undefined} /> : (
    <K label={bus ? 'Bal' : 'Pan'} value={x.pan} min={-100} max={100} step={2} center size={rotary ? 'lg' : 'md'} text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
  );
  // The sends: a band of their own over pan with the faders, a stacked column in rotary mode.
  const sendKnobs = (size: 'md' | 'sm') => returns.map((r, i) => (
    <K key={i} label={(r.name || letter(i)).slice(0, 3)} value={x.sends[i] ?? 0} min={0} max={100} step={2} hue={hueOf(i)} size={size} glow={['sig', (x.sends[i] ?? 0) / 100]} name={`Send to ${r.name || `Return ${letter(i)}`}`} text={sendDb(x.sends[i] ?? 0)}
      onChange={(v) => { const sends = x.sends.slice(); sends[i] = v; set({ sends }); }} />
  ));
  const meters = (
    <>
      <VU label={pair ? `Channel ${c + 1} (L) level` : `${who} level`} />
      {pair && <VU label={`Channel ${pair.r + 1} (R) level`} />}
    </>
  );
  return (
    <Surface layer="raised" border className={bus ? 'xl-strip xl-strip-group' : 'xl-strip'} data-muted={x.mute || undefined} data-hue={bus?.g.hue}
      data-selected={selected || undefined} data-stereo={pair ? true : undefined} data-ch={bus ? undefined : c} data-gbus={bus ? bus.index : undefined}
      data-moving={moving || undefined} onPointerDown={hand?.onBody} onContextMenu={hand?.onMenu}>
      <WidthGrip />
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn={false} hue={2} onChange={(inserts) => set({ inserts })} />
      <div className="xl-knobs">
        <Band name="IN">
          <span className="xl-col">
            <K label="Gain" value={x.trim} min={-24} max={24} step={0.5} center hue={5} size="lg" glow={['sig', 0.8]} text={db(x.trim)} onChange={(v) => set({ trim: v })} />
            <i className="xl-led" title="Signal" />
          </span>
          <span className="xl-col xl-keys">
            <Key label="LO CUT" on={!!x.locut} onToggle={(on) => set({ locut: on })} tip="Low cut, 80 Hz" />
            <Key label="Ø" on={!!x.phase} onToggle={(on) => set({ phase: on })} tip="Polarity" />
          </span>
        </Band>
        <SecHead name="Dyn" on={compOn} onToggle={(on) => set({ compOn: on })} tip={`Compressor in (${who})`} />
        <Band className="xl-band-dyn" off={!compOn}>
          <GR db={0} />
          <K label="Comp" value={x.comp} min={0} max={100} step={2} hue={3} size="lg" glow={compOn ? ['gr', 1 / 12] : 0} text={x.comp ? `${x.comp}%${compOn ? '' : ' (out)'}` : 'Off'} onChange={(v) => set({ comp: v })} />
        </Band>
        <EqSection x={x} on={eqOn} who={who} set={set} glow={band} />
        {returns.length > 0 && !rotary && <Band name="SEND" className="xl-sends">{sendKnobs('md')}</Band>}
        {!rotary && <Band className="xl-band-pan">{panKnobs}</Band>}
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys">
          <div className="xl-strip-ms">
            <Key label="MUTE" on={x.mute} tip={`Mute ${who}`} onToggle={(on) => set({ mute: on })} />
            <Key label="SOLO" on={x.solo} tip={`Solo ${who}`} onToggle={(on) => set({ solo: on })} />
          </div>
        </div>
        {rotary ? (
          // The rotary mixer, hardware-styled, on the strip's two columns: the sends stacked in the
          // left, pan in the right, the level knob below across both, the meters on the edge.
          <div className="xl-rot xl-hw">
            <div className="xl-rot-sends">{returns.length > 0 && sendKnobs('sm')}</div>
            <div className="xl-rot-pan">{panKnobs}</div>
            <div className="xl-rot-lvl"><LevelKnob name={levelName} value={x.fader} onChange={(v) => set({ fader: v })} /></div>
            <div className="xl-rot-meters">{meters}</div>
          </div>
        ) : (
          <div className="xl-strip-fader">
            <Fader name={levelName} value={faderDb(x.fader)} level={x.fader} meter={0} kind={bus ? 'group' : 'part'} fillHeight onlevel={(v) => set({ fader: v })} />
            {meters}
          </div>
        )}
        {bus ? (
          <Surface as="label" material="screen" className="xl-scribble" title="Name this group">
            <button type="button" className="xl-fold" aria-expanded={!bus.g.folded} title={bus.g.folded ? 'Show its channels' : 'Fold to the bus'} onClick={(e) => { e.preventDefault(); bus.onFold(); }}>
              {bus.g.folded ? '▸' : '▾'}
            </button>
            <input value={bus.g.name} placeholder="Group" spellCheck={false} aria-label="Group name" onChange={(e) => bus.onName(e.target.value)} />
          </Surface>
        ) : (
          <Surface as="label" material="screen" className="xl-scribble" title={pair ? 'Name this stereo pair' : 'Name this track'}>
            <button type="button" className="xl-chnum" aria-pressed={!!selected} title="Click to select (⇧ a range, ⌘ more), drag to move; ⌘G groups the selection"
              onPointerDown={(e) => { pressed.current = true; hand?.onHandle(e); }}
              // A pointer press selects through `hand`; a click with no press before it is the keyboard's.
              onClick={(e) => { e.preventDefault(); if (pressed.current) pressed.current = false; else onSelect?.(e); }}>{nums}</button>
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

// Memoised: each re-renders for its own track (useTrack), the layout, or how it's shown, never for a neighbour.
const Strip = memo(StripView);
const Return = memo(ReturnView);
const Master = memo(MasterView);

// ---------------------------------------------------------------- stereo pairs

/** A pair linked in the Channels view, as its L strip sees it. */
interface StereoPair { r: number; name: string; rename(name: string): void }

/** A stereo pair's balance (in place of pan: the far side fades) and its width. */
function StereoKnobs({ x, set, size }: { x: StripState; set(p: Partial<StripState>): void; size?: 'xs' | 'sm' }) {
  const w = x.width ?? 100;
  return (
    <>
      <K label="Bal" value={x.pan} min={-100} max={100} step={2} center size={size} text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
      <K label="Width" value={w - 100} min={-100} max={100} step={5} center size={size} text={`${w}%`} onChange={(v) => set({ width: v + 100 })} />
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
function ReturnView({ r, rows }: { r: number; rows: number }) {
  const { x, set } = useTrack(`ret${r}`);
  const [, desk] = useConsole();
  const engine = desk.engine!, count = engine.returns.length;
  const onRemove = () => { engine.removeReturn(r); desk.touch('layout'); };
  const hue = hueOf(r);
  const fx = x.inserts.find((i) => i.kind === 'builtin' && !i.bypass);
  const first = fx ?? x.inserts.find((i) => !i.bypass);
  const name = x.name || `Return ${letter(r)}`;
  const [big, small] = fxReadout(first);
  const bal = x.bal ?? 0;
  const rotary = useContext(Rotary);
  const balKnob = <K label="Bal" value={bal} min={-100} max={100} step={2} center size={rotary ? 'sm' : 'md'} text={bal === 0 ? 'C' : bal < 0 ? `L${-bal}` : `R${bal}`} onChange={(v) => set({ bal: v })} />;
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-return" data-muted={x.mute || undefined} data-hue={hue}>
      <WidthGrip />
      <Inserts engine={engine} list={x.inserts} rows={rows} onReturn hue={hue} onChange={(inserts) => set({ inserts })} />
      <div className="xl-knobs">
        <Surface material="screen" className="xl-lcd-fx" aria-label={`${name}: ${big}, ${small}`}><b>{big}</b><span>{small}</span></Surface>
        {fx && <BuiltinKnobs ins={fx} hue={hue} mix={false} onParams={(params) => set({ inserts: x.inserts.map((i) => (i.id === fx.id ? { ...i, params } : i)) })} />}
        <Band name="EQ" className="xl-eqband">
          <K label="HF" value={x.hf ?? 0} min={-18} max={18} step={0.5} center hue={1} size="md" text={db(x.hf ?? 0)} onChange={(v) => set({ hf: v })} />
          <K label="LF" value={x.lf ?? 0} min={-18} max={18} step={0.5} center hue={1} size="md" text={db(x.lf ?? 0)} onChange={(v) => set({ lf: v })} />
        </Band>
        {!rotary && <Band className="xl-band-pan">{balKnob}</Band>}
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys">
          <div className="xl-strip-ms">
            <Key label="MUTE" on={x.mute} tip={`Mute ${name}`} onToggle={(on) => set({ mute: on })} />
            {count > 1 && <Button label="×" size="icon" variant="quiet" name={`Remove ${name}`} tip={`Remove ${name}`} onPress={onRemove} />}
          </div>
        </div>
        {rotary ? (
          <div className="xl-rot-level xl-hw"><span className="xl-rot-pan">{balKnob}</span><LevelKnob name={`${name} level`} value={x.fader} onChange={(v) => set({ fader: v })} /><VU label={`${name} level`} /></div>
        ) : (
          <div className="xl-strip-fader">
            <Fader name={`${name} level`} value={faderDb(x.fader)} level={x.fader} meter={0} kind="group" fillHeight onlevel={(v) => set({ fader: v })} />
            <VU label={`${name} level`} />
          </div>
        )}
        <Surface as="label" material="screen" className="xl-scribble" title="Name this return">
          <Text role="caption">{letter(r)}</Text>
          <input value={x.name} placeholder={`Ret ${letter(r)}`} spellCheck={false} aria-label={`Name for return ${letter(r)}`} onChange={(e) => set({ name: e.target.value })} />
        </Surface>
      </div>
    </Surface>
  );
}

/** An analog VU: a needle over a printed scale, -20 to +3 VU with 0 VU at -18 dBFS RMS. */
function NeedleVU({ label }: { label: string }) {
  const deg = (v: number) => needleDeg(10 ** ((v - 18) / 20));
  const at = (v: number, r: number) => { const a = (deg(v) * Math.PI) / 180; return [50 + r * Math.sin(a), 58 - r * Math.cos(a)]; };
  return (
    <Surface material="screen" className="xl-needle" role="meter" aria-label={label} aria-valuemin={-20} aria-valuemax={3}>
      <svg viewBox="0 0 100 62" aria-hidden>
        {[-20, -10, -7, -5, -3, -1, 0, 1, 2, 3].map((v) => {
          const [x1, y1] = at(v, 40), [x2, y2] = at(v, v === 0 || v === -20 || v === 3 ? 48 : 45);
          return <line key={v} x1={x1} y1={y1} x2={x2} y2={y2} className={v > 0 ? 'xl-needle-red' : 'xl-needle-tick'} />;
        })}
        <text x="50" y="44" className="xl-needle-vu">VU</text>
        <line x1="50" y1="58" x2="50" y2="12" className="xl-needle-hand" style={{ transform: `rotate(${needleDeg(0)}deg)`, transformOrigin: '50px 58px' }} />
      </svg>
    </Surface>
  );
}

/** A master section: its printed name, its IN key, its controls. */
function Section({ name, on, onToggle, children, part }: { name: string; on: boolean; onToggle(on: boolean): void; children: React.ReactNode; part?: Part }) {
  return (
    <section className="xl-msec" data-part={part} data-off={!on || undefined} aria-label={name}>
      <header><span>{name}</span><Key label="IN" on={on} tip={`${name} in`} onToggle={onToggle} /></header>
      <div className="xl-msec-body">{children}</div>
    </section>
  );
}

/** The master: a mastering chain top to bottom (input and drive, EQ, bus compressor, stereo
 *  image, limiter and output) under the VU pair, then the main fader with both sides metered. */
function MasterView({ rows }: { rows: number }) {
  const { x: m, set } = useTrack('master');
  const gain = (k: 'trim' | 'low' | 'mid' | 'air' | 'out', label: string, hue?: Hue) =>
    <K label={label} value={m[k]} min={-12} max={12} step={0.5} center hue={hue} size="md" text={db(m[k])} onChange={(v) => set({ [k]: v })} />;
  const rotary = useContext(Rotary);
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-master">
      <div className="xl-sec xl-inserts" aria-hidden>{Array.from({ length: rows }, (_, i) => <span key={i} className="xl-slot xl-slot-blank" />)}</div>
      <div className="xl-knobs">
        <div className="xl-vus"><NeedleVU label="Left VU" /><NeedleVU label="Right VU" /></div>
        {/* Two columns of sections, so the master is no taller than the strips beside it need. */}
        <div className="xl-mcols">
          <div className="xl-mcol">
            <Section name="Input · Drive" on={m.inOn} onToggle={(on) => set({ inOn: on })}>
              {gain('trim', 'Trim')}
              <KF label="HPF" hz={m.hpf} lo={20} hi={300} size="md" onChange={(v) => set({ hpf: v })} />
              <K label="Drive" value={m.drive} min={0} max={100} step={2} hue={4} size="md" text={`${m.drive}%`} onChange={(v) => set({ drive: v })} />
            </Section>
            <Section name="Master EQ" part="eq" on={m.eqOn} onToggle={(on) => set({ eqOn: on })}>
              <KF label="Hz" hz={m.lowF} lo={30} hi={300} hue={1} onChange={(v) => set({ lowF: v })} />
              <KF label="kHz" hz={m.midF} lo={300} hi={6000} hue={1} onChange={(v) => set({ midF: v })} />
              <KF label="kHz" hz={m.airF} lo={6000} hi={20000} hue={1} onChange={(v) => set({ airF: v })} />
              {gain('low', 'Low', 1)}{gain('mid', 'Mid', 1)}{gain('air', 'Air', 1)}
            </Section>
            <Section name="Stereo image" on={m.imageOn} onToggle={(on) => set({ imageOn: on })}>
              <K label="Width" value={m.width - 100} min={-100} max={100} step={5} center hue={2} size="md" text={`${m.width}%`} onChange={(v) => set({ width: v + 100 })} />
              <Key label="MONO" on={m.mono} onToggle={(on) => set({ mono: on })} tip="Sum the mix to mono" />
            </Section>
          </div>
          <div className="xl-mcol">
            <Section name="Bus comp" part="dyn" on={m.compOn} onToggle={(on) => set({ compOn: on })}>
              <K label="Thr" value={m.thresh} min={-40} max={0} step={0.5} hue={3} size="md" text={`${m.thresh.toFixed(1)} dB`} onChange={(v) => set({ thresh: v })} />
              <K label="Ratio" value={m.ratio} min={1} max={10} step={0.5} hue={3} size="md" text={`${m.ratio}:1`} onChange={(v) => set({ ratio: v })} />
              <K label="Atk" value={m.attack} min={0.5} max={100} step={0.5} hue={3} size="md" text={`${m.attack} ms`} onChange={(v) => set({ attack: v })} />
              <K label="Rel" value={m.release} min={50} max={1200} step={10} hue={3} size="md" text={`${m.release} ms`} onChange={(v) => set({ release: v })} />
              <K label="Mkup" value={m.makeup} min={0} max={20} step={0.5} hue={3} size="md" text={db(m.makeup)} onChange={(v) => set({ makeup: v })} />
              <span className="xl-gr-wide"><GR db={0} label="GR" /></span>
            </Section>
            <Section name="Limit · Out" on={m.limitOn} onToggle={(on) => set({ limitOn: on })}>
              <K label="Ceil" value={m.ceiling} min={-6} max={0} step={0.1} hue={5} size="md" text={`${m.ceiling.toFixed(1)} dBFS`} onChange={(v) => set({ ceiling: +v.toFixed(1) })} />
              {gain('out', 'Out')}
              <Surface material="screen" className="xl-lufs" role="meter" aria-label="Momentary loudness"><b>—</b><span>LUFS-M</span></Surface>
            </Section>
          </div>
        </div>
      </div>
      <div className="xl-lower">
        <div className="xl-strip-keys" />
        {rotary ? (
          <div className="xl-rot-level xl-hw"><VU label="Main mix left" /><LevelKnob name="Main mix level" value={m.fader} onChange={(v) => set({ fader: v })} /><VU label="Main mix right" /></div>
        ) : (
          <div className="xl-strip-fader">
            <Fader name="Main mix level" value={faderDb(m.fader)} level={m.fader} meter={0} kind="master" fillHeight onlevel={(v) => set({ fader: v })} />
            <VU label="Main mix left" />
            <VU label="Main mix right" />
          </div>
        )}
        <Surface as="span" material="screen" className="xl-scribble"><Text role="label">Main mix</Text></Surface>
      </div>
    </Surface>
  );
}

/** Which parts of the strips show, as in Pro Tools' Mix window view options. */
type Part = 'inserts' | 'dyn' | 'eq' | 'sends';
const PARTS: [Part, string][] = [['inserts', 'Inserts'], ['dyn', 'Dynamics'], ['eq', 'EQ'], ['sends', 'Sends']];

/** A strip (or a whole group) on its way somewhere else in the console. */
interface Move { chans: number[]; group?: number; label: string; x: number; y: number; line: number | null; into?: number; ok: boolean }

/** The console: an input module for every channel with signal, the return tracks, and the master. */
export function ConsoleView({ engine, live, onChange, onName, onStem, hidden, order, onOrder, toolSlot }: {
  /** Where the console's own controls go (a slot in the app bar); without one they get a row above the strips. */
  toolSlot?: HTMLElement | null;
  engine: MixEngine; live: number[]; onChange(): void; onName(c: number, name: string): void;
  /** Channels with signal unchecked in the Channels view, so not shown (a pair as one), to show again. */
  hidden?: number[][];
  /** The channels going out as stems, and how to change that (the Channels view's selection):
   *  the console only uses it to bring hidden channels back; groups mark the rest. */
  stems?: Set<number>; onStem?(channels: number[], on: boolean): void;
  /** The strips' order, as channel numbers (a pair by its L), set by dragging; channels not in it follow in channel order. */
  order?: number[]; onOrder?(order: number[]): void;
}) {
  const consoleRef = useRef<HTMLDivElement>(null);
  // The console re-renders for its layout (which strips, groups and returns, in what order) and
  // its own view state; a track's settings re-render only that track's strip (useTrack).
  const [, desk] = useConsole((s) => s.layout);
  desk.onChange = onChange;
  desk.onName = onName;
  useMeterPainter(consoleRef);
  const changed = () => desk.touch('layout');
  const setG = (g: number) => (p: Parameters<MixEngine['setGroup']>[1]) => desk.setGroup(g, p);

  // One more slot than the fullest strip has, so there's always somewhere to add one.
  const used = Math.max(0, ...live.map((c) => engine.strips[c].inserts.length), ...engine.returns.map((r) => r.inserts.length), ...engine.groups.map((g) => g.bus.inserts.length));
  // A linked pair is one strip at its L channel's place; its R has none (see consoleStrips). The
  // strips stand in the order they were dragged into, the rest after them in channel order.
  const rankOf = useMemo(() => new Map((order ?? []).map((c, i) => [c, i])), [order]);
  const rank = (c: number) => rankOf.get(c) ?? 100000 + c;
  const units = consoleStrips(live, engine.links).sort((a, b) => rank(a.c) - rank(b.c));
  const rightOf = new Map(units.filter((u) => u.r !== undefined).map((u) => [u.c, u.r!]));
  const hiddenR = new Set(engine.links.map(([, b]) => b));
  const shownSet = new Set(units.map((u) => u.c));
  const groupOf = new Map<number, number>();
  engine.groups.forEach((g, i) => g.members.forEach((c) => { if (!groupOf.has(c)) groupOf.set(c, i); }));
  const membersOf = (gi: number) => engine.groups[gi].members.filter((m) => shownSet.has(m) && !hiddenR.has(m)).sort((a, b) => rank(a) - rank(b));
  // Every strip in the order it stands, a group's members together where its first one would be
  // (folded members included, though only their bus shows).
  const flat: number[] = [];
  { const done = new Set<number>();
    for (const { c } of units) {
      const gi = groupOf.get(c);
      if (gi === undefined) flat.push(c);
      else if (!done.has(gi)) { done.add(gi); flat.push(...membersOf(gi)); }
    } }
  const visible = flat.filter((c) => { const gi = groupOf.get(c); return gi === undefined || !engine.groups[gi].folded; });

  // Selecting, as in a DAW's mixer: click a strip (its number, or anywhere that isn't a control),
  // ⇧-click for a range, ⌘-click to add or take away, drag across strips to sweep a range; ⌘A all.
  const [sel, setSel] = useState<number[]>([]);
  const anchor = useRef<number | null>(null);
  const range = (a: number, b: number) => { const [i, j] = [visible.indexOf(a), visible.indexOf(b)].sort((x, y) => x - y); return i < 0 ? [b] : visible.slice(i, j + 1); };
  const select = (c: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    if (e.shiftKey && anchor.current !== null) setSel(range(anchor.current, c));
    else if (e.metaKey || e.ctrlKey) setSel((s) => (s.includes(c) ? s.filter((x) => x !== c) : [...s, c]));
    else setSel((s) => (s.length === 1 && s[0] === c ? [] : [c]));
    if (!e.shiftKey) anchor.current = c;
  };
  const selShown = sel.filter((c) => shownSet.has(c));
  const groupSel = () => { if (!selShown.length) return; engine.group(flat.filter((c) => selShown.includes(c))); setSel([]); changed(); };
  /** Take channels out of whatever groups they're in, dropping any group left empty. */
  const leaveGroups = (chans: number[], except?: number) => {
    for (let gi = engine.groups.length - 1; gi >= 0; gi--) {
      if (gi === except) continue;
      const g = engine.groups[gi], left = g.members.filter((m) => !chans.includes(m));
      if (left.length === g.members.length) continue;
      if (left.length) engine.setGroup(gi, { members: left }); else engine.ungroup(gi);
    }
  };
  const ungroupSel = () => {
    const gs = [...new Set(selShown.map((c) => groupOf.get(c)).filter((g): g is number => g !== undefined))].sort((a, b) => b - a);
    for (const gi of gs) engine.ungroup(gi);
    if (gs.length) changed();
  };
  const inGroup = selShown.some((c) => groupOf.has(c));
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input,textarea,[contenteditable]')) return;
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === 'g' && e.shiftKey) { e.preventDefault(); ungroupSel(); }
      else if (mod && k === 'g' && selShown.length) { e.preventDefault(); groupSel(); }
      else if (mod && k === 'a') { e.preventDefault(); setSel(visible); }
      else if (e.key === 'Escape') setSel([]);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  // The right-click menu: what can be done with the selection.
  const [menu, setMenu] = useState<{ x: number; y: number; group?: number } | null>(null);
  const openMenu = (c: number | null, e: React.MouseEvent, group?: number) => {
    const t = e.target as HTMLInputElement;
    if (t.tagName === 'INPUT' && t.selectionStart !== t.selectionEnd) return; // keeps copy and paste
    e.preventDefault();
    if (c !== null && !sel.includes(c)) { setSel([c]); anchor.current = c; }
    if (group !== undefined) setSel(membersOf(group));
    setMenu({ x: e.clientX, y: e.clientY, group });
  };

  // Moving strips: drag a name plate (or a group's bar) sideways; a line shows where it lands.
  // Dropped on a group's coloured area it joins that group; dropped outside one it leaves it.
  const bodyRef = useRef<HTMLDivElement>(null), rackRef = useRef<HTMLDivElement>(null);
  const [move, setMove] = useState<Move | null>(null);
  const moveRef = useRef<Move | null>(null);
  moveRef.current = move;
  /** Where a drop at clientX lands: the strip it goes before (or the end), the group it goes into. */
  const landing = (clientX: number, clientY: number, m: Move) => {
    const rack = rackRef.current!, rr = rack.getBoundingClientRect();
    const els = [...rack.querySelectorAll<HTMLElement>('.xl-strips [data-ch], .xl-strips [data-gbus]')];
    let before: HTMLElement | null = null;
    for (const el of els) { const r = el.getBoundingClientRect(); if (clientX < r.left + r.width / 2) { before = el; break; } }
    // The group under the pointer, unless this is a whole group moving.
    let into: number | undefined;
    if (m.group === undefined) for (const g of rack.querySelectorAll<HTMLElement>('.xl-strips [data-group]')) {
      const r = g.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= rr.top) { into = +g.dataset.group!; break; }
    }
    // Before a group's bus means before the group, not in it.
    if (into !== undefined && before?.dataset.gbus === String(into)) into = undefined;
    // In flat: the index the moving strips go in at, once they're taken out.
    const rest = flat.filter((c) => !m.chans.includes(c));
    let at: number;
    if (into !== undefined) {
      const ms = membersOf(into).filter((c) => !m.chans.includes(c));
      const b = before?.dataset.ch !== undefined ? +before.dataset.ch : null;
      at = b !== null && ms.includes(b) ? rest.indexOf(b) : ms.length ? rest.indexOf(ms[ms.length - 1]) + 1 : rest.length;
      if (!ms.length) { const gm = membersOf(into); at = rest.findIndex((c) => rank(c) > rank(gm[0])); if (at < 0) at = rest.length; }
    } else if (!before) at = rest.length;
    else if (before.dataset.gbus !== undefined) { const ms = membersOf(+before.dataset.gbus).filter((c) => !m.chans.includes(c)); at = ms.length ? rest.indexOf(ms[0]) : rest.length; }
    else {
      const b = +before.dataset.ch!;
      at = rest.indexOf(b);
      // Before a group's member, from outside it (moving a whole group): before the whole group.
      const gb = groupOf.get(b);
      if (gb !== undefined && at >= 0) { const ms = membersOf(gb).filter((c) => !m.chans.includes(c)); if (ms.length) at = Math.min(at, rest.indexOf(ms[0])); }
      if (at < 0) at = rest.length;
    }
    // Where the line goes, in the rack's own coordinates.
    const lineEl = before ?? els[els.length - 1];
    const lr = lineEl?.getBoundingClientRect();
    const line = lr ? (before ? lr.left - 2 : lr.right + 1) - rr.left : null;
    return { at, into, line };
  };
  const startMove = (e: React.PointerEvent, chans: number[], label: string, group: number | undefined, click: () => void) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY;
    let started = false, raf = 0;
    const tick = () => {
      // Near the console's edges, scroll it along.
      const m = moveRef.current, body = bodyRef.current;
      if (m && body) { const r = body.getBoundingClientRect(); const d = m.x < r.left + 40 ? -12 : m.x > r.right - 40 ? 12 : 0; if (d) body.scrollLeft += d; }
      raf = requestAnimationFrame(tick);
    };
    const mv = (ev: PointerEvent) => {
      if (!started && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 5) return;
      if (!started) { started = true; raf = requestAnimationFrame(tick); }
      const m: Move = { chans, group, label, x: ev.clientX, y: ev.clientY, line: null, ok: true };
      const l = landing(ev.clientX, ev.clientY, m);
      setMove({ ...m, line: l.line, into: l.into });
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('keydown', esc);
      cancelAnimationFrame(raf);
      const m = moveRef.current;
      setMove(null);
      if (!started) return click();
      if (!m) return;
      const { at, into } = landing(ev.clientX, ev.clientY, m);
      const rest = flat.filter((c) => !chans.includes(c));
      const moved = flat.filter((c) => chans.includes(c));
      const next = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
      if (group === undefined) {
        if (into !== undefined) {
          const g = engine.groups[into];
          const add = moved.filter((c) => !g.members.includes(c));
          if (add.length) engine.setGroup(into, { members: [...g.members, ...add] });
          leaveGroups(moved, into);
        } else leaveGroups(moved);
      }
      onOrder?.([...next, ...(order ?? []).filter((c) => !next.includes(c))]);
      changed();
    };
    const esc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('keydown', esc); cancelAnimationFrame(raf); setMove(null); } };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('keydown', esc);
  };
  const nameOf = (c: number) => { const r = rightOf.get(c); return (r !== undefined ? pairName(engine.strips[c].name, engine.strips[r].name) : engine.strips[c].name)?.trim() || `Ch ${c + 1}${r !== undefined ? `–${r + 1}` : ''}`; };
  /** Sweep-select: from a strip's body across others. A press that doesn't move is a click. */
  const sweep = (c: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button,input,select,textarea,a,[role="slider"],[role="button"],.yh-knob,.yh-fader,.lib-fader,.xl-k,.xl-slot-wrap,.xl-wgrip,.xl-vu')) return;
    e.preventDefault();
    const x0 = e.clientX, start = sel, mods = { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey };
    let moved = false;
    const mv = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 5) return;
      moved = true;
      const el = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-ch]');
      if (!el) return;
      const r = range(c, +el.dataset.ch!);
      setSel(mods.metaKey || mods.ctrlKey ? [...new Set([...start, ...r])] : r);
    };
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (!moved) select(c, mods); else anchor.current = c; };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };

  const rows = clamp(used + 1, 1, SLOTS);
  // Each strip's handlers are made once and reach the console's latest state through a ref, so
  // they never change and a memoised strip isn't re-rendered for them.
  const L = useRef({ select, sweep, openMenu, onHandle: (_c: number, _e: React.PointerEvent) => {} });
  L.current = {
    select, sweep, openMenu,
    onHandle: (c, e) => {
      // Dragging a selected strip takes the whole selection along.
      const chans = sel.includes(c) && sel.length > 1 ? flat.filter((x) => sel.includes(x)) : [c];
      const mods = { shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey };
      startMove(e, chans, chans.length > 1 ? `${chans.length} channels` : nameOf(c), undefined, () => select(c, mods));
    },
  };
  const hands = useMemo(() => new Map<number, StripHand>(), [engine]);
  const handOf = (c: number) => {
    let h = hands.get(c);
    if (!h) hands.set(c, (h = { onSelect: (e) => L.current.select(c, e), onBody: (e) => L.current.sweep(c, e), onMenu: (e) => L.current.openMenu(c, e), onHandle: (e) => L.current.onHandle(c, e) }));
    return h;
  };
  const strip = (c: number) => (
    <Strip key={c} c={c} rows={rows} selected={sel.includes(c)} moving={!!move?.chans.includes(c)} pairR={rightOf.get(c)} hand={handOf(c)} />
  );

  // Strips in order; a group stands where its first member would, its bus first, then its members
  // under one coloured bar (or the bus alone when folded), as in Ableton.
  const shownG = new Set<number>();
  const blocks: React.ReactNode[] = [];
  for (const c of flat) {
    const gi = groupOf.get(c);
    if (gi === undefined) { blocks.push(strip(c)); continue; }
    if (shownG.has(gi)) continue;
    shownG.add(gi);
    const g = engine.groups[gi], members = membersOf(gi);
    blocks.push(
      <div key={g.id} className="xl-group" data-group={gi} data-hue={g.hue} data-folded={g.folded || undefined} data-drop={move?.into === gi || undefined}
        data-moving={move?.group === gi || undefined} role="group" aria-label={`${g.name || 'Group'}, ${members.length} channels`}>
        <div className="xl-group-bar" onContextMenu={(e) => openMenu(null, e, gi)}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('.xl-group-x')) return;
            // A press on the name folds the group (its own click); anywhere else on the bar selects its channels.
            const onName = !!(e.target as HTMLElement).closest('.xl-group-name');
            startMove(e, members, g.name || 'Group', gi, () => { if (!onName) setSel(members); });
          }}
          title="Drag to move the group; click to select its channels">
          <button type="button" className="xl-group-name" aria-expanded={!g.folded} onClick={() => setG(gi)({ folded: !g.folded })}
            title={g.folded ? 'Show its channels' : 'Fold to the bus'}>{g.folded ? '▸' : '▾'} {g.name || 'Group'}</button>
          {!g.folded && <span className="xl-group-count">{members.length} ch</span>}
          <button type="button" className="xl-group-x" title="Ungroup (the channels stay as they are)" aria-label={`Ungroup ${g.name}`}
            onClick={() => { engine.ungroup(gi); changed(); }}>×</button>
        </div>
        <div className="xl-group-strips">
          <Strip c={-1} group={gi} rows={rows} />
          {!g.folded && members.map(strip)}
        </div>
      </div>,
    );
  }

  // Layout. The faders fill the height the knobs leave, until the line between them is dragged;
  // double-click it to go back to filling. A dragged line is kept as a share of that filling height
  // (in thousandths), so the faders grow and shrink with the window instead of keeping a fixed size.
  // Tracks are as wide as the slider or a dragged strip edge says.
  const DEF_TRACK = 80;
  const MIN_FADERS = 150, KEEP_KNOBS = 120, SNAP = 12;
  const share = useStored('xlive.console.faderShare', 0);
  const track = useStored('xlive.console.track', DEF_TRACK);
  // Faders (0) or knobs (1) for the levels; kept per browser like the other layout choices.
  const mode = useStored('xlive.console.rotary', 0);
  const rotary = mode.value === 1;
  const [hide, setHide] = useState<Part[]>(() => { try { const v = JSON.parse(localStorage.getItem('xlive.console.hide') ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; } });
  const toggle = (p: Part, on: boolean) => setHide((h) => { const n = on ? h.filter((x) => x !== p) : [...h, p]; try { localStorage.setItem('xlive.console.hide', JSON.stringify(n)); } catch { /* not kept */ } return n; });
  const [fill, setFill] = useState(190);
  const [viewH, setViewH] = useState(0);
  // The faders may grow past filling, but some of the knobs always stay in view above them.
  const maxLower = Math.max(fill, viewH - KEEP_KNOBS);
  const lower = share.value > 0 ? clamp(Math.round(fill * share.value / 1000), MIN_FADERS, maxLower) : fill;
  // A height in px becomes a share of the filling height; near enough to filling, it fills.
  const setLower = (px: number) => {
    const h = clamp(Math.round(px), MIN_FADERS, maxLower);
    share.set(Math.abs(h - fill) <= SNAP ? 0 : Math.max(1, Math.round(h / fill * 1000)));
  };
  const [dragging, setDragging] = useState<'split' | 'width' | null>(null);
  // (Before measure, which reads the layout these sizes make.)
  // The sizes, in a sheet of their own on just the elements that use them: a drag step restyles the
  // strips, the knobs and the fader areas (a few ms), not all ~4,000 nodes of the console (~45 ms)
  // as a variable on the console did.
  const sizes = useMemo(sizeSheet, []);
  useLayoutEffect(() => sizes.attach(), [sizes]);
  useLayoutEffect(() => {
    sizes.set(`.xl-console :is(.xl-strip, .xl-k .yh-knob) { --xl-track: ${track.value}px; } .xl-console :is(.xl-lower, .xl-split) { --xl-lower: ${lower}px; }`);
  }, [sizes, track.value, lower]);
  // How tall the faders are when they fill: the view's height less the knobs' own (measured with
  // nothing stretched), never under 150 px; past that the console scrolls.
  const measure = () => {
    const el = consoleRef.current, body = bodyRef.current, rack = rackRef.current;
    if (!el || !body || !rack) return;
    el.classList.add('xl-measure');
    const knobs = rack.offsetHeight - lower;
    el.classList.remove('xl-measure');
    const f = Math.max(MIN_FADERS, Math.floor(body.clientHeight - knobs));
    setFill((v) => (Math.abs(v - f) > 1 ? f : v));
    setViewH(body.clientHeight);
  };
  // Measured when what sets the knobs' height changes, never on a meter frame or a fader move, and
  // not on every step of a width drag or slide (once it settles): it restyles the whole console.
  const trackSettled = useSettled(track.value, 150);
  useLayoutEffect(measure, [hide.join(), trackSettled, rows, flat.length, engine.returns.length, engine.groups.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // One observer for the view's size; it calls the latest measure.
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useEffect(() => {
    const body = bodyRef.current; if (!body) return;
    const ro = new ResizeObserver(() => measureRef.current());
    ro.observe(body);
    return () => ro.disconnect();
  }, []);
  const dragSplit = (e: React.PointerEvent) => {
    const body = bodyRef.current; if (!body || e.button !== 0) return;
    e.preventDefault();
    setDragging('split');
    // Measured up from the view's foot, which stays in view: giving the faders more room than
    // there is slides the knobs up under the top edge (the console scrolls), never the names off the bottom.
    const pad = 4;
    const move = (ev: PointerEvent) => {
      const r = body.getBoundingClientRect(), bottom = r.top + body.clientHeight - pad;
      setLower(bottom - ev.clientY);
    };
    const up = () => { setDragging(null); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  };
  // The console itself never scrolls up and down: the faders and names stay where they are, and
  // the knob area above them scrolls instead. Every strip's knob area is its own scroller, kept at
  // the same position as the one being scrolled, so the strips move together.
  // Whichever knob area the person scrolls leads and the others follow it. A follower's own scroll
  // event (at the place it was moved to, or its end if it is shorter) doesn't lead back, and neither
  // does a shorter one stopping at its end when the window gets smaller.
  useEffect(() => {
    const rack = rackRef.current; if (!rack) return;
    const placed = new WeakMap<Element, number>();
    let touched = 0, lead: Element | null = null;
    // The knob area the person is scrolling: under the pointer (the split line sits over the strips),
    // or the one holding what was touched or focused.
    const input = (e: Event) => {
      const p = e as PointerEvent;
      lead = (e.target as Element).closest?.('.xl-knobs')
        ?? (p.clientX !== undefined ? document.elementsFromPoint(p.clientX, p.clientY).find((el) => el.classList.contains('xl-knobs')) ?? null : null);
      touched = performance.now();
    };
    const kinds = ['wheel', 'pointerdown', 'touchstart', 'focusin'] as const;
    for (const k of kinds) rack.addEventListener(k, input, { capture: true, passive: true });
    const onScroll = (e: Event) => {
      const t = e.target as HTMLElement;
      if (!t.classList?.contains('xl-knobs') || placed.get(t) === t.scrollTop) return;
      // Not the one being scrolled, and stopped at its end: a shorter area as the window shrank.
      const atEnd = t.scrollTop >= t.scrollHeight - t.clientHeight - 1;
      if ((t !== lead || performance.now() - touched > 1000) && atEnd) { placed.set(t, t.scrollTop); return; }
      placed.set(t, t.scrollTop);
      for (const k of rack.querySelectorAll<HTMLElement>('.xl-knobs')) {
        if (k === t || k.scrollTop === t.scrollTop) continue;
        k.scrollTop = t.scrollTop;
        placed.set(k, k.scrollTop);
      }
    };
    rack.addEventListener('scroll', onScroll, true);
    return () => { for (const k of kinds) rack.removeEventListener(k, input, true); rack.removeEventListener('scroll', onScroll, true); };
  }, []);
  const widthDown = (e: React.PointerEvent) => {
    const rack = rackRef.current; if (!rack || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const el = (e.currentTarget as HTMLElement).closest('.xl-strip') as HTMLElement;
    // Every track before this one (and this one) grows by the same amount, so this edge follows the pointer.
    const all = [...rack.querySelectorAll<HTMLElement>('.xl-strip')];
    const n = Math.max(1, all.indexOf(el) + 1 - (el.classList.contains('xl-strip-master') ? 0 : 0));
    const x0 = e.clientX, w0 = track.value;
    setDragging('width');
    const move = (ev: PointerEvent) => track.set(clamp(Math.round(w0 + (ev.clientX - x0) / n), 56, 160));
    const up = () => { setDragging(null); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const layout = useMemo(() => ({ widthDown }), [track.value]); // eslint-disable-line react-hooks/exhaustive-deps

  const [viewOpen, setViewOpen] = useState(false);
  const viewAnchor = useRef<HTMLSpanElement>(null);

  const hint = 'Click strips to select, ⇧ a range, ⌘ more; drag a name to move it. Right-click for more.';
  // The console's own controls: grouping, hidden channels, returns, view, track width. They sit in the
  // app bar (toolSlot) so the strips get the whole height; with no slot, a thin row above the strips.
  const bar = (
    <div className="xl-ctools" role="toolbar" aria-label="Console" data-slot={toolSlot ? true : undefined}>
      {selShown.length > 0
        ? <Text role="caption" tone="secondary" tabular className="xl-ctools-hint" title={hint}>{selShown.length} sel</Text>
        : <Button label="i" size="icon" variant="quiet" name="Selecting strips" tip={hint} />}
      {selShown.length > 1 && <Button label={`Group ${selShown.length}`} variant="primary" onPress={groupSel} tip="⌘G" />}
      {inGroup && <Button label="Ungroup" variant="quiet" onPress={ungroupSel} tip="⇧⌘G" />}
      {selShown.length > 0 && <Button label="Clear" variant="quiet" onPress={() => setSel([])} tip="Esc" />}
      {hidden && hidden.length > 0 && onStem && <HiddenChip engine={engine} hidden={hidden} onShow={(cs) => onStem(cs, true)} />}
      {engine.returns.length < MAX_RETURNS && (
        <Button label="+ Return" variant="quiet" onPress={() => { engine.addReturn(); changed(); }} tip="Add a return track" />
      )}
      <span ref={viewAnchor} className="xl-view-chip">
        <Button label={hide.length ? `View ${PARTS.length - hide.length}/${PARTS.length}` : 'View'} symbol="caret" variant="quiet" popup="menu" expanded={viewOpen}
          onPress={() => setViewOpen((o) => !o)} tip="Which parts of the strips show" />
        {viewOpen && (
          <Popover anchor={viewAnchor} label="Show on the strips" role="dialog" className="xl-panel xl-view-panel" onDismiss={() => setViewOpen(false)}>
            <Text role="caption" tone="muted">Show on the strips</Text>
            {PARTS.map(([p, label]) => <Checkbox key={p} checked={!hide.includes(p)} onChange={(on) => toggle(p, on)}>{label}</Checkbox>)}
            <Button label="Faders fill the height" variant="quiet" disabled={rotary || share.value <= 0} onPress={() => share.set(0)} tip="Or double-click the line above the faders" />
          </Popover>
        )}
      </span>
      <Segmented label="Level controls" items={['Faders', 'Knobs']} index={rotary ? 1 : 0} onChange={(i) => mode.set(i ? 1 : 0)} />
      <label className="xl-ctools-width" title={`Track width ${track.value} px (or drag any strip's right edge)`}>
        <span aria-hidden>↔</span>
        <input type="range" min={56} max={160} step={2} value={track.value} aria-label="Track width" onChange={(e) => track.set(+e.target.value)} />
      </label>
    </div>
  );
  const tools = toolSlot ? createPortal(bar, toolSlot) : bar;

  return (
    <Layout.Provider value={layout}>
    <Rotary.Provider value={rotary}>
    <div ref={consoleRef} className="xl-console" data-mode={rotary ? 'rotary' : undefined} data-grouped={engine.groups.length ? true : undefined} data-dragging={dragging || undefined} data-moving={move ? true : undefined}
      data-hide={hide.join(' ') || undefined}>
      {tools}
      {/* Scrolls sideways only; up and down, the strips' knob areas scroll (together), not the console. */}
      <div className="xl-console-body" ref={bodyRef}>
        <div className="xl-rack" ref={rackRef} onPointerDown={(e) => { if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('xl-strips')) setSel([]); }}>
          <div className="xl-strips">{blocks}</div>
          <div className="xl-bus">
            {engine.returns.map((_, r) => (
              <Return key={r} r={r} rows={rows} />
            ))}
            <Master rows={rows} />
          </div>
          {!rotary && <div className="xl-split" role="separator" aria-orientation="horizontal" aria-label="Knobs and faders: drag to resize" tabIndex={0}
            aria-valuenow={lower} aria-valuemin={MIN_FADERS} aria-valuemax={maxLower} onPointerDown={dragSplit}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') { e.preventDefault(); setLower(lower + 10); }
              if (e.key === 'ArrowDown') { e.preventDefault(); setLower(lower - 10); }
              if (e.key === 'Home' || e.key === 'Enter') { e.preventDefault(); share.set(0); }
            }}
            onDoubleClick={() => share.set(0)} title="Drag to give the faders or the knobs more room (double-click: faders fill the height)" />}
          {move && move.line !== null && <i className="xl-drop-line" style={{ left: move.line }} />}
        </div>
      </div>
      {move && <span className="xl-drag-ghost" style={{ left: move.x, top: move.y }}>{move.label}{move.into !== undefined ? ` → ${engine.groups[move.into]?.name || 'Group'}` : ''}</span>}
      {menu && (
        <Popover anchor={{ left: menu.x, top: menu.y, bottom: menu.y }} label="Strip" role="menu" className="xl-panel xl-menu" onDismiss={() => setMenu(null)}>
          <div className="xl-menu-list">
            <button type="button" role="menuitem" className="xl-menu-row" autoFocus disabled={!selShown.length} onClick={() => { setMenu(null); groupSel(); }}>
              <span>{menu.group !== undefined ? 'Regroup' : `Group ${selShown.length > 1 ? `${selShown.length} channels` : nameOf(selShown[0] ?? 0)}`}</span><span className="xl-menu-note">⌘G</span>
            </button>
            {inGroup && (
              <button type="button" role="menuitem" className="xl-menu-row" onClick={() => { setMenu(null); leaveGroups(selShown); setSel([]); changed(); }}>
                <span>Take out of group</span>
              </button>
            )}
            {(inGroup || menu.group !== undefined) && (
              <button type="button" role="menuitem" className="xl-menu-row" onClick={() => { setMenu(null); ungroupSel(); }}>
                <span>Ungroup</span><span className="xl-menu-note">⇧⌘G</span>
              </button>
            )}
            <button type="button" role="menuitem" className="xl-menu-row" onClick={() => { setMenu(null); setSel(visible); }}>
              <span>Select all</span><span className="xl-menu-note">⌘A</span>
            </button>
            {onOrder && order && order.length > 0 && (
              <button type="button" role="menuitem" className="xl-menu-row" onClick={() => { setMenu(null); onOrder([]); }}>
                <span>Back to channel order</span>
              </button>
            )}
          </div>
        </Popover>
      )}
    </div>
    </Rotary.Provider>
    </Layout.Provider>
  );
}

/** A number kept in local storage (per browser / per app), for layout preferences. */
/** `v`, once it has stopped changing for `ms`. */
function useSettled<T>(v: T, ms: number) {
  const [settled, set] = useState(v);
  useEffect(() => { const id = window.setTimeout(() => set(v), ms); return () => window.clearTimeout(id); }, [v, ms]);
  return settled;
}

/** A stylesheet of the console's own, for its sizes: a constructed sheet where there are those (a
 *  change to it restyles only what its rules match), else a <style> element. */
function sizeSheet(): { set(css: string): void; attach(): () => void } {
  try {
    const sh = new CSSStyleSheet();
    return {
      set: (css) => sh.replaceSync(css),
      attach: () => {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sh];
        return () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== sh); };
      },
    };
  } catch {
    const el = document.createElement('style');
    return { set: (css) => { el.textContent = css; }, attach: () => { document.head.appendChild(el); return () => el.remove(); } };
  }
}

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
