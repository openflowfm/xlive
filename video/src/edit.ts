// The cut: which parts of the Tour recording play, how fast, where the camera looks, and
// when the sound changes. Times in the recording are ms after the story starts rolling
// (public/tour/frames.json, made by scripts/record.mjs); video times are frames.
import tour from '../public/tour/frames.json';

export const FPS = 30;
export interface Frame { name: string; t: number }
export interface Mark { name: string; at: number; caption?: string }
export const FRAMES: Frame[] = tour.frames;
export const MARKS: Mark[] = tour.marks;
export const mark = (name: string) => MARKS.find((m) => m.name === name)?.at ?? 0;
const END = FRAMES.at(-1)!.t;

/** Fade in from black on the first frame, held this long (s). */
export const LEAD = 1;
/** The recording's parts, in order, each at a speed (2 = twice as fast). */
export const SEGMENTS = [
  { from: 0, to: mark('progress'), speed: 1 },
  // The export's progress: already sped up by the story (it says so), twice again here.
  { from: mark('progress'), to: END, speed: 2.2 },
];
/** The last frame held before the end card (s), and the end card (s). */
export const HOLD = 1.6;
export const OUTRO = 5.5;

const segFrames = SEGMENTS.map((s) => Math.round(((s.to - s.from) / 1000 / s.speed) * FPS));
export const FOOTAGE_START = Math.round(LEAD * FPS);
export const FOOTAGE_END = FOOTAGE_START + segFrames.reduce((a, b) => a + b, 0);
export const OUTRO_START = FOOTAGE_END + Math.round(HOLD * FPS);
export const LENGTH = OUTRO_START + Math.round(OUTRO * FPS);

/** The recording's time (ms) shown at a video frame. */
export function footageAt(frame: number): number {
  let f = frame - FOOTAGE_START;
  if (f <= 0) return 0;
  for (let i = 0; i < SEGMENTS.length; i++) {
    if (f < segFrames[i]) return SEGMENTS[i].from + (f / FPS) * 1000 * SEGMENTS[i].speed;
    f -= segFrames[i];
  }
  return END;
}
/** The video frame showing a moment of the recording. */
export function frameOf(ms: number): number {
  let frame = FOOTAGE_START;
  for (let i = 0; i < SEGMENTS.length; i++) {
    const s = SEGMENTS[i];
    if (ms < s.to || i === SEGMENTS.length - 1) return frame + Math.round(((Math.max(ms, s.from) - s.from) / 1000 / s.speed) * FPS);
    frame += segFrames[i];
  }
  return frame;
}
/** Whether a stretch of video is sped up (the progress part says so on screen). */
export const spedUp = (frame: number) => frame >= frameOf(mark('progress')) && frame < FOOTAGE_END;

/** The recording's frame (its picture) at a time: the last one painted by then. */
export function pictureAt(ms: number): Frame {
  let lo = 0, hi = FRAMES.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (FRAMES[mid].t <= ms) lo = mid; else hi = mid - 1; }
  return FRAMES[lo];
}

// ---------------------------------------------------------------- camera
/** The page is drawn at 1440x810 and recorded at 1920x1080: page px → video px. */
export const PAGE = 1920 / 1440;
/**
 * How close the camera is, from each moment of the recording on: 1 is the whole window.
 * Where a key has a `look`, the camera looks there (video px); otherwise it follows the cursor.
 */
export const CAMERA: { at: number; zoom: number; look?: [number, number] }[] = [
  { at: 0, zoom: 1.45, look: [960, 260] },           // the welcome's headline
  { at: 1800, zoom: 1.0, look: [960, 540] },          // then the whole window as the card opens
  { at: mark('channels'), zoom: 1.3 },                // the channel tiles, following the cursor
  { at: mark('console') + 1200, zoom: 1.0, look: [960, 540] }, // the whole console
  { at: mark('eq') - 400, zoom: 1.75 },               // close on the strip, the group, the returns
  { at: mark('master') - 300, zoom: 1.55 },
  { at: mark('paused') + 300, zoom: 1.0, look: [960, 540] },
  { at: mark('export') + 200, zoom: 1.5, look: [1500, 330] }, // the export panel
];
export const PATH = (tour as { path?: { at: number; x: number; y: number }[] }).path ?? [];
