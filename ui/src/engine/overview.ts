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
   *  read, so `pair[c]` near 1 means c and c+1 carry the same source (a stereo pair, or dual mono). */
  pair: number[];
}

/**
 * Peaks and neighbour correlations from one pass of short reads across the session. `onPart` gets the arrays as they fill, so
 * the waveforms draw in from left to right; `stale()` stops the read when the session changes.
 */
export async function overview(s: OverviewSession, read: ReadBlock, {
  points = 240, frames = 512, onPart, stale,
}: { points?: number; frames?: number; onPart?(o: Overview): void; stale?(): boolean } = {}): Promise<Overview> {
  const ch = s.channels, ba = s.blockAlign, sw = s.bits / 8, rd = sampleReader(sw), full = 2 ** (s.bits - 1);
  const out = Array.from({ length: ch }, () => new Float32Array(points));
  // Running sums for each neighbour pair: xy, xx, yy (samples as -1..1; X-Live audio is DC-free,
  // so the means are taken as zero).
  const xy = new Float64Array(ch), xx = new Float64Array(ch);
  const pairOf = () => Array.from({ length: Math.max(0, ch - 1) }, (_, c) => (xx[c] > 0 && xx[c + 1] > 0 ? xy[c] / Math.sqrt(xx[c] * xx[c + 1]) : 0));
  const snap = (): Overview => ({ wave: out.map((a) => a.slice()), pair: pairOf() });
  const row = new Float64Array(ch);
  const want = Math.max(1, Math.min(frames, Math.floor(s.frames / points)));
  for (let k = 0; k < points; k++) {
    if (stale?.()) return snap();
    const start = Math.min(Math.floor((s.frames * k) / points), Math.max(0, s.frames - want));
    const b = await read(start, want);
    const nf = Math.floor(b.length / ba);
    const pk = new Float64Array(ch);
    for (let i = 0, f = 0; i < nf; i++, f += ba) {
      for (let c = 0, o = f; c < ch; c++, o += sw) { const v = rd(b, o) / full; row[c] = v; const a = Math.abs(v); if (a > pk[c]) pk[c] = a; xx[c] += v * v; }
      for (let c = 0; c < ch - 1; c++) xy[c] += row[c] * row[c + 1];
    }
    for (let c = 0; c < ch; c++) out[c][k] = pk[c];
    if (onPart && (k % 24 === 23 || k === points - 1)) onPart(snap());
  }
  return snap();
}

export interface PairHint { left: number; r: number; why: string }

const SIDE = /^(.*?)(?:[\s._-]+([lr])|[\s._-]*(left|right))$/i;

/**
 * Neighbours that look like stereo pairs: both have signal, their peaks are within 4.5 dB, and their
 * samples move together (r ≥ 0.5), or their names read as one source's L and R. Each channel is
 * in at most one pair; the most alike win.
 */
export function stereoHints(pair: number[], levels: (number | null)[], names: string[]): PairHint[] {
  const cands: PairHint[] = [];
  for (let c = 0; c < pair.length; c++) {
    const a = levels[c], b = levels[c + 1];
    if (a == null || b == null || a < -90 || b < -90) continue;
    const r = pair[c];
    const na = SIDE.exec((names[c] || '').trim()), nb = SIDE.exec((names[c + 1] || '').trim());
    const side = (m: RegExpExecArray) => (m[2] || m[3])[0].toLowerCase();
    const named = !!(na && nb && na[1].toLowerCase() === nb[1].toLowerCase() && side(na) === 'l' && side(nb) === 'r');
    if (named) cands.push({ left: c, r: Math.max(r, 0.5), why: `named ${names[c].trim()} / ${names[c + 1].trim()}` });
    else if (r >= 0.5 && Math.abs(a - b) <= 4.5) cands.push({ left: c, r, why: `${Math.round(r * 100)}% alike` });
  }
  cands.sort((x, y) => y.r - x.r);
  const used = new Set<number>(), out: PairHint[] = [];
  for (const h of cands) if (!used.has(h.left) && !used.has(h.left + 1)) { used.add(h.left); used.add(h.left + 1); out.push(h); }
  return out.sort((x, y) => x.left - y.left);
}
