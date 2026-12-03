// The whole session at a glance, and where its songs are. One more pass of short reads across the
// recording, finer than the Channels view's (a point every few seconds), keeping each channel's
// loudness at every point. From that: the mix's loudness envelope to draw, and the songs.
//
// Finding songs: a live set is the band playing, then a gap of talk, applause, tuning. In the gaps
// the vocal mics and the room may stay loud, but the drums, bass and keys mostly stop. So rather than
// trust the overall level (applause is loud), each point is scored by how many of the channels with
// signal are playing at their usual level at once, and a song is a long stretch where most of them are.
import type { ReadBlock } from './player';

export interface TimelineSession { channels: number; bits: number; blockAlign: number; frames: number; sampleRate: number }

export interface Timeline {
  /** Seconds between points. */
  step: number;
  /** How many points have been read so far (the rest are -Infinity). */
  done: number;
  /** Per channel, each point's RMS level in dBFS (-Infinity for digital silence). */
  db: Float32Array[];
}

function sampleReader(bytes: number) {
  if (bytes === 2) return (b: Uint8Array, i: number) => ((b[i] | (b[i + 1] << 8)) << 16) >> 16;
  if (bytes === 3) return (b: Uint8Array, i: number) => ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) << 8) >> 8;
  return (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
}

/** About one point every four seconds, at least 240 and at most 6000. */
export const timelinePoints = (seconds: number) => Math.round(Math.min(6000, Math.max(240, seconds / 4)));

/**
 * Each channel's loudness at `points` moments spread evenly across the session, from a short read
 * (`frames` long) at each. `onPart` sees it fill from left to right; `stale()` stops it early.
 */
export async function timeline(s: TimelineSession, read: ReadBlock, {
  points = timelinePoints(s.frames / (s.sampleRate || 1)), frames = 1024, onPart, stale,
}: { points?: number; frames?: number; onPart?(t: Timeline): void; stale?(): boolean } = {}): Promise<Timeline> {
  const ch = s.channels, ba = s.blockAlign, sw = s.bits / 8, rd = sampleReader(sw), full = 2 ** (s.bits - 1);
  const db = Array.from({ length: ch }, () => new Float32Array(points).fill(-Infinity));
  const t: Timeline = { step: s.frames / (s.sampleRate || 1) / points, done: 0, db };
  const want = Math.max(1, Math.min(frames, Math.floor(s.frames / points)));
  const e = new Float64Array(ch);
  for (let k = 0; k < points; k++) {
    if (stale?.()) return t;
    const start = Math.min(Math.floor(((s.frames * (k + 0.5)) / points) - want / 2), Math.max(0, s.frames - want));
    const b = await read(Math.max(0, start), want);
    const nf = Math.floor(b.length / ba);
    e.fill(0);
    for (let i = 0, f = 0; i < nf; i++, f += ba) for (let c = 0, o = f; c < ch; c++, o += sw) { const v = rd(b, o) / full; e[c] += v * v; }
    for (let c = 0; c < ch; c++) db[c][k] = nf && e[c] > 0 ? 10 * Math.log10(e[c] / nf) : -Infinity;
    t.done = k + 1;
    if (onPart && (k % 64 === 63 || k === points - 1)) onPart({ ...t });
  }
  return t;
}

/** The mix's loudness at every point: all the given channels' power summed, in dB. */
export function envelope(t: Timeline, channels: number[]): Float32Array {
  const n = t.db[0]?.length ?? 0, out = new Float32Array(n).fill(-Infinity);
  for (let k = 0; k < t.done; k++) {
    let p = 0;
    for (const c of channels) { const v = t.db[c]?.[k]; if (v !== undefined && v > -200) p += 10 ** (v / 10); }
    out[k] = p > 0 ? 10 * Math.log10(p) : -Infinity;
  }
  return out;
}

const quantile = (xs: ArrayLike<number>, q: number) => {
  const a = Array.from(xs).filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.max(0, Math.floor(q * (a.length - 1))))] : -Infinity;
};

export interface Song { start: number; end: number }

/**
 * How busy the band is at each point, 0–1: the share of the channels with signal that are playing at
 * their usual level, smoothed over about 16 seconds. Also the levels a song rises above and a gap
 * falls below. Null when nothing in the session says where songs are.
 */
export function activity(t: Timeline, channels: number[]): { busy: Float32Array; up: number; down: number } | null {
  const n = t.done, step = t.step;
  if (n < 8 || !channels.length) return null;
  // Each channel is "playing" at a point when it's within reach of its own loud level: the midpoint
  // between its quiet (10th percentile) and loud (90th) levels, so a drum mic and a vocal are each
  // judged on their own terms. Channels that barely change (always-on noise, a room mic in a
  // steady hall) say nothing about songs and are left out.
  const voters: { c: number; at: number }[] = [];
  for (const c of channels) {
    const lo = quantile(t.db[c].subarray(0, n), 0.1), hi = quantile(t.db[c].subarray(0, n), 0.9);
    if (!Number.isFinite(hi) || hi < -80) continue;
    const floor = Number.isFinite(lo) ? lo : -120;
    if (hi - floor < 6) continue;
    voters.push({ c, at: Math.max(floor + (hi - floor) * 0.5, -70) });
  }
  if (!voters.length) return null;
  const act = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let on = 0;
    for (const v of voters) if (t.db[v.c][k] >= v.at) on++;
    act[k] = on / voters.length;
  }
  // Smoothed over about 16 seconds: one quiet bar or a short read between hits isn't a gap.
  const w = Math.max(1, Math.round(8 / step));
  const busy = new Float32Array(n);
  for (let k = 0, acc = 0; k < n + w; k++) {
    if (k < n) acc += act[k];
    if (k - 2 * w - 1 >= 0) acc -= act[k - 2 * w - 1];
    const mid = k - w;
    if (mid >= 0 && mid < n) busy[mid] = acc / (Math.min(n - 1, k) - Math.max(0, k - 2 * w) + 1);
  }
  // Halfway between how busy the gaps are and how busy the songs are, with a little hysteresis.
  const gap = quantile(busy, 0.1), full = quantile(busy, 0.9);
  if (full - gap < 0.15) return null;
  const mid = (gap + full) / 2;
  return { busy, up: mid + (full - gap) * 0.05, down: mid - (full - gap) * 0.05 };
}

/**
 * Where the songs are, in seconds. `channels` are the ones with signal; `markers` (seconds) pull a
 * song's start onto a marker set near it, since engineers often drop one as a song begins.
 * Songs shorter than `minSong` are dropped and gaps shorter than `minGap` are bridged.
 */
export function findSongs(t: Timeline, channels: number[], markers: number[] = [], { minSong = 60, minGap = 8, snap = 15 } = {}): Song[] {
  const n = t.done, step = t.step;
  if (n * step < minSong) return [];
  const a = activity(t, channels);
  if (!a) return [];
  const { busy, up, down } = a;
  const runs: Song[] = [];
  let inSong = false, from = 0;
  for (let k = 0; k < n; k++) {
    if (!inSong && busy[k] >= up) { inSong = true; from = k; }
    else if (inSong && busy[k] < down) { inSong = false; runs.push({ start: from * step, end: k * step }); }
  }
  if (inSong) runs.push({ start: from * step, end: n * step });
  // Bridge short gaps, drop short runs.
  const merged: Song[] = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && r.start - last.end < minGap) last.end = r.end; else merged.push({ ...r });
  }
  const songs = merged.filter((r) => r.end - r.start >= minSong);
  // Snap each start to the nearest marker within reach, if it doesn't cross the previous song.
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    const near = markers.filter((m) => Math.abs(m - s.start) <= snap && m < s.end && (i === 0 || m > songs[i - 1].end))
      .sort((a, b) => Math.abs(a - s.start) - Math.abs(b - s.start))[0];
    if (near !== undefined) s.start = near;
  }
  return songs;
}
