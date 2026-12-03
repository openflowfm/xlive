// The cuts: which parts of a Tour recording play, how fast, where the camera looks, and where
// the window sits. Times in a recording are ms after the story starts rolling (frames.json,
// made by scripts/record.mjs); video times are frames.
import appTour from '../public/tour-app/frames.json';
import pageTour from '../public/tour/frames.json';

export const FPS = 30;
export const W = 1920, H = 1080;
export interface Frame { name: string; t: number }
export interface Mark { name: string; at: number; caption?: string }
interface Tour { frames: Frame[]; marks: Mark[]; path?: { at: number; x: number; y: number }[]; page?: { width: number; height: number } }

/** Fade in from black on the first frame, held this long (s); the last frame held, and the end card (s). */
export const LEAD = 1, HOLD = 1.6, OUTRO = 5.5;

export interface Win { x: number; y: number; w: number; h: number; k: number }

export function makeCut(tour: Tour, dir: string, win: Win | null) {
  const FRAMES = tour.frames, MARKS = tour.marks, PATH = tour.path ?? [];
  const mark = (name: string) => MARKS.find((m) => m.name === name)?.at ?? 0;
  const END = FRAMES.at(-1)!.t;
  const SEGMENTS = [
    { from: 0, to: mark('progress'), speed: 1 },
    // The export's progress: already sped up by the story (it says so), twice again here.
    { from: mark('progress'), to: END, speed: 2.2 },
  ];
  const segFrames = SEGMENTS.map((s) => Math.round(((s.to - s.from) / 1000 / s.speed) * FPS));
  const FOOTAGE_START = Math.round(LEAD * FPS);
  const FOOTAGE_END = FOOTAGE_START + segFrames.reduce((a, b) => a + b, 0);
  const OUTRO_START = FOOTAGE_END + Math.round(HOLD * FPS);
  const LENGTH = OUTRO_START + Math.round(OUTRO * FPS);

  function footageAt(frame: number): number {
    let f = frame - FOOTAGE_START;
    if (f <= 0) return 0;
    for (let i = 0; i < SEGMENTS.length; i++) {
      if (f < segFrames[i]) return SEGMENTS[i].from + (f / FPS) * 1000 * SEGMENTS[i].speed;
      f -= segFrames[i];
    }
    return END;
  }
  function frameOf(ms: number): number {
    let frame = FOOTAGE_START;
    for (let i = 0; i < SEGMENTS.length; i++) {
      const s = SEGMENTS[i];
      if (ms < s.to || i === SEGMENTS.length - 1) return frame + Math.round(((Math.max(ms, s.from) - s.from) / 1000 / s.speed) * FPS);
      frame += segFrames[i];
    }
    return frame;
  }
  function pictureAt(ms: number): Frame {
    let lo = 0, hi = FRAMES.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (FRAMES[mid].t <= ms) lo = mid; else hi = mid - 1; }
    return FRAMES[lo];
  }
  /** A page point (px) where it is in the video at zoom 1. */
  const page = tour.page ?? { width: 1440, height: 810 };
  const toStage = (x: number, y: number): [number, number] =>
    win ? [win.x + x * win.k, win.y + y * win.k] : [x * (W / page.width), y * (H / page.height)];
  const centre: [number, number] = [W / 2, H / 2];
  /**
   * How close the camera is from each moment of the recording on: 1 shows the whole frame.
   * With a `look` (a page point) it looks there; without, it follows the cursor.
   */
  const CAMERA: { at: number; zoom: number; look?: [number, number] }[] = win ? [
    { at: 0, zoom: 1.0, look: centre },                       // the app's window, over the desk
    { at: mark('channels'), zoom: 1.3 },                      // the channel tiles, following the cursor
    { at: mark('console') + 1200, zoom: 1.0, look: centre },  // the whole console
    { at: mark('eq') - 400, zoom: 1.75 },                     // close on the strip, the group, the returns
    { at: mark('master') - 300, zoom: 1.55 },
    { at: mark('paused') + 300, zoom: 1.0, look: centre },
    { at: mark('export') + 200, zoom: 1.5, look: toStage(1140, 260) }, // the export panel
  ] : [
    { at: 0, zoom: 1.45, look: [960, 260] },                  // the welcome's headline
    { at: 1800, zoom: 1.0, look: centre },
    { at: mark('channels'), zoom: 1.3 },
    { at: mark('console') + 1200, zoom: 1.0, look: centre },
    { at: mark('eq') - 400, zoom: 1.75 },
    { at: mark('master') - 300, zoom: 1.55 },
    { at: mark('paused') + 300, zoom: 1.0, look: centre },
    { at: mark('export') + 200, zoom: 1.5, look: [1500, 330] },
  ];
  return {
    dir, win, FRAMES, MARKS, PATH, CAMERA, LENGTH, FOOTAGE_START, FOOTAGE_END, OUTRO_START,
    mark, footageAt, frameOf, pictureAt, toStage,
    spedUp: (frame: number) => frame >= frameOf(mark('progress')) && frame < FOOTAGE_END,
  };
}
export type Cut = ReturnType<typeof makeCut>;

/** The desktop app's window: its 1320×860 page placed over the desk, a little in from the edges. */
const APP_WIN: Win = { x: 220, y: 58, w: 1480, h: Math.round(860 * (1480 / 1320)), k: 1480 / 1320 };

export const CUTS = {
  app: makeCut(appTour as Tour, 'tour-app', APP_WIN),
  page: makeCut(pageTour as Tour, 'tour', null),
};
export type CutName = keyof typeof CUTS;
