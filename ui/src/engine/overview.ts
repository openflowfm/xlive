// Waveform overviews for the Channels view: short reads spread across the whole session, each
// reduced to one peak per channel. Read straight from the source through the same block reader
// the player uses, so it works the same on a card in the app, in the browser, and for the demo.
import type { ReadBlock } from './player';

export interface OverviewSession { channels: number; bits: number; blockAlign: number; frames: number }

function sampleReader(bytes: number) {
  if (bytes === 2) return (b: Uint8Array, i: number) => ((b[i] | (b[i + 1] << 8)) << 16) >> 16;
  if (bytes === 3) return (b: Uint8Array, i: number) => ((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) << 8) >> 8;
  return (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
}

export interface Overview {
  /** One peak per point per channel (0..1 of full scale). */
  wave: Float32Array[];
  /** How alike each channel is to the next one: the Pearson correlation of their samples over every
   *  read, so `pair[c]` near ±1 means c and c+1 carry the same source (a stereo pair, or dual mono;
   *  negative when one side is polarity-flipped). Spaced mics and wide synths sit lower, around 0.3. */
  pair: number[];
  /** How alike each channel's loudness over time is to the next one's: the Pearson correlation of the
   *  per-read RMS (in dB) of c and c+1. Stereo pairs sit at 0.99 and up; different instruments in the
   *  same songs share the show's gaps and land around 0.9. */
  envelope: number[];
  /** Each channel's RMS level over every read, dBFS (-Infinity for digital silence). */
  rms: number[];
}

/** Pearson correlation of two equal-length series (0 when either is flat). */
function pearson(a: ArrayLike<number>, b: ArrayLike<number>, n: number): number {
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < n; i++) { const u = a[i] - ma, v = b[i] - mb; ab += u * v; aa += u * u; bb += v * v; }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/**
 * Peaks, levels and neighbour likeness from one pass of short reads across the session. `onPart` gets the arrays as they fill, so
 * the waveforms draw in from left to right; `stale()` stops the read when the session changes.
 */
export async function overview(s: OverviewSession, read: ReadBlock, {
  points = 240, frames = 512, onPart, stale,
}: { points?: number; frames?: number; onPart?(o: Overview): void; stale?(): boolean } = {}): Promise<Overview> {
  const ch = s.channels, ba = s.blockAlign, sw = s.bits / 8, rd = sampleReader(sw), full = 2 ** (s.bits - 1);
  const out = Array.from({ length: ch }, () => new Float32Array(points));
  // Per-read loudness (dB) per channel, for the envelope correlation.
  const env = Array.from({ length: ch }, () => new Float32Array(points));
  // Running sums for each neighbour pair: xy, xx (samples as -1..1; X-Live audio is DC-free,
  // so the means are taken as zero). `n` counts the samples read per channel.
  const xy = new Float64Array(ch), xx = new Float64Array(ch);
  let n = 0, done = 0;
  const snap = (): Overview => ({
    wave: out.map((a) => a.slice()),
    pair: Array.from({ length: Math.max(0, ch - 1) }, (_, c) => (xx[c] > 0 && xx[c + 1] > 0 ? xy[c] / Math.sqrt(xx[c] * xx[c + 1]) : 0)),
    envelope: Array.from({ length: Math.max(0, ch - 1) }, (_, c) => (done > 2 ? pearson(env[c], env[c + 1], done) : 0)),
    rms: Array.from(xx, (v) => (v > 0 && n ? 10 * Math.log10(v / n) : -Infinity)),
  });
  const row = new Float64Array(ch), e = new Float64Array(ch);
  const want = Math.max(1, Math.min(frames, Math.floor(s.frames / points)));
  for (let k = 0; k < points; k++) {
    if (stale?.()) return snap();
    const start = Math.min(Math.floor((s.frames * k) / points), Math.max(0, s.frames - want));
    const b = await read(start, want);
    const nf = Math.floor(b.length / ba);
    const pk = new Float64Array(ch);
    e.fill(0);
    for (let i = 0, f = 0; i < nf; i++, f += ba) {
      for (let c = 0, o = f; c < ch; c++, o += sw) { const v = rd(b, o) / full; row[c] = v; const a = Math.abs(v); if (a > pk[c]) pk[c] = a; e[c] += v * v; }
      for (let c = 0; c < ch - 1; c++) xy[c] += row[c] * row[c + 1];
    }
    for (let c = 0; c < ch; c++) { out[c][k] = pk[c]; xx[c] += e[c]; env[c][k] = 10 * Math.log10(nf ? e[c] / nf + 1e-12 : 1e-12); }
    n += nf; done = k + 1;
    if (onPart && (k % 24 === 23 || k === points - 1)) onPart(snap());
  }
  return snap();
}

export interface PairStats { pair: number[]; envelope: number[]; rms: number[] }
export interface PairHint { left: number; score: number; why: string }

const SIDE = /^(.*?)(?:[\s._-]+([lr])|[\s._-]*(left|right))$/i;

/**
 * Neighbours that look like stereo pairs. Both need signal and RMS levels within 8 dB, then any of:
 *  - names that read as one source's L and R ("OH L" / "OH R");
 *  - samples that move together strongly, |r| ≥ 0.6 (tight pairs, dual mono; either polarity);
 *  - samples that move together somewhat, |r| ≥ 0.25, with loudness over time that tracks closely
 *    (envelope ≥ 0.98): spaced mics and wide synths, which measured r 0.34 to 0.43 on a real show;
 *  - the same name on both, with envelope ≥ 0.98 ("Nord" / "Nord");
 *  - loudness that tracks almost exactly (envelope ≥ 0.995) at nearly the same level (within 3 dB).
 * Two instruments in the same songs share the show's gaps, so their envelopes still correlate around
 * 0.9 to 0.97, and their samples barely at all; neither passes. Each channel is in at most one
 * pair; the most alike win.
 */
export function stereoHints({ pair, envelope, rms }: PairStats, levels: (number | null)[], names: string[]): PairHint[] {
  const cands: PairHint[] = [];
  for (let c = 0; c < pair.length; c++) {
    const a = levels[c], b = levels[c + 1];
    if (a == null || b == null || a < -90 || b < -90) continue;
    const r = Math.abs(pair[c] ?? 0), env = envelope?.[c] ?? 0;
    const apart = Math.abs((rms?.[c] ?? a) - (rms?.[c + 1] ?? b));
    if (!(apart <= 8)) continue;
    const nameA = (names[c] || '').trim(), nameB = (names[c + 1] || '').trim();
    const na = SIDE.exec(nameA), nb = SIDE.exec(nameB);
    const side = (m: RegExpExecArray) => (m[2] || m[3])[0].toLowerCase();
    const named = !!(na && nb && na[1].toLowerCase() === nb[1].toLowerCase() && side(na) === 'l' && side(nb) === 'r');
    const same = !!nameA && nameA.toLowerCase() === nameB.toLowerCase();
    const stats = `r ${pair[c].toFixed(2)}, envelope ${env.toFixed(2)}, ${apart.toFixed(0)} dB apart`;
    let why = '';
    if (named) why = `named ${nameA} / ${nameB}`;
    else if (r >= 0.6) why = stats;
    else if (r >= 0.25 && env >= 0.98) why = stats;
    else if (same && env >= 0.98) why = `both named ${nameA}; ${stats}`;
    else if (env >= 0.995 && apart <= 3) why = stats;
    if (why) cands.push({ left: c, score: (named ? 2 : 0) + r + env, why });
  }
  cands.sort((x, y) => y.score - x.score);
  const used = new Set<number>(), out: PairHint[] = [];
  for (const h of cands) if (!used.has(h.left) && !used.has(h.left + 1)) { used.add(h.left); used.add(h.left + 1); out.push(h); }
  return out.sort((x, y) => x.left - y.left);
}
