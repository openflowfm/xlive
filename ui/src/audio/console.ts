// xlive[flow]'s console in the browser: every channel of a session through mix[flow]'s channel
// strip (trim, one-knob compressor, 3-band isolator EQ), insert slots, a pan, post-fader sends to
// any number of return tracks (each a chain of inserts and a fader), mute/solo and a fader; then a
// master fader and a safety limiter. In the browser only the console's own effects can be
// inserted; the desktop app runs the same mix natively (native.ts) with plug-ins too.
import { MixerChannel, MixerEffect, dbGain, smooth } from './graph';
import { Player, type PlayerSession, type ReadBlock } from '../engine/player';
import {
  MASTER, RETURN, STRIP, defaultReturns, faderGain, fitSends, newGroup, startFader, withoutMembers,
  type GroupState, type InsertState, type Levels, type Link, type MasterState, type MixEngine, type MixSnapshot, type ReturnState, type StripState,
} from './mix';

export * from './mix';

/** A built-in effect in a slot: dry and wet blended by its `mix`. Plug-ins pass through here. */
class Slot {
  readonly input: GainNode; readonly output: GainNode;
  private dry: GainNode; private wet: GainNode; private fx?: MixerEffect;
  constructor(private ctx: AudioContext, readonly st: InsertState) {
    this.input = ctx.createGain(); this.output = ctx.createGain(); this.dry = ctx.createGain(); this.wet = ctx.createGain();
    this.input.connect(this.dry); this.dry.connect(this.output);
    if (st.kind === 'builtin' && (st.plugin === 'reverb' || st.plugin === 'delay')) {
      this.fx = new MixerEffect(ctx, st.plugin);
      this.input.connect(this.fx.input); this.fx.output.connect(this.wet); this.wet.connect(this.output);
    }
    this.apply(st);
  }
  apply(st: InsertState) {
    const now = this.ctx.currentTime, p = st.params ?? {};
    const mix = this.fx && !st.bypass ? (p.mix ?? 100) / 100 : 0;
    smooth(this.dry.gain, 1 - mix, now); smooth(this.wet.gain, mix, now);
    if (this.fx?.kind === 'reverb') this.fx.apply({ decay: p.decay ?? 2.2, tone: p.tone ?? 55 }, 120);
    // MixerEffect's delay time is a beat at `bpm`: ask for the bpm whose beat is the time wanted.
    if (this.fx?.kind === 'delay') this.fx.apply({ feedback: p.feedback ?? 30, tone: p.tone ?? 45 }, 60000 / (p.time ?? 375));
  }
  level() { return this.fx?.level() ?? 0; }
  dispose() { this.input.disconnect(); this.dry.disconnect(); this.wet.disconnect(); this.output.disconnect(); this.fx?.dispose(); }
}

/** A run of slots between two nodes, rebuilt when the inserts change. `from` must feed only it. */
class Chain {
  slots: Slot[] = [];
  constructor(private ctx: AudioContext, private from: AudioNode, private to: AudioNode) { from.connect(to); }
  set(inserts: InsertState[]) {
    const same = inserts.length === this.slots.length && inserts.every((x, i) => x.id === this.slots[i].st.id);
    if (same) { inserts.forEach((x, i) => this.slots[i].apply(x)); return; }
    // `from` feeds nothing but this chain, so it can be cut loose whole.
    this.from.disconnect();
    for (const s of this.slots) s.dispose();
    this.slots = inserts.map((x) => new Slot(this.ctx, x));
    let at: AudioNode = this.from;
    for (const s of this.slots) { at.connect(s.input); at = s.output; }
    at.connect(this.to);
  }
  dispose() { this.slots.forEach((s) => s.dispose()); }
}

/**
 * A 2×2 gain matrix on a stereo signal (out L = ll·L + rl·R, out R = lr·L + rr·R): a linked pair's
 * width (mid/side) and its balance.
 */
class Matrix {
  readonly input: ChannelSplitterNode; readonly output: ChannelMergerNode;
  private g: GainNode[];
  constructor(private ctx: AudioContext) {
    this.input = ctx.createChannelSplitter(2); this.output = ctx.createChannelMerger(2);
    // ll, rl, lr, rr: from input side (0 L, 1 R) to output side.
    this.g = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([from, to]) => { const g = ctx.createGain(); g.gain.value = from === to ? 1 : 0; this.input.connect(g, from); g.connect(this.output, 0, to); return g; });
  }
  set(ll: number, rl: number, lr: number, rr: number) { const now = this.ctx.currentTime; [ll, rl, lr, rr].forEach((v, i) => smooth(this.g[i].gain, v, now)); }
  /** Width 0 (mono)…1 (as is)…2. */
  width(w: number) { const a = (1 + w) / 2, b = (1 - w) / 2; this.set(a, b, b, a); }
  /** Balance -1 (only L)…1 (only R): the far side fades, the near one stays at unity. */
  balance(p: number) { this.set(p > 0 ? 1 - p : 1, 0, 0, p < 0 ? 1 + p : 1); }
  dispose() { this.input.disconnect(); this.g.forEach((g) => g.disconnect()); this.output.disconnect(); }
}

interface StripNodes {
  trim: GainNode; comp: DynamicsCompressorNode; makeup: GainNode; eq: BiquadFilterNode[]; sign: GainNode; strip: MixerChannel; post: GainNode; inserts: Chain; pan: StereoPannerNode; mute: GainNode; sends: GainNode[];
  /** A linked pair's strip: its two channels' inputs (merged into one stereo trim), width and balance. */
  pair?: { inL: GainNode; inR: GainNode; width: Matrix; balance: Matrix };
}
interface ReturnNodes { input: GainNode; post: GainNode; inserts: Chain; fader: GainNode; meter: AnalyserNode }

export class Console implements MixEngine {
  readonly native = false;
  readonly ctx: BaseAudioContext;
  readonly player: Player;
  private chains: StripNodes[];
  private rets: ReturnNodes[] = [];
  private gchains: StripNodes[] = [];
  private master: GainNode;
  private limiter: DynamicsCompressorNode;
  private meter: AnalyserNode;
  private samples = new Float32Array(1024);
  strips: StripState[];
  returns: ReturnState[] = [];
  groups: GroupState[] = [];
  masterState: MasterState = { ...MASTER };
  failed: Record<string, string> = {};
  onUpdate?: () => void;

  /** Linked stereo pairs, [L, R]: each runs through L's strip; R has none of its own. */
  readonly links: Link[];
  /** Channels switched off (unchecked in the Channels view): muted, their settings kept. */
  off: number[] = [];
  private partner = new Map<number, number>();
  private hidden = new Set<number>();

  constructor(private s: PlayerSession, private read: ReadBlock, private live: number[], names: string[] = [], given?: BaseAudioContext, links: Link[] = []) {
    this.links = [];
    for (const [x, y] of links) {
      const a = Math.min(x, y), b = Math.max(x, y);
      if (a === b || b >= s.channels || this.partner.has(a) || this.hidden.has(a) || this.partner.has(b) || this.hidden.has(b)) continue;
      this.partner.set(a, b); this.hidden.add(b); this.links.push([a, b]);
    }
    this.ctx = given ?? new AudioContext({ sampleRate: s.sampleRate, latencyHint: 'playback' });
    const ctx = this.ctx as AudioContext;
    this.master = ctx.createGain();
    // A brick-wall-ish safety net on the master: summing 32 channels at unity clips easily.
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1; this.limiter.knee.value = 0; this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002; this.limiter.release.value = 0.12;
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 1024;
    this.master.connect(this.limiter); this.limiter.connect(ctx.destination); this.limiter.connect(this.meter);

    this.strips = Array.from({ length: s.channels }, (_, i) => ({ ...STRIP, name: names[i] ?? '', sends: [], inserts: [] }));
    // Start the sum a little down so a whole band at unity doesn't hit the limiter at once.
    for (const c of live) this.strips[c].fader = startFader(live.length);
    this.chains = this.strips.map((_, c) => this.nodes(this.partner.has(c), this.partner.has(c)));
    // The player feeds each channel's strip; a pair's two channels feed its L strip's two sides.
    const inputs: AudioNode[] = this.chains.map((ch) => ch.pair?.inL ?? ch.trim);
    for (const [a, b] of this.partner) inputs[b] = this.chains[a].pair!.inR;
    this.player = new Player(this.ctx, s, read, inputs, live);
    this.setReturns(defaultReturns());
    this.strips.forEach((_, c) => this.applyStrip(c));
    this.applyMaster();
  }

  /** One channel strip's nodes, into the master; a group's bus is the same strip, in stereo. */
  private nodes(stereo: boolean, pair = false): StripNodes {
    const ctx = this.ctx as AudioContext;
    // The Model 16's order: the one-knob compressor sits after the trim, before the EQ.
    const trim = ctx.createGain(), comp = ctx.createDynamicsCompressor(), makeup = ctx.createGain();
    comp.knee.value = 6; comp.attack.value = 0.005; comp.release.value = 0.15;
    const strip = new MixerChannel(ctx, stereo);
    // The 88R-style input keys and EQ ahead of mix[flow]'s strip (whose own bands stay flat):
    // polarity, an 80 Hz low cut, LF shelf, MF peak, HF shelf.
    const sign = ctx.createGain();
    const eq = (['highpass', 'lowshelf', 'peaking', 'highshelf'] as BiquadFilterType[]).map((t) => { const f = ctx.createBiquadFilter(); f.type = t; return f; });
    trim.connect(comp); comp.connect(makeup); makeup.connect(sign);
    let at: AudioNode = sign;
    for (const f of eq) { at.connect(f); at = f; }
    at.connect(strip.input);
    const post = ctx.createGain(), pan = ctx.createStereoPanner(), mute = ctx.createGain();
    // Inserts: after the strip (here post-fader: for these effects it's the same sound).
    const pre = ctx.createGain();
    strip.output.connect(pre);
    const inserts = new Chain(ctx, pre, post);
    if (!pair) {
      post.connect(mute); mute.connect(pan); pan.connect(this.master);
      return { trim, comp, makeup, eq, sign, strip, post, inserts, pan, mute, sends: [] };
    }
    // A linked pair: both channels into one stereo trim (the compressor then hears both, so its
    // detector is linked), width before the fader's mute and sends, balance after (the panner
    // stays centred, so it passes the pair as it is).
    const inL = ctx.createGain(), inR = ctx.createGain(), join = ctx.createChannelMerger(2);
    for (const g of [inL, inR]) { g.channelCount = 1; g.channelCountMode = 'explicit'; }
    inL.connect(join, 0, 0); inR.connect(join, 0, 1); join.connect(trim);
    const width = new Matrix(ctx), balance = new Matrix(ctx);
    post.connect(width.input); width.output.connect(mute); mute.connect(balance.input); balance.output.connect(pan); pan.connect(this.master);
    return { trim, comp, makeup, eq, sign, strip, post, inserts, pan, mute, sends: [], pair: { inL, inR, width, balance } };
  }

  /** Make the group buses `gs`, and send each member's output to its group instead of the master. */
  private setGroups(gs: GroupState[]) {
    while (this.gchains.length > gs.length) { const g = this.gchains.pop()!; g.pan.disconnect(); g.sends.forEach((x) => x.disconnect()); g.strip.dispose(); g.inserts.dispose(); }
    while (this.gchains.length < gs.length) { const g = this.nodes(true); g.sends = this.rets.map((r) => this.send(g, r.input)); this.gchains.push(g); }
    this.groups = gs;
    fitSends(gs.map((g) => g.bus), this.returns.length);
    const route = new Map<number, number>();
    gs.forEach((g, i) => g.members.forEach((c) => { if (!route.has(c)) route.set(c, i); }));
    this.chains.forEach((ch, c) => { ch.pan.disconnect(); const g = route.get(c); ch.pan.connect(g === undefined ? this.master : this.gchains[g].trim); });
    this.applyAll();
  }

  private send(ch: StripNodes, to: AudioNode) { const g = (this.ctx as AudioContext).createGain(); g.gain.value = 0; ch.mute.connect(g); g.connect(to); return g; }

  private applyAll() {
    this.strips.forEach((_, c) => this.applyStrip(c));
    this.groups.forEach((_, g) => this.applyGroup(g));
  }

  setGroup(g: number, patch: Partial<Omit<GroupState, 'bus'>> & { bus?: Partial<StripState> }) {
    const { bus, ...rest } = patch;
    const members = 'members' in rest;
    Object.assign(this.groups[g], rest);
    if (bus) Object.assign(this.groups[g].bus, bus);
    if (members) this.setGroups(this.groups);
    else if (bus && ('mute' in bus || 'solo' in bus)) this.applyAll();
    else this.applyGroup(g);
  }
  group(members: number[], name?: string) {
    const gs = withoutMembers(this.groups, members);
    gs.push(newGroup(members, gs, this.returns.length, name));
    this.setGroups(gs);
    return gs.length - 1;
  }
  ungroup(g: number) { this.setGroups(this.groups.filter((_, i) => i !== g)); }

  /** Make the return tracks `rs`, rewiring every strip's sends to them. */
  private setReturns(rs: ReturnState[]) {
    const ctx = this.ctx as AudioContext;
    while (this.rets.length > rs.length) { const r = this.rets.pop()!; r.input.disconnect(); r.inserts.dispose(); r.post.disconnect(); r.fader.disconnect(); }
    while (this.rets.length < rs.length) {
      const input = ctx.createGain(), post = ctx.createGain(), fader = ctx.createGain(), meter = ctx.createAnalyser();
      meter.fftSize = 256;
      const inserts = new Chain(ctx, input, post);
      post.connect(meter); post.connect(fader); fader.connect(this.master);
      this.rets.push({ input, post, inserts, fader, meter });
    }
    this.returns = rs;
    fitSends([...this.strips, ...this.groups.map((g) => g.bus)], rs.length);
    for (const ch of [...this.chains, ...this.gchains]) {
      for (const g of ch.sends) g.disconnect();
      ch.sends = this.rets.map((r) => this.send(ch, r.input));
    }
    this.rets.forEach((_, r) => this.applyReturn(r));
    this.applyAll();
  }

  set(c: number, patch: Partial<StripState>) {
    Object.assign(this.strips[c], patch);
    if ('mute' in patch || 'solo' in patch) this.applyAll();
    else this.applyStrip(c);
  }

  setReturn(r: number, patch: Partial<ReturnState>) { Object.assign(this.returns[r], patch); this.applyReturn(r); }
  addReturn(name = '') { this.setReturns([...this.returns, { ...RETURN, name, inserts: [] }]); }
  removeReturn(r: number) {
    for (const s of [...this.strips, ...this.groups.map((g) => g.bus)]) s.sends.splice(r, 1);
    this.setReturns(this.returns.filter((_, i) => i !== r));
  }

  /** Everything a mix is: every strip (names included), the returns and the master. */
  snapshot(): MixSnapshot {
    return { version: 2, strips: this.strips.map((x) => structuredClone(x)), returns: this.returns.map((r) => structuredClone(r)), groups: this.groups.map((g) => structuredClone(g)), master: { ...this.masterState }, links: this.links.map(([a, b]) => [a, b] as Link), off: [...this.off] };
  }
  async saveable() { return this.snapshot(); }

  /** Put a saved mix back; fields a saved mix doesn't have keep their defaults. */
  restore(m: MixSnapshot) {
    // The DJ filter is off the strip now; a mix saved with it set comes back without it.
    m.strips?.forEach((x, c) => { if (this.strips[c]) Object.assign(this.strips[c], { ...STRIP, ...structuredClone(x), filter: 0 }); });
    Object.assign(this.masterState, { ...MASTER, ...(m.master ?? {}) });
    this.setReturns(structuredClone(m.returns?.length ? m.returns : defaultReturns()));
    this.setGroups(structuredClone(m.groups ?? []));
    this.applyMaster();
  }

  setMaster(patch: Partial<MasterState>) { Object.assign(this.masterState, patch); this.applyMaster(); }

  reset(c: number) { this.set(c, { ...STRIP, name: this.strips[c].name, fader: this.strips[c].fader, sends: this.returns.map(() => 0), inserts: this.strips[c].inserts }); }

  /** Anything soloed, anywhere: then only soloed channels, groups and their members sound. */
  setOff(channels: number[]) { this.off = [...channels]; this.applyAll(); }

  private soloing() { return this.strips.some((s, c) => s.solo && !this.hidden.has(c) && !this.off.includes(c)) || this.groups.some((g) => g.bus.solo); }

  private applyStrip(c: number) {
    const x = this.strips[c];
    const inSolo = this.groups.find((g) => g.members.includes(c))?.bus.solo ?? false;
    this.applyNodes(this.chains[c], x, !this.off.includes(c) && (this.soloing() ? x.solo || inSolo : !x.mute));
  }

  private applyGroup(g: number) {
    const gs = this.groups[g];
    const memberSolo = gs.members.some((c) => this.strips[c]?.solo);
    this.applyNodes(this.gchains[g], gs.bus, this.soloing() ? gs.bus.solo || memberSolo : !gs.bus.mute);
  }

  private applyNodes(ch: StripNodes, x: StripState, audible: boolean) {
    const now = this.ctx.currentTime;
    // One knob: more squeeze (lower threshold, higher ratio) and the makeup gain to match.
    // The trim comes first, so it drives the compressor, as on the console.
    const k = (x.compOn ?? true) ? x.comp / 100 : 0;
    smooth(ch.trim.gain, dbGain(x.trim), now);
    smooth(ch.comp.threshold, -k * 36, now);
    smooth(ch.comp.ratio, 1 + k * 7, now);
    smooth(ch.makeup.gain, dbGain(k * 14), now);
    const [lc, lf, mf, hf] = ch.eq, on = x.eqOn ?? true, band = (v: number) => (on ? Math.max(-18, Math.min(18, v)) : 0);
    smooth(ch.sign.gain, x.phase ? -1 : 1, now);
    smooth(lc.frequency, x.locut ? 80 : 10, now); lc.Q.value = -3.01;
    smooth(lf.frequency, x.lfFreq ?? 100, now); smooth(lf.gain, band(x.low), now);
    smooth(mf.frequency, x.mfFreq ?? 1200, now); smooth(mf.gain, band(x.mid), now); smooth(mf.Q, x.mfQ ?? 0.7, now);
    smooth(hf.frequency, x.hfFreq ?? 8000, now); smooth(hf.gain, band(x.high), now);
    ch.strip.apply(0, [0, 0, 0], x.filter, faderGain(x.fader));
    ch.inserts.set(x.inserts);
    if (ch.pair) { ch.pair.width.width((x.width ?? 100) / 100); ch.pair.balance.balance(x.pan / 100); }
    else smooth(ch.pan.pan, x.pan / 100, now);
    smooth(ch.mute.gain, audible ? 1 : 0, now);
    ch.sends.forEach((g, r) => smooth(g.gain, ((x.sends[r] ?? 0) / 100) ** 2, now));
  }

  private applyReturn(r: number) {
    const st = this.returns[r], n = this.rets[r];
    n.inserts.set(st.inserts);
    smooth(n.fader.gain, st.mute ? 0 : faderGain(st.fader), this.ctx.currentTime);
  }

  private applyMaster() { smooth(this.master.gain, faderGain(this.masterState.fader), this.ctx.currentTime); }

  levels(): Levels {
    const peakOf = (a: AnalyserNode) => { a.getFloatTimeDomainData(this.samples); let p = 0; for (let i = 0; i < a.fftSize; i++) p = Math.max(p, Math.abs(this.samples[i])); return Math.min(1, p); };
    // A pair's L meter is its L channel's, its R meter its R channel's.
    const strips = this.chains.map((c) => (c.pair ? c.strip.stereoLevels()[0] : c.strip.level()));
    for (const [a, b] of this.partner) strips[b] = this.chains[a].strip.stereoLevels()[1];
    const master = peakOf(this.meter);
    return {
      strips, returns: this.rets.map((r) => peakOf(r.meter)), groups: this.gchains.map((g) => Math.max(...g.strip.stereoLevels())), master,
      // The browser's compressor reports its own reduction; its master has no chain to meter.
      gr: this.chains.map((c) => -c.comp.reduction), groupGr: this.gchains.map((g) => -g.comp.reduction), lr: [master, master], vu: [master * 0.5, master * 0.5],
    };
  }

  /**
   * The mix as it stands, rendered offline (silently, never to an output): `seconds` from `from`,
   * through this console's settings. For checking the sound without playing it, and for a mixdown.
   */
  async render(from: number, seconds: number): Promise<AudioBuffer> {
    const frames = Math.min(Math.floor(seconds * this.s.sampleRate), this.s.frames - Math.floor(from * this.s.sampleRate));
    const off = new OfflineAudioContext(2, frames, this.s.sampleRate);
    const twin = new Console(this.s, this.read, this.live, [], off, this.links);
    twin.restore(this.snapshot());
    twin.setOff(this.off);
    await twin.player.schedule(Math.floor(from * this.s.sampleRate), frames);
    return off.startRendering();
  }

  close() {
    this.player.stop();
    this.chains.forEach((c) => { c.strip.dispose(); c.inserts.dispose(); c.pair?.width.dispose(); c.pair?.balance.dispose(); });
    this.rets.forEach((r) => r.inserts.dispose());
    this.gchains.forEach((g) => { g.strip.dispose(); g.inserts.dispose(); });
    if ('close' in this.ctx) void (this.ctx as AudioContext).close();
  }
}

export { dbGain };
