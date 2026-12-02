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

/**
 * One peak per point per channel (0..1 of full scale). `onPart` gets the arrays as they fill, so
 * the waveforms draw in from left to right; `stale()` stops the read when the session changes.
 */
export async function overview(s: OverviewSession, read: ReadBlock, {
  points = 240, frames = 512, onPart, stale,
}: { points?: number; frames?: number; onPart?(w: Float32Array[]): void; stale?(): boolean } = {}): Promise<Float32Array[]> {
  const ch = s.channels, ba = s.blockAlign, sw = s.bits / 8, rd = sampleReader(sw), full = 2 ** (s.bits - 1);
  const out = Array.from({ length: ch }, () => new Float32Array(points));
  const want = Math.max(1, Math.min(frames, Math.floor(s.frames / points)));
  for (let k = 0; k < points; k++) {
    if (stale?.()) return out;
    const start = Math.min(Math.floor((s.frames * k) / points), Math.max(0, s.frames - want));
    const b = await read(start, want);
    const nf = Math.floor(b.length / ba);
    for (let c = 0; c < ch; c++) {
      let pk = 0;
      for (let i = 0, o = c * sw; i < nf; i++, o += ba) { const v = Math.abs(rd(b, o)); if (v > pk) pk = v; }
      out[c][k] = pk / full;
    }
    if (onPart && (k % 24 === 23 || k === points - 1)) onPart(out.map((a) => a.slice()));
  }
  return out;
}
