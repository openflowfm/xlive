// The console's transport: an X-Live session streamed straight from the source, no conversion.
// It reads one block of interleaved frames at a time (across file splits), turns each channel
// into an AudioBuffer and schedules them back to back into that channel's strip, so every
// control on the console acts at once without re-reading anything.

/** Reads `frames` interleaved frames from absolute frame `start` (may cross a file split). */
export type ReadBlock = (start: number, frames: number) => Promise<Uint8Array>;

export interface PlayerSession { channels: number; sampleRate: number; bits: number; blockAlign: number; frames: number }

const BLOCK_SECONDS = 1;
const AHEAD_SECONDS = 2;

/**
 * Streams the session into one input node per channel (the console's strips). Owns only the
 * timing: where playback is, what is scheduled, and reading ahead.
 */
export class Player {
  private live: number[] = []; // channels read into buffers (the ones with signal)
  private playing = false;
  private gen = 0;
  private startFrame = 0; // where the current run started
  private startTime = 0; // ctx time the current run's first block plays
  private nextFrame = 0;
  private nextTime = 0;
  private sources: AudioBufferSourceNode[] = [];
  private timer: number | undefined;
  private busy = false;
  onEnded?: () => void;
  onError?: (e: Error) => void;

  constructor(readonly ctx: BaseAudioContext, private s: PlayerSession, private read: ReadBlock, private inputs: AudioNode[], live?: number[]) {
    this.live = live ?? Array.from({ length: s.channels }, (_, i) => i);
  }

  get duration() { return this.s.frames / this.s.sampleRate; }
  get isPlaying() { return this.playing; }

  /** Current position in seconds. */
  position() {
    if (!this.playing) return this.startFrame / this.s.sampleRate;
    const t = this.startFrame / this.s.sampleRate + Math.max(0, this.ctx.currentTime - this.startTime);
    return Math.min(t, this.duration);
  }

  setLive(live: number[]) { this.live = live; }

  async play(from = this.position()) {
    this.stopSources();
    const gen = ++this.gen;
    if ('resume' in this.ctx) await (this.ctx as AudioContext).resume();
    this.startFrame = Math.max(0, Math.min(Math.floor(from * this.s.sampleRate), this.s.frames - 1));
    this.nextFrame = this.startFrame;
    this.startTime = this.nextTime = this.ctx.currentTime + 0.12;
    this.playing = true;
    window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.pump(gen), 150);
    await this.pump(gen);
  }

  pause() {
    if (!this.playing) return;
    this.startFrame = Math.floor(this.position() * this.s.sampleRate);
    this.playing = false;
    this.gen++;
    window.clearInterval(this.timer);
    this.stopSources();
  }

  seek(seconds: number) {
    if (this.playing) this.play(seconds);
    else this.startFrame = Math.max(0, Math.min(Math.floor(seconds * this.s.sampleRate), this.s.frames - 1));
  }

  stop() { this.pause(); }

  /** Schedule `frames` from `start` all at once, from time 0: for an OfflineAudioContext render. */
  async schedule(start: number, frames: number) {
    const block = Math.floor(this.s.sampleRate * BLOCK_SECONDS);
    for (let done = 0; done < frames; done += block) {
      const n = Math.min(block, frames - done);
      const raw = await this.read(start + done, n);
      for (const c of this.live) {
        const buf = this.ctx.createBuffer(1, n, this.s.sampleRate);
        decodeChannel(raw, n, c, this.s, buf.getChannelData(0));
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.inputs[c]);
        src.start(done / this.s.sampleRate);
      }
    }
  }

  private stopSources() {
    for (const src of this.sources) { try { src.stop(); } catch { /* not started */ } }
    this.sources = [];
  }

  private async pump(gen: number) {
    if (this.busy || gen !== this.gen || !this.playing) return;
    this.busy = true;
    try {
      while (gen === this.gen && this.playing && this.nextTime - this.ctx.currentTime < AHEAD_SECONDS) {
        if (this.nextFrame >= this.s.frames) {
          if (this.ctx.currentTime >= this.nextTime) { this.pause(); this.startFrame = 0; this.onEnded?.(); }
          break;
        }
        const n = Math.min(Math.floor(this.s.sampleRate * BLOCK_SECONDS), this.s.frames - this.nextFrame);
        const raw = await this.read(this.nextFrame, n);
        if (gen !== this.gen) break;
        const when = Math.max(this.nextTime, this.ctx.currentTime + 0.02);
        for (const c of this.live) {
          const buf = this.ctx.createBuffer(1, n, this.s.sampleRate);
          decodeChannel(raw, n, c, this.s, buf.getChannelData(0));
          const src = this.ctx.createBufferSource();
          src.buffer = buf;
          src.connect(this.inputs[c]);
          src.start(when);
          src.onended = () => { src.disconnect(); this.sources = this.sources.filter((x) => x !== src); };
          this.sources.push(src);
        }
        this.nextFrame += n;
        this.nextTime = when + n / this.s.sampleRate;
      }
    } catch (e) {
      this.pause();
      this.onError?.(e as Error);
    } finally {
      this.busy = false;
    }
  }
}

export const dbToGain = (db: number) => (db <= -60 ? 0 : Math.pow(10, db / 20));

/** One channel of interleaved PCM (16, 24 or 32-bit little-endian) as floats in [-1, 1). */
export function decodeChannel(raw: Uint8Array, n: number, c: number, s: Pick<PlayerSession, 'bits' | 'blockAlign'>, out: Float32Array) {
  const ba = s.blockAlign, sw = s.bits / 8;
  if (sw === 4) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0, o = c * 4; i < n; i++, o += ba) out[i] = dv.getInt32(o, true) / 2147483648;
  } else if (sw === 3) {
    for (let i = 0, o = c * 3; i < n; i++, o += ba) out[i] = (((raw[o] | (raw[o + 1] << 8) | (raw[o + 2] << 16)) << 8) >> 8) / 8388608;
  } else {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let i = 0, o = c * 2; i < n; i++, o += ba) out[i] = dv.getInt16(o, true) / 32768;
  }
}

/** A ReadBlock over a session's source files (each `{ read(offset, length) }`, in order). */
export function blockReader(
  s: { blockAlign: number; files: { name: string; dataOffset: number; frames: number }[] },
  files: Map<string, { read(o: number, l: number): Promise<Uint8Array> }>,
): ReadBlock {
  return async (start, frames) => {
    const out = new Uint8Array(frames * s.blockAlign);
    let pos = 0, at = start, left = frames, base = 0;
    for (const p of s.files) {
      if (left <= 0) break;
      if (at < base + p.frames) {
        const local = at - base, k = Math.min(left, p.frames - local);
        const b = await files.get(p.name)!.read(p.dataOffset + local * s.blockAlign, k * s.blockAlign);
        out.set(b, pos);
        pos += k * s.blockAlign; at += k; left -= k;
      }
      base += p.frames;
    }
    return out;
  };
}
