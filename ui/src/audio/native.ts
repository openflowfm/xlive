// The desktop app's console: the same mix as the browser's (mix.ts), run by the Rust engine
// (src-tauri/src/mixer) so Audio Units and VST3s can sit in the insert slots. This side keeps the
// mix and sends it over whenever it changes; the engine plays it and reports position and meters.
import {
  MASTER, RETURN, STRIP, defaultReturns, fitSends, newGroup, startFader, uid, withoutMembers,
  type GroupState, type Levels, type Link, type MasterState, type MixEngine, type MixSnapshot, type PlayerLike, type ReturnState, type StripState, type Tap,
} from './mix';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const T = (window as any).__TAURI__;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const invoke = <R = unknown>(cmd: string, args?: Record<string, unknown>): Promise<R> => T.core.invoke(cmd, args);

export const nativeAvailable = !!T?.core?.invoke;

export interface PluginInfo { kind: 'au' | 'vst3'; id: string; name: string; vendor: string }
let pluginList: Promise<PluginInfo[]> | null = null;
/** The effect plug-ins on this machine (scanned once; `refresh` scans again). */
export function plugins(refresh = false): Promise<PluginInfo[]> {
  if (!nativeAvailable) return Promise.resolve([]);
  if (refresh || !pluginList) pluginList = invoke<PluginInfo[]>('plugin_list', { refresh }).catch(() => []);
  return pluginList;
}

/** Every insert in a mix: channels, returns and group buses. */
const inserts = (m: { strips: StripState[]; returns: ReturnState[]; groups?: GroupState[] }) =>
  [...m.strips.flatMap((s) => s.inserts), ...m.returns.flatMap((r) => r.inserts), ...(m.groups ?? []).flatMap((g) => g.bus.inserts)];

interface Status extends Levels { position: number; playing: boolean; ended: boolean; outputNote?: string | null }

class NativePlayer implements PlayerLike {
  onEnded?: () => void;
  onError?: (e: Error) => void;
  private pos = 0; private at = performance.now(); private playing = false;
  constructor(private c: NativeConsole, readonly duration: number) {}
  get isPlaying() { return this.playing; }
  position() { return Math.min(this.duration, this.pos + (this.playing ? (performance.now() - this.at) / 1000 : 0)); }
  /** From the engine's report. */
  update(s: Status) {
    this.pos = s.position; this.at = performance.now();
    if (s.ended) { this.playing = false; this.pos = 0; this.onEnded?.(); } else this.playing = s.playing;
  }
  async play(from = this.position()) {
    this.pos = from; this.at = performance.now(); this.playing = true;
    try { await this.c.call('mixer_play', { from }); } catch (e) { this.playing = false; this.onError?.(new Error(String(e))); }
  }
  pause() { this.pos = this.position(); this.playing = false; void this.c.call('mixer_pause').catch(() => {}); }
  seek(seconds: number) { this.pos = Math.max(0, Math.min(this.duration, seconds)); this.at = performance.now(); void this.c.call('mixer_seek', { to: this.pos }).catch(() => {}); }
}

export class NativeConsole implements MixEngine {
  readonly native = true;
  readonly player: NativePlayer;
  strips: StripState[];
  returns: ReturnState[] = defaultReturns();
  groups: GroupState[] = [];
  masterState: MasterState = { ...MASTER };
  failed: Record<string, string> = {};
  onUpdate?: () => void;
  /** Where it's playing isn't what Settings asked for (the device is gone, or lacks that pair). */
  onOutputNote?: (note: string) => void;
  private outputNote: string | null = null;
  private token = uid();
  private ready: Promise<unknown>;
  private sending = false; private dirty = false;
  private timer: number;
  private meters: Levels = { strips: [], returns: [], groups: [], master: 0 };
  private closed = false;
  /** Inserts the engine already has: their saved state (it can be large) needn't go again. */
  private sent = new Set<string>();

  /** Linked stereo pairs: the engine runs each through its L strip (see mixer/mod.rs). */
  readonly links: Link[];
  off: number[] = [];
  tap: Tap = 'pre';

  constructor(path: string, s: { channels: number; duration: number }, live: number[], names: string[] = [], links: Link[] = []) {
    this.links = links.map(([a, b]) => [a, b] as Link);
    this.player = new NativePlayer(this, s.duration);
    this.strips = Array.from({ length: s.channels }, (_, i) => ({ ...STRIP, name: names[i] ?? '', sends: [], inserts: [] }));
    for (const c of live) this.strips[c].fader = startFader(live.length);
    fitSends(this.strips, this.returns.length);
    this.ready = invoke<Record<string, string>>('mixer_open', { token: this.token, path, live, mix: this.outgoing() })
      .then((f) => this.took(f)).catch((e) => this.player.onError?.(new Error(String(e))));
    this.timer = window.setInterval(() => this.poll(), 50);
  }

  /** A command for this console (the engine ignores it once another console has opened). */
  call<R>(cmd: string, args: Record<string, unknown> = {}) { return this.ready.then(() => invoke<R>(cmd, { token: this.token, ...args })); }

  private async poll() {
    if (this.closed) return;
    try {
      const s = await this.call<Status>('mixer_status');
      const was = this.player.isPlaying;
      const note = s.outputNote ?? null;
      if (note !== this.outputNote) { this.outputNote = note; if (note) this.onOutputNote?.(note); }
      this.player.update(s);
      this.meters = { strips: s.strips, returns: s.returns, groups: s.groups ?? [], master: s.master, gr: s.gr, groupGr: s.groupGr, eq: s.eq, groupEq: s.groupEq, lr: s.lr, vu: s.vu, masterGr: s.masterGr, lufs: s.lufs };
      if (was !== this.player.isPlaying) this.onUpdate?.();
    } catch { /* not open yet, or replaced */ }
  }

  private took(failed: Record<string, string>) {
    const before = JSON.stringify(this.failed);
    this.failed = failed ?? {};
    if (JSON.stringify(this.failed) !== before) this.onUpdate?.();
  }

  /** Send the mix: at most one call in flight, the latest state always following it. */
  private push() {
    if (this.closed) return;
    if (this.sending) { this.dirty = true; return; }
    this.sending = true;
    void this.call<Record<string, string>>('mixer_apply', { mix: this.outgoing() })
      .then((f) => this.took(f)).catch(() => {})
      .finally(() => { this.sending = false; if (this.dirty) { this.dirty = false; this.push(); } });
  }

  set(c: number, patch: Partial<StripState>) { Object.assign(this.strips[c], patch); this.push(); }
  setOff(channels: number[]) { this.off = [...channels]; this.push(); }
  setTap(t: Tap) { this.tap = t; this.push(); }
  setReturn(r: number, patch: Partial<ReturnState>) { Object.assign(this.returns[r], patch); this.push(); }
  addReturn(name = '') { this.returns = [...this.returns, { ...RETURN, name, inserts: [] }]; this.fit(); this.push(); }
  removeReturn(r: number) {
    for (const s of [...this.strips, ...this.groups.map((g) => g.bus)]) s.sends.splice(r, 1);
    this.returns = this.returns.filter((_, i) => i !== r);
    this.push();
  }
  setMaster(patch: Partial<MasterState>) { Object.assign(this.masterState, patch); this.push(); }
  setGroup(g: number, patch: Partial<Omit<GroupState, 'bus'>> & { bus?: Partial<StripState> }) {
    const { bus, ...rest } = patch;
    Object.assign(this.groups[g], rest);
    if (bus) Object.assign(this.groups[g].bus, bus);
    this.push();
  }
  group(members: number[], name?: string) {
    this.groups = withoutMembers(this.groups, members);
    this.groups.push(newGroup(members, this.groups, this.returns.length, name));
    this.push();
    return this.groups.length - 1;
  }
  ungroup(g: number) { this.groups = this.groups.filter((_, i) => i !== g); this.push(); }
  private fit() { fitSends([...this.strips, ...this.groups.map((g) => g.bus)], this.returns.length); }
  reset(c: number) { this.set(c, { ...STRIP, name: this.strips[c].name, fader: this.strips[c].fader, sends: this.returns.map(() => 0), inserts: this.strips[c].inserts }); }

  /** The mix to send: a plug-in's state only the first time the engine sees that insert. */
  private outgoing(): MixSnapshot {
    const m = this.snapshot();
    for (const ins of inserts(m)) {
      if (this.sent.has(ins.id)) delete ins.state; else this.sent.add(ins.id);
    }
    return m;
  }

  snapshot(): MixSnapshot {
    return { version: 2, strips: this.strips.map((x) => structuredClone(x)), returns: this.returns.map((r) => structuredClone(r)), groups: this.groups.map((g) => structuredClone(g)), master: { ...this.masterState }, links: this.links.map(([a, b]) => [a, b] as Link), off: [...this.off], tap: this.tap };
  }

  /** The mix with every plug-in's state as it is now, so a saved mix brings the plug-ins back as set. */
  async saveable(): Promise<MixSnapshot> {
    const states = await this.call<Record<string, string>>('mixer_states').catch(() => ({} as Record<string, string>));
    const m = this.snapshot();
    for (const ins of inserts(m)) if (states[ins.id]) ins.state = states[ins.id];
    // Keep it on our side too, so a re-push doesn't lose it.
    for (const ins of inserts(this)) if (states[ins.id]) ins.state = states[ins.id];
    return m;
  }

  restore(m: MixSnapshot) {
    m.strips?.forEach((x, c) => { if (this.strips[c]) Object.assign(this.strips[c], { ...STRIP, ...structuredClone(x), filter: 0 }); });
    this.returns = structuredClone(m.returns?.length ? m.returns : defaultReturns());
    this.groups = structuredClone(m.groups ?? []);
    this.fit();
    Object.assign(this.masterState, { ...MASTER, ...(m.master ?? {}) });
    this.tap = m.tap ?? 'pre';
    this.push();
  }

  levels(): Levels { return this.meters; }

  async openEditor(id: string) { await this.call('plugin_editor', { id }); }

  /** The mix rendered offline to a WAV at `out` (never played): for checking a mix silently. */
  render(from: number, seconds: number, out: string) { return this.call<string>('mixer_render', { from, seconds, out }); }

  close() {
    this.closed = true;
    window.clearInterval(this.timer);
    void this.ready.then(() => invoke('mixer_close', { token: this.token })).catch(() => {});
  }
}
