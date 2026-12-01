// xlive[flow]'s console: every channel of a session through mix[flow]'s channel strip (trim,
// 3-band isolator EQ, bipolar filter), a pan, two post-fader sends to mix[flow]'s reverb and
// delay returns, mute/solo, and a fader; then a master fader and a safety limiter.
import { MixerChannel, MixerEffect, dbGain, smooth } from './graph';
import { Player, type PlayerSession, type ReadBlock } from '../engine/player';

export interface StripState {
  name: string;
  trim: number; // dB, -24…+24
  comp: number; // one-knob compressor, 0 (off)…100
  high: number; mid: number; low: number; // dB, -36 (kill)…+12
  filter: number; // -100 (low-pass)…0 (off)…+100 (high-pass)
  pan: number; // -100…+100
  reverb: number; delay: number; // send, 0…100
  fader: number; // 0…127; 100 = unity
  mute: boolean; solo: boolean;
}
export interface MasterState {
  fader: number;
  /** The two return tracks: their level, mute and the effect's own controls. */
  reverbReturn: number; reverbMute: boolean; reverbDecay: number; reverbTone: number;
  delayReturn: number; delayMute: boolean; delayTime: number; delayFeedback: number; delayTone: number;
}

export const STRIP: StripState = { name: '', trim: 0, comp: 0, high: 0, mid: 0, low: 0, filter: 0, pan: 0, reverb: 0, delay: 0, fader: 100, mute: false, solo: false };
export const MASTER: MasterState = { fader: 100, reverbReturn: 100, reverbMute: false, reverbDecay: 2.2, reverbTone: 55, delayReturn: 100, delayMute: false, delayTime: 375, delayFeedback: 30, delayTone: 45 };

export interface MixSnapshot { version: 1; strips: StripState[]; master: MasterState }

/** Mixes are kept in this browser's (or the app's) storage, one per recording, never on the card. */
const mixKey = (sessionId: string) => `xlive.mix.${sessionId}`;
export function loadMix(sessionId: string): MixSnapshot | null {
  try { const v = localStorage.getItem(mixKey(sessionId)); return v ? (JSON.parse(v) as MixSnapshot) : null; } catch { return null; }
}
export function saveMix(sessionId: string, m: MixSnapshot) {
  try { localStorage.setItem(mixKey(sessionId), JSON.stringify(m)); return true; } catch { return false; }
}
export function forgetMix(sessionId: string) { try { localStorage.removeItem(mixKey(sessionId)); } catch { /* nothing kept */ } }

/** Fader position to gain: 100 is unity, 127 about +6 dB, 0 silence (mix[flow]'s cubic taper). */
export const faderGain = (v: number) => (Math.max(0, v) / 100) ** 3;
export const faderDb = (v: number) => (v <= 0 ? '-∞' : (20 * Math.log10(faderGain(v))).toFixed(1));

interface Chain { trim: GainNode; comp: DynamicsCompressorNode; makeup: GainNode; strip: MixerChannel; pan: StereoPannerNode; mute: GainNode; rev: GainNode; dly: GainNode }

export class Console {
  readonly ctx: BaseAudioContext;
  readonly player: Player;
  private chains: Chain[];
  private master: GainNode;
  private limiter: DynamicsCompressorNode;
  private meter: AnalyserNode;
  private samples = new Float32Array(1024);
  private reverb: MixerEffect;
  private delay: MixerEffect;
  private reverbReturn: GainNode;
  private delayReturn: GainNode;
  strips: StripState[];
  masterState: MasterState = { ...MASTER };

  constructor(private s: PlayerSession, private read: ReadBlock, private live: number[], names: string[] = [], given?: BaseAudioContext) {
    this.ctx = given ?? new AudioContext({ sampleRate: s.sampleRate, latencyHint: 'playback' });
    const ctx = this.ctx;
    this.master = ctx.createGain();
    // A brick-wall-ish safety net on the master: summing 32 channels at unity clips easily.
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -1; this.limiter.knee.value = 0; this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002; this.limiter.release.value = 0.12;
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 1024;
    this.master.connect(this.limiter); this.limiter.connect(ctx.destination); this.limiter.connect(this.meter);

    this.reverb = new MixerEffect(ctx as AudioContext, 'reverb');
    this.delay = new MixerEffect(ctx as AudioContext, 'delay');
    this.reverbReturn = ctx.createGain(); this.delayReturn = ctx.createGain();
    this.reverb.output.connect(this.reverbReturn); this.reverbReturn.connect(this.master);
    this.delay.output.connect(this.delayReturn); this.delayReturn.connect(this.master);

    this.strips = Array.from({ length: s.channels }, (_, i) => ({ ...STRIP, name: names[i] ?? '' }));
    // Start the sum a little down so a whole band at unity doesn't hit the limiter at once.
    const start = Math.round(100 * Math.pow(1 / Math.sqrt(Math.max(1, live.length)), 1 / 3) * 1.2);
    for (const c of live) this.strips[c].fader = Math.min(100, start);
    this.chains = this.strips.map(() => {
      // The Model 16's order: the one-knob compressor sits after the trim, before the EQ.
      const trim = ctx.createGain(), comp = ctx.createDynamicsCompressor(), makeup = ctx.createGain();
      comp.knee.value = 6; comp.attack.value = 0.005; comp.release.value = 0.15;
      const strip = new MixerChannel(ctx as AudioContext);
      trim.connect(comp); comp.connect(makeup); makeup.connect(strip.input);
      const pan = ctx.createStereoPanner(), mute = ctx.createGain(), rev = ctx.createGain(), dly = ctx.createGain();
      strip.output.connect(mute); mute.connect(pan); pan.connect(this.master);
      mute.connect(rev); rev.connect(this.reverb.input); mute.connect(dly); dly.connect(this.delay.input);
      return { trim, comp, makeup, strip, pan, mute, rev, dly };
    });
    this.player = new Player(this.ctx, s, read, this.chains.map((c) => c.trim), live);
    this.strips.forEach((_, c) => this.applyStrip(c));
    this.applyMaster();
  }

  set(c: number, patch: Partial<StripState>) {
    const soloBefore = this.strips.some((x) => x.solo);
    Object.assign(this.strips[c], patch);
    if ('mute' in patch || 'solo' in patch || soloBefore !== this.strips.some((x) => x.solo)) this.strips.forEach((_, i) => this.applyStrip(i));
    else this.applyStrip(c);
  }

  /** Everything a mix is: every strip (names included) and the master. */
  snapshot(): MixSnapshot { return { version: 1, strips: this.strips.map((x) => ({ ...x })), master: { ...this.masterState } }; }

  /** Put a saved mix back; fields a saved mix doesn't have keep their defaults. */
  restore(m: MixSnapshot) {
    // The DJ filter is off the strip now; a mix saved with it set comes back without it.
    m.strips?.forEach((x, c) => { if (this.strips[c]) Object.assign(this.strips[c], { ...STRIP, ...x, filter: 0 }); });
    Object.assign(this.masterState, { ...MASTER, ...(m.master ?? {}) });
    this.strips.forEach((_, c) => this.applyStrip(c));
    this.applyMaster();
  }

  setMaster(patch: Partial<MasterState>) { Object.assign(this.masterState, patch); this.applyMaster(); }

  reset(c: number) { this.set(c, { ...STRIP, name: this.strips[c].name, fader: this.strips[c].fader }); }

  private applyStrip(c: number) {
    const x = this.strips[c], ch = this.chains[c], now = this.ctx.currentTime;
    const soloing = this.strips.some((s) => s.solo);
    // One knob: more squeeze (lower threshold, higher ratio) and the makeup gain to match.
    // The trim comes first, so it drives the compressor, as on the console.
    const k = x.comp / 100;
    smooth(ch.trim.gain, dbGain(x.trim), now);
    smooth(ch.comp.threshold, -k * 36, now);
    smooth(ch.comp.ratio, 1 + k * 7, now);
    smooth(ch.makeup.gain, dbGain(k * 14), now);
    ch.strip.apply(0, [x.high, x.mid, x.low], x.filter, faderGain(x.fader));
    smooth(ch.pan.pan, x.pan / 100, now);
    smooth(ch.mute.gain, (soloing ? x.solo : !x.mute) ? 1 : 0, now);
    smooth(ch.rev.gain, (x.reverb / 100) ** 2, now);
    smooth(ch.dly.gain, (x.delay / 100) ** 2, now);
  }

  private applyMaster() {
    const m = this.masterState;
    const now = this.ctx.currentTime;
    smooth(this.master.gain, faderGain(m.fader), now);
    smooth(this.reverbReturn.gain, m.reverbMute ? 0 : faderGain(m.reverbReturn), now);
    smooth(this.delayReturn.gain, m.delayMute ? 0 : faderGain(m.delayReturn), now);
    this.reverb.apply({ decay: m.reverbDecay, tone: m.reverbTone }, 120);
    // MixerEffect's delay time is a beat at `bpm`: ask for the bpm whose beat is the time wanted.
    this.delay.apply({ feedback: m.delayFeedback, tone: m.delayTone }, 60000 / m.delayTime);
  }

  /** Peak levels, 0–1: each strip post-fader, the two returns, then the master after the limiter. */
  levels(): { strips: number[]; master: number; reverb: number; delay: number } {
    this.meter.getFloatTimeDomainData(this.samples);
    let peak = 0;
    for (const v of this.samples) peak = Math.max(peak, Math.abs(v));
    return { strips: this.chains.map((c) => c.strip.level()), master: Math.min(1, peak), reverb: this.reverb.level(), delay: this.delay.level() };
  }

  /**
   * The mix as it stands, rendered offline (silently, never to an output): `seconds` from `from`,
   * through this console's settings. For checking the sound without playing it, and for a mixdown.
   */
  async render(from: number, seconds: number): Promise<AudioBuffer> {
    const frames = Math.min(Math.floor(seconds * this.s.sampleRate), this.s.frames - Math.floor(from * this.s.sampleRate));
    const off = new OfflineAudioContext(2, frames, this.s.sampleRate);
    const twin = new Console(this.s, this.read, this.live, [], off);
    this.strips.forEach((x, c) => twin.set(c, x));
    twin.setMaster(this.masterState);
    await twin.player.schedule(Math.floor(from * this.s.sampleRate), frames);
    return off.startRendering();
  }

  close() { this.player.stop(); this.chains.forEach((c) => c.strip.dispose()); this.reverb.dispose(); this.delay.dispose(); if ('close' in this.ctx) void (this.ctx as AudioContext).close(); }
}

export { dbGain };
