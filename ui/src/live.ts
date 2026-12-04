import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { GroupState, Levels, MasterState, MixEngine, PlayerLike, ReturnState, StripState } from './audio/mix';

/**
 * The live bus: one desk per open session that everything listens to, through two hooks.
 *
 * - `useConsole(pick)`: the whole desk. `pick` chooses what this component shows from it (the
 *   second on the clock, playing or not, the layout's version) and the component re-renders only
 *   when that value changes. The desk it returns also takes frame listeners (`desk.onFrame`), for
 *   what moves continuously, meters and playheads: they write to the DOM themselves and never render.
 * - `useTrack(id)`: one track's settings and how to change them (`ch3`, `ret0`, `grp1`, `master`).
 *   Only the components holding that track re-render when it changes.
 *
 * One clock (requestAnimationFrame) reads the player and the console's levels once per frame and
 * publishes them, so a playing session re-renders nothing on its own: React hears of the clock once
 * a second, not sixty times, and of a fader only in that fader's strip.
 */

export interface Frame {
  /** Seconds into the session. */
  t: number;
  /** The same, as a share of the session (0–1), for the playheads. */
  at: number;
  playing: boolean;
  /** The console's levels this frame, while playing (none when stopped, or without a console). */
  levels: Levels | null;
}

/** What `useConsole` can pick from: the latest frame, and the layout's version (which strips,
 *  groups and returns there are, and in what order), which changes when any of that does. */
export interface DeskState extends Frame { layout: number }

/** A track: a channel strip (`ch3`, by channel), a return (`ret0`), a group's bus (`grp1`), the master. */
export type TrackId = `ch${number}` | `ret${number}` | `grp${number}` | 'master';

type Fn = () => void;

export class Desk {
  frame: Frame = { t: 0, at: 0, playing: false, levels: null };
  /** Told after every change to the mix (the app saves it a moment later). */
  onChange?: () => void;
  /** Told when a channel's name changes (the Channels view shows it too). */
  onName?: (c: number, name: string) => void;

  private frames = new Set<(f: Frame) => void>();
  private versions = new Map<string, number>();
  private tracks = new Map<string, Set<Fn>>();
  private raf = 0;
  private still = 0;
  private state: DeskState = { ...this.frame, layout: 0 };

  constructor(readonly player: PlayerLike | null, readonly engine: MixEngine | null, readonly duration: number) {
    // A change from underneath (a plug-in failed, playback ended) can touch anything.
    if (engine) engine.onUpdate = () => this.touch('layout');
  }

  /** Every frame, outside React; returns how to stop. Called once at once with the latest frame. */
  onFrame(fn: (f: Frame) => void) { this.frames.add(fn); fn(this.frame); return () => { this.frames.delete(fn); }; }

  /** The desk as `useConsole` picks from it (the same object until something changes). */
  snapshot() { return this.state; }

  start() {
    if (this.raf) return;
    const tick = () => { this.publish(); this.raf = requestAnimationFrame(tick); };
    this.raf = requestAnimationFrame(tick);
  }

  stop() { cancelAnimationFrame(this.raf); this.raf = 0; if (this.engine?.onUpdate) this.engine.onUpdate = undefined; }

  private publish() {
    const p = this.player, prev = this.frame;
    const playing = !!p?.isPlaying, t = p ? p.position() : 0;
    // Stopped and still: a frame or two to settle (meters back to rest), then quiet until it moves.
    if (!playing && !prev.playing && t === prev.t) { if (++this.still > 2) return; } else this.still = 0;
    this.frame = { t, at: t / (this.duration || 1), playing, levels: playing && this.engine ? this.engine.levels() : null };
    this.state = { ...this.frame, layout: this.state.layout };
    for (const fn of this.frames) fn(this.frame);
  }

  // ---- tracks

  version(id: string) { return (this.versions.get(id) ?? 0) * 1e6 + this.state.layout; }

  subscribe(id: string, fn: Fn) {
    let s = this.tracks.get(id);
    if (!s) this.tracks.set(id, (s = new Set()));
    s.add(fn);
    const off = this.onLayout(fn);
    return () => { s.delete(fn); off(); };
  }

  private layoutFns = new Set<Fn>();
  /** Told when the layout changes (`useConsole` listens here and to the frames). */
  onLayout(fn: Fn) { this.layoutFns.add(fn); return () => { this.layoutFns.delete(fn); }; }

  /** Mark tracks changed (`ch3`, `master`), or the whole layout (`layout`), and tell their holders. */
  touch(...ids: string[]) {
    const fns = new Set<Fn>();
    for (const id of ids) {
      if (id === 'layout') { this.state = { ...this.state, layout: this.state.layout + 1 }; this.layoutFns.forEach((f) => fns.add(f)); }
      else { this.versions.set(id, (this.versions.get(id) ?? 0) + 1); this.tracks.get(id)?.forEach((f) => fns.add(f)); }
    }
    fns.forEach((f) => f());
    this.onChange?.();
  }

  setStrip(c: number, p: Partial<StripState>) {
    this.engine?.set(c, p);
    if ('name' in p) this.onName?.(c, p.name ?? '');
    this.touch(`ch${c}`);
  }
  setReturn(r: number, p: Partial<ReturnState>) {
    this.engine?.setReturn(r, p);
    // A return's name is on every strip's send knobs too.
    this.touch('name' in p ? 'layout' : `ret${r}`);
  }
  setGroup(g: number, p: Parameters<MixEngine['setGroup']>[1]) {
    this.engine?.setGroup(g, p);
    // The bus's own settings stay in its strip; the group's name, members and fold are the layout's.
    this.touch(Object.keys(p).every((k) => k === 'bus') ? `grp${g}` : 'layout');
  }
  setMaster(p: Partial<MasterState>) { this.engine?.setMaster(p); this.touch('master'); }
}

const DeskContext = createContext<Desk | null>(null);
export const DeskProvider = DeskContext.Provider;

/** The desk for this session's player and console, its clock running while it's mounted.
 *  Give it to `DeskProvider`; everything under it listens through `useConsole` and `useTrack`. */
export function useDesk(player: PlayerLike | null, engine: MixEngine | null, duration: number): Desk {
  const desk = useMemo(() => new Desk(player, engine, duration), [player, engine, duration]);
  useEffect(() => { desk.start(); return () => desk.stop(); }, [desk]);
  return desk;
}

const NONE = (): null => null;

/**
 * The desk, and a value picked from it: the component re-renders only when the picked value
 * changes (compared with ===, so pick a number, a boolean or a string). Without a pick it never
 * re-renders from the desk; use `desk.onFrame` for what moves every frame.
 */
export function useConsole<T extends string | number | boolean | null = null>(pick: (s: DeskState) => T = NONE as () => T): [T, Desk] {
  const desk = useContext(DeskContext);
  if (!desk) throw new Error('useConsole needs a DeskProvider above it');
  const ref = useRef(pick);
  ref.current = pick;
  const v = useSyncExternalStore(
    (fn) => { const a = desk.onFrame(fn), b = desk.onLayout(fn); return () => { a(); b(); }; },
    () => ref.current(desk.snapshot()),
  );
  return [v, desk];
}

/** The desk if there is one (the transport bar shows before a console exists). */
export function useDeskMaybe() { return useContext(DeskContext); }

type Held<I extends TrackId> =
  I extends 'master' ? { x: MasterState; set(p: Partial<MasterState>): void } :
  I extends `ret${number}` ? { x: ReturnState; set(p: Partial<ReturnState>): void } :
  I extends `grp${number}` ? { x: GroupState; set(p: Parameters<MixEngine['setGroup']>[1]): void } :
  { x: StripState; set(p: Partial<StripState>): void };

/** One track's settings and how to change them; re-renders when that track (or the layout) changes. */
export function useTrack<I extends TrackId>(id: I): Held<I> {
  const desk = useContext(DeskContext);
  const engine = desk?.engine;
  if (!desk || !engine) throw new Error('useTrack needs a console under a DeskProvider');
  useSyncExternalStore((fn) => desk.subscribe(id, fn), () => desk.version(id));
  const n = +id.replace(/^\D+/, '');
  const held =
    id === 'master' ? { x: engine.masterState, set: (p: Partial<MasterState>) => desk.setMaster(p) } :
    id.startsWith('ret') ? { x: engine.returns[n], set: (p: Partial<ReturnState>) => desk.setReturn(n, p) } :
    id.startsWith('grp') ? { x: engine.groups[n], set: (p: Parameters<MixEngine['setGroup']>[1]) => desk.setGroup(n, p) } :
    { x: engine.strips[n], set: (p: Partial<StripState>) => desk.setStrip(n, p) };
  return held as Held<I>;
}
