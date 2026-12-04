// A mix as xlive[flow] keeps it: every channel strip, the return tracks and the master. The same
// shape drives the browser's Web Audio console (console.ts) and the desktop app's native one
// (native.ts, where third-party plug-ins can sit in the insert slots).

/** One insert slot's contents: one of the console's own effects, or an Audio Unit / VST3. */
export interface InsertState {
  id: string;
  kind: 'builtin' | 'au' | 'vst3';
  /** builtin: 'reverb' | 'delay'; au: 'type:sub:manu'; vst3: bundle path (#class id). */
  plugin: string;
  name: string;
  vendor?: string;
  bypass: boolean;
  /** A built-in's controls (and its dry/wet `mix`, 0–100). */
  params: Record<string, number>;
  /** A plug-in's saved state, base64. */
  state?: string;
}

export interface StripState {
  name: string;
  trim: number; // dB, -24…+24
  comp: number; // one-knob compressor, 0 (off)…100
  /** The compressor in or out of circuit (its setting kept), to A/B it like the EQ. */
  compOn: boolean;
  /** The EQ bands' gains, dB ±18: an 88R-style LF shelf, MF peak and HF shelf. */
  high: number; mid: number; low: number;
  /** Where the bands sit (Hz), the MF's Q, and the EQ in or out of circuit. */
  lfFreq: number; mfFreq: number; mfQ: number; hfFreq: number; eqOn: boolean;
  /** Input keys: an 80 Hz low cut, and polarity. */
  locut: boolean; phase: boolean;
  filter: number; // -100 (low-pass)…0 (off)…+100 (high-pass)
  /** -100…+100: pan on a mono strip; balance on a linked stereo pair (-100 keeps only L). */
  pan: number;
  /** A linked pair's stereo width, 0 (mono)…100 (as recorded)…200. */
  width: number;
  /** Post-fader send to each return, 0…100. */
  sends: number[];
  /** Pro Tools' place: after the channel's EQ and compressor, before the fader. */
  inserts: InsertState[];
  fader: number; // 0…127; 100 = unity
  mute: boolean; solo: boolean;
  /** Desktop app: the device output it also goes to, from 0 (a pair or group bus takes two). */
  direct?: number | null;
  /** Desktop app: whether it still feeds its group or the master (true when unset). */
  toMaster?: boolean;
}

/** A return track: whatever its inserts make of the sends, then its fader. */
export interface ReturnState {
  name: string; fader: number; mute: boolean; inserts: InsertState[];
  /** Its own shelves after the inserts (dB), and balance -100…100. */
  lf: number; hf: number; bal: number;
  /** Desktop app: its direct out (a pair, from this output) and whether it still feeds the master. */
  direct?: number | null; toMaster?: boolean;
}
/** The master: a mastering chain, top to bottom, each section with its IN key. */
export interface MasterState {
  fader: number;
  inOn: boolean; trim: number; hpf: number; drive: number;
  eqOn: boolean; low: number; lowF: number; mid: number; midF: number; air: number; airF: number;
  compOn: boolean; thresh: number; ratio: number; attack: number; release: number; makeup: number;
  imageOn: boolean; width: number; mono: boolean;
  limitOn: boolean; out: number; ceiling: number;
}

/**
 * A group track, Ableton's: its member channels sum into a bus that is a whole channel strip of
 * its own (inserts, trim, EQ, comp, sends, pan, fader) on the way to the master. Folded, the
 * console shows the bus alone.
 */
export interface GroupState { id: string; name: string; hue: 1 | 2 | 3 | 4 | 5; members: number[]; folded: boolean; bus: StripState }

/** Two channels linked in the Channels view, [L, R]: one stereo strip, with L's settings, runs both. */
export type Link = [number, number];

export interface MixSnapshot {
  version: 2; strips: StripState[]; returns: ReturnState[]; groups?: GroupState[]; master: MasterState;
  /** The stereo pairs this mix was made with (older mixes have none). */
  links?: Link[];
  /** Channels switched off (unchecked in the Channels view): silent, settings kept. */
  off?: number[];
  /** Desktop app: where the direct outs are taken from (pre-fader when unset). */
  tap?: Tap;
}
/** A direct out's tap point: the track as recorded, after the channel's processing (before its fader), or after fader and mute. */
export type Tap = 'raw' | 'pre' | 'post';

/** How many insert slots a strip shows (Pro Tools' A–E). */
export const SLOTS = 5;
export const MAX_RETURNS = 8;

export const STRIP: StripState = {
  name: '', trim: 0, comp: 0, compOn: true, high: 0, mid: 0, low: 0, lfFreq: 100, mfFreq: 1200, mfQ: 0.7, hfFreq: 8000, eqOn: true, locut: false, phase: false,
  filter: 0, pan: 0, width: 100, sends: [], inserts: [], fader: 100, mute: false, solo: false,
};
export const MASTER: MasterState = {
  fader: 100,
  inOn: true, trim: 0, hpf: 20, drive: 0,
  eqOn: true, low: 0, lowF: 80, mid: 0, midF: 1000, air: 0, airF: 12000,
  compOn: true, thresh: 0, ratio: 2, attack: 10, release: 200, makeup: 0,
  imageOn: true, width: 100, mono: false,
  limitOn: true, out: 0, ceiling: -1,
};
export const RETURN: Omit<ReturnState, 'inserts'> = { name: '', fader: 100, mute: false, lf: 0, hf: 0, bal: 0 };

export const uid = () => Math.random().toString(36).slice(2, 10);

/** The console's own effects and their controls. */
export const BUILTINS = {
  reverb: { name: 'Reverb', params: { decay: 2.2, tone: 55, size: 100, pre: 0, freeze: 0 } },
  delay: { name: 'Delay', params: { time: 375, feedback: 30, tone: 45, ping: 0, freeze: 0 } },
} as const;
export type BuiltinId = keyof typeof BUILTINS;

export function builtin(id: BuiltinId, onReturn: boolean): InsertState {
  // Wet only on a return; a blend when it's inserted on a channel.
  return { id: uid(), kind: 'builtin', plugin: id, name: BUILTINS[id].name, bypass: false, params: { ...BUILTINS[id].params, mix: onReturn ? 100 : 30 } };
}

/** Ableton's default set: two returns, a reverb and a delay. */
export function defaultReturns(): ReturnState[] {
  return [
    { ...RETURN, name: 'Reverb', inserts: [builtin('reverb', true)] },
    { ...RETURN, name: 'Delay', inserts: [builtin('delay', true)] },
  ];
}

/** Returns are lettered like Ableton's: A, B, C… */
export const letter = (r: number) => String.fromCharCode(65 + r);

/** Fader position to gain: 100 is unity, 127 about +6 dB, 0 silence (mix[flow]'s cubic taper). */
export const faderGain = (v: number) => (Math.max(0, v) / 100) ** 3;
export const faderDb = (v: number) => (v <= 0 ? '-∞' : (20 * Math.log10(faderGain(v))).toFixed(1));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Old = any;
/** A mix saved before returns were generic (fixed reverb and delay) comes back as two returns. */
export function migrate(m: Old): MixSnapshot | null {
  if (!m || typeof m !== 'object') return null;
  if (m.version === 2) {
    return {
      version: 2,
      strips: (m.strips ?? []).map((x: Old) => ({ ...STRIP, ...x, sends: [...(x.sends ?? [])], inserts: [...(x.inserts ?? [])] })),
      returns: (m.returns ?? defaultReturns()).map((r: Old) => ({ ...RETURN, ...r, inserts: [...(r.inserts ?? [])] })),
      groups: (m.groups ?? []).map((g: Old) => ({ ...g, members: [...(g.members ?? [])], bus: { ...STRIP, ...g.bus, sends: [...(g.bus?.sends ?? [])], inserts: [...(g.bus?.inserts ?? [])] } })),
      master: { ...MASTER, ...(m.master ?? {}) },
      links: Array.isArray(m.links) ? m.links.filter((l: Old) => Array.isArray(l) && l.length === 2).map((l: Old) => [l[0], l[1]] as Link) : [],
      ...(m.tap === 'raw' || m.tap === 'pre' || m.tap === 'post' ? { tap: m.tap as Tap } : {}),
    };
  }
  const o = m.master ?? {};
  const [rv, dl] = defaultReturns();
  rv.fader = o.reverbReturn ?? 100; rv.mute = !!o.reverbMute;
  Object.assign(rv.inserts[0].params, { decay: o.reverbDecay ?? 2.2, tone: o.reverbTone ?? 55 });
  dl.fader = o.delayReturn ?? 100; dl.mute = !!o.delayMute;
  Object.assign(dl.inserts[0].params, { time: o.delayTime ?? 375, feedback: o.delayFeedback ?? 30, tone: o.delayTone ?? 45 });
  return {
    version: 2,
    strips: (m.strips ?? []).map((x: Old) => {
      const { reverb, delay, ...rest } = x;
      return { ...STRIP, ...rest, sends: [reverb ?? 0, delay ?? 0], inserts: [] };
    }),
    returns: [rv, dl],
    master: { ...MASTER, fader: o.fader ?? 100 },
  };
}

/** Peak levels, 0–1: each strip post-fader, each return, the master after the limiter. */
export interface Levels {
  strips: number[]; returns: number[]; groups: number[]; master: number;
  /** Compressor gain reduction (dB) per channel and group bus; the master's two sides (peak and
   *  RMS for the VUs), its bus compressor's reduction, and momentary loudness (LUFS). */
  gr?: number[]; groupGr?: number[];
  /** How hard each EQ band (LF, MF, HF) is working, 0–1, per channel and group bus. */
  eq?: [number, number, number][]; groupEq?: [number, number, number][]; lr?: [number, number]; vu?: [number, number]; masterGr?: number; lufs?: number;
}

/** What the transport needs from a console's player. */
export interface PlayerLike {
  readonly duration: number;
  readonly isPlaying: boolean;
  position(): number;
  play(from?: number): Promise<void> | void;
  pause(): void;
  seek(seconds: number): void;
  onEnded?: () => void;
  onError?: (e: Error) => void;
}

/** A console, browser or native: the UI only talks to this. */
export interface MixEngine {
  readonly native: boolean;
  readonly player: PlayerLike;
  strips: StripState[];
  returns: ReturnState[];
  groups: GroupState[];
  masterState: MasterState;
  /** Linked stereo pairs, fixed for this console's life (a relink builds a new console). */
  readonly links: Link[];
  /** Channels switched off (unchecked in the Channels view): silent and off the console, settings kept. */
  readonly off: number[];
  setOff(channels: number[]): void;
  /** Desktop app: the direct outs' tap point. */
  tap?: Tap;
  setTap?(t: Tap): void;
  /** Inserts that couldn't load, by id, with why. */
  failed: Record<string, string>;
  /** Called when something changes underneath the UI (a plug-in failed to load, playback ended). */
  onUpdate?: () => void;
  set(c: number, patch: Partial<StripState>): void;
  setReturn(r: number, patch: Partial<ReturnState>): void;
  addReturn(name?: string): void;
  removeReturn(r: number): void;
  setMaster(patch: Partial<MasterState>): void;
  setGroup(g: number, patch: Partial<Omit<GroupState, 'bus'>> & { bus?: Partial<StripState> }): void;
  /** Group these channels (taking them out of any group they were in); returns the new group's index. */
  group(members: number[], name?: string): number;
  ungroup(g: number): void;
  reset(c: number): void;
  snapshot(): MixSnapshot;
  /** The snapshot with every plug-in's current state in it, for saving. */
  saveable(): Promise<MixSnapshot>;
  restore(m: MixSnapshot): void;
  levels(): Levels;
  /** Open a plug-in insert's own editor window (desktop app). */
  openEditor?(id: string): Promise<void>;
  close(): void;
}

/** Mixes are kept in this browser's (or the app's) storage, one per recording, never on the card. */
const mixKey = (sessionId: string) => `xlive.mix.${sessionId}`;
export function loadMix(sessionId: string): MixSnapshot | null {
  try { const v = localStorage.getItem(mixKey(sessionId)); return v ? migrate(JSON.parse(v)) : null; } catch { return null; }
}
export function saveMix(sessionId: string, m: MixSnapshot) {
  try { localStorage.setItem(mixKey(sessionId), JSON.stringify(m)); return true; } catch { return false; }
}
export function forgetMix(sessionId: string) { try { localStorage.removeItem(mixKey(sessionId)); } catch { /* nothing kept */ } }

/** Every strip with a send for every return, so the arrays line up. */
export function fitSends(strips: StripState[], returns: number) {
  for (const s of strips) { s.sends = Array.from({ length: returns }, (_, r) => s.sends[r] ?? 0); }
}

/** A new group of `members` (in channel order), named and coloured to stand apart from `others`. */
export function newGroup(members: number[], others: GroupState[], returns: number, name?: string): GroupState {
  const used = new Set(others.map((g) => g.hue));
  const hue = (([1, 2, 3, 4, 5] as const).find((h) => !used.has(h)) ?? (((others.length % 5) + 1) as 1 | 2 | 3 | 4 | 5));
  return { id: uid(), name: name ?? `Group ${others.length + 1}`, hue, members: [...members].sort((a, b) => a - b), folded: false, bus: { ...STRIP, sends: Array(returns).fill(0), inserts: [] } };
}

/** Take `members` out of every group in `gs`, dropping groups left empty. */
export function withoutMembers(gs: GroupState[], members: number[]) {
  const out = new Set(members);
  return gs.map((g) => ({ ...g, members: g.members.filter((c) => !out.has(c)) })).filter((g) => g.members.length);
}

/** A starting fader that leaves room when a whole band sums. */
export function startFader(live: number) { return Math.min(100, Math.round(100 * Math.pow(1 / Math.sqrt(Math.max(1, live)), 1 / 3) * 1.2)); }

/**
 * A saved mix brought in line with the stereo links the Channels view has now. A pair's settings
 * live once, on its first (L) channel: a newly linked pair takes L's settings as they are (R's wait,
 * untouched, in case it's unlinked again); a pair that was unlinked since gives its settings to both
 * channels (R keeps its own name, and gets its own copies of the inserts).
 */
export function withLinks(m: MixSnapshot, links: Link[]): MixSnapshot {
  const now = new Set(links.map(([a, b]) => `${a}:${b}`));
  const strips = m.strips.map((x) => ({ ...x }));
  for (const [a, b] of m.links ?? []) {
    if (now.has(`${a}:${b}`) || !strips[a] || !strips[b]) continue;
    const from = strips[a];
    strips[b] = {
      ...structuredClone(from), name: strips[b].name, solo: false,
      inserts: from.inserts.map((i) => ({ ...structuredClone(i), id: uid() })),
    };
  }
  return { ...m, strips, links: links.map(([a, b]) => [a, b] as Link) };
}

/** A pair's name for its scribble strip: "Keys L" / "Keys R" read as "Keys"; the same name once. */
export function pairName(l: string, r: string): string {
  const side = /^(.*?)(?:[\s._-]+[lr]|[\s._-]*(?:left|right))$/i;
  const a = side.exec(l.trim())?.[1] ?? l.trim(), b = side.exec(r.trim())?.[1] ?? r.trim();
  if (a && a.toLowerCase() === b.toLowerCase()) return a;
  return [l.trim(), r.trim()].filter(Boolean).join(' / ');
}
