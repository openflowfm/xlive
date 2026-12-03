import { loadFont } from '@remotion/google-fonts/InterTight';
import { createContext, useContext, useMemo } from 'react';
import { AbsoluteFill, Audio, Easing, Img, interpolate, Sequence, staticFile, useCurrentFrame } from 'remotion';
import { CUTS, FPS, H, W, type Cut, type CutName } from './edit';

const CutContext = createContext<Cut>(CUTS.app);
const useCut = () => useContext(CutContext);

// The openflow.fm look, as the visual[flow] teaser wears it: Inter Tight only, white, with
// [flow] lighter and grey; the only colour the violet-to-magenta stage light; the address in
// the site's white pill.
const { fontFamily: sans } = loadFont('normal', { weights: ['400', '500', '600'], subsets: ['latin'] });
const MUTED = '#acafb9';
const SHADOW = '0 2px 24px rgba(0,0,0,0.55)';
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;

/** The camera at each video frame: zoom and the point it looks at, eased between the keys, following the cursor. */
function useCamera() {
  const { CAMERA, LENGTH, PATH, footageAt, toStage } = useCut();
  return useMemo(() => {
    const out: { z: number; x: number; y: number }[] = [];
    let x = W / 2, y = H / 2, z = CAMERA[0].zoom, pi = 0;
    for (let f = 0; f < LENGTH; f++) {
      const t = footageAt(f);
      const key = [...CAMERA].reverse().find((k) => k.at <= t) ?? CAMERA[0];
      // The cursor's place by now, in video px.
      while (pi + 1 < PATH.length && PATH[pi + 1].at <= t) pi++;
      const cur = PATH.length ? toStage(PATH[pi].x, PATH[pi].y) : [W / 2, H / 2];
      const [tx, ty] = key.look ?? cur;
      // Follow gently: the cursor leads, the camera eases after it.
      const k = f === 0 ? 1 : 0.07, kz = f === 0 ? 1 : 0.06;
      x += (tx - x) * k; y += (ty - y) * k; z += (key.zoom - z) * kz;
      out.push({ z, x, y });
    }
    return out;
  }, [CAMERA, LENGTH, PATH, footageAt, toStage]);
}

const Footage = () => {
  const { LENGTH, FOOTAGE_END, FOOTAGE_START, OUTRO_START, footageAt, pictureAt, dir, win } = useCut();
  const frame = useCurrentFrame();
  const cam = useCamera()[Math.min(frame, LENGTH - 1)];
  const pic = pictureAt(footageAt(Math.min(frame, FOOTAGE_END)));
  // Keep the picture filling the frame: the point looked at can't pull an edge in.
  // Close up on the app, it stays inside its window: the desk only shows when the camera is back.
  const half = [W / 2 / cam.z, H / 2 / cam.z];
  const inside = win ? Math.min(1, Math.max(0, (cam.z - 1) / 0.3)) : 0;
  const box = win ? [win.x * inside, win.y * inside, W + (win.x + win.w - W) * inside, H + (win.y + win.h - H) * inside] : [0, 0, W, H];
  const fit = (lo: number, hi: number, h: number, v: number) => (hi - lo < 2 * h ? (lo + hi) / 2 : Math.min(hi - h, Math.max(lo + h, v)));
  const cx = fit(box[0], box[2], half[0], cam.x), cy = fit(box[1], box[3], half[1], cam.y);
  const fadeIn = interpolate(frame, [0, FOOTAGE_START * 0.8], [0, 1], clamp);
  // The app's window opens over the desk as the video starts.
  const open = interpolate(frame, [0, FOOTAGE_START], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const img = <Img src={staticFile(`${dir}/${pic.name}`)} style={{ width: win ? win.w : W, height: win ? win.h : H, display: 'block' }} />;
  const toOutro = interpolate(frame, [OUTRO_START - 12, OUTRO_START + 18], [0, 1], clamp);
  return (
    <AbsoluteFill style={{ opacity: fadeIn }}>
      <AbsoluteFill style={{
        transform: `scale(${cam.z * (1 + toOutro * 0.06)}) translate(${W / 2 - cx}px, ${H / 2 - cy}px)`,
        transformOrigin: '50% 50%', filter: toOutro ? `blur(${toOutro * 18}px) brightness(${1 - toOutro * 0.55})` : undefined,
      }}>
        {win ? (
          <>
            <Desk />
            <div style={{
              position: 'absolute', left: win.x, top: win.y, width: win.w, height: win.h, borderRadius: 12 * win.k, overflow: 'hidden',
              boxShadow: '0 0 0 1px rgba(0,0,0,0.6), 0 40px 120px rgba(0,0,0,0.65), 0 12px 32px rgba(0,0,0,0.4)',
              opacity: open, transform: `scale(${0.94 + 0.06 * open})`,
            }}>
              {img}
              <TrafficLights k={win.k} />
              <div style={{ position: 'absolute', inset: 0, borderRadius: 12 * win.k, boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.14)' }} />
            </div>
          </>
        ) : img}
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

/** The desk under the app's window: the site's near-black, the stage light from above. */
const Desk = () => (
  <AbsoluteFill style={{
    background: 'radial-gradient(ellipse 75% 70% at 28% -8%, rgba(167,139,250,0.75), transparent 72%), radial-gradient(ellipse 65% 65% at 82% -4%, rgba(244,114,182,0.55), transparent 72%), radial-gradient(ellipse 90% 40% at 50% 110%, rgba(124,156,255,0.18), transparent 70%), #0e0e0e',
  }} />
);

/** macOS's window buttons, where the app puts them (tauri.conf.json: trafficLightPosition). */
const TrafficLights = ({ k }: { k: number }) => (
  <div style={{ position: 'absolute', left: 13 * k, top: 10 * k, display: 'flex', gap: 8 * k }}>
    {['#ff5f57', '#febc2e', '#28c840'].map((c) => (
      <i key={c} style={{ width: 12 * k, height: 12 * k, borderRadius: '50%', background: c, boxShadow: 'inset 0 0 0 0.5px rgba(0,0,0,0.25)' }} />
    ))}
  </div>
);

/** One caption per chapter, low and centred, from the story's own words. */
const Captions = () => {
  const { MARKS, FOOTAGE_END, OUTRO_START, frameOf } = useCut();
  const frame = useCurrentFrame();
  const caps = MARKS.filter((m) => m.caption).map((m, i, all) => {
    const from = frameOf(m.at) + 6;
    const next = all[i + 1] ? frameOf(all[i + 1].at) : FOOTAGE_END;
    return { text: m.caption!, from, to: Math.min(next, from + Math.round(4.2 * FPS)) };
  });
  const c = caps.find((x) => frame >= x.from && frame < x.to + 10);
  if (!c || frame >= OUTRO_START - 10) return null;
  const v = interpolate(frame, [c.from, c.from + 10, c.to, c.to + 10], [0, 1, 1, 0], { ...clamp, easing: Easing.out(Easing.cubic) });
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 86 }}>
      <div style={{
        fontFamily: sans, fontWeight: 500, fontSize: 40, color: 'white', letterSpacing: -0.2,
        padding: '14px 30px', borderRadius: 999, background: 'rgba(14,14,14,0.74)', backdropFilter: 'blur(12px)',
        boxShadow: '0 10px 40px rgba(0,0,0,0.35)', opacity: v, transform: `translateY(${(1 - v) * 14}px)`,
      }}>
        {c.text}
      </div>
    </AbsoluteFill>
  );
};

/** While the export plays faster than life, a quiet note says so. */
const SpedUp = () => {
  const { FOOTAGE_END, frameOf, mark, spedUp } = useCut();
  const frame = useCurrentFrame();
  const from = frameOf(mark('progress'));
  if (!spedUp(frame)) return null;
  const v = interpolate(frame, [from, from + 8, FOOTAGE_END - 8, FOOTAGE_END], [0, 1, 1, 0], clamp);
  return (
    <div style={{ position: 'absolute', left: 40, top: 36, fontFamily: sans, fontWeight: 500, fontSize: 24, color: MUTED, opacity: v,
      padding: '8px 18px', borderRadius: 999, background: 'rgba(14,14,14,0.7)' }}>
      Sped up · about 9 min for a 2 h 11 min show
    </div>
  );
};

/** The name, held back until the end, over the stage light. */
const Outro = () => {
  const { OUTRO_START } = useCut();
  const frame = useCurrentFrame() - OUTRO_START;
  if (frame < -12) return null;
  const rise = (at: number) => interpolate(frame, [at, at + 16], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });
  const light = interpolate(frame, [-12, 20], [0, 1], clamp);
  const name = rise(0), tag = rise(10), sub = rise(22), site = rise(34);
  const out = interpolate(frame, [Math.round(4.9 * FPS), Math.round(5.5 * FPS)], [1, 0], clamp);
  return (
    <AbsoluteFill style={{ opacity: out }}>
      <AbsoluteFill style={{ opacity: light, background: 'radial-gradient(ellipse 70% 55% at 50% 0%, rgba(167,139,250,0.30), rgba(244,114,182,0.12) 45%, transparent 75%)' }} />
      <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', flexDirection: 'column' }}>
        <div style={{ fontFamily: sans, fontWeight: 600, fontSize: 150, color: 'white', letterSpacing: -3, opacity: name, transform: `translateY(${(1 - name) * 24}px)`, textShadow: SHADOW }}>
          xlive<span style={{ fontWeight: 400, color: MUTED }}>[flow]</span>
        </div>
        <div style={{ fontFamily: sans, fontWeight: 500, fontSize: 50, color: 'white', opacity: tag, marginTop: 10, textShadow: SHADOW }}>
          Your X-Live Card, as DAW Stems
        </div>
        <div style={{ fontFamily: sans, fontWeight: 400, fontSize: 32, color: MUTED, opacity: sub, marginTop: 26, transform: `translateY(${(1 - sub) * 16}px)` }}>
          Free and open source · In your browser, or the Mac and Windows app
        </div>
        <div style={{
          fontFamily: sans, fontWeight: 500, fontSize: 42, color: '#0e0e0e', opacity: site, marginTop: 46,
          transform: `translateY(${(1 - site) * 18}px)`, padding: '12px 36px', borderRadius: 999,
          background: 'linear-gradient(to top, rgba(255,255,255,0.62), #fff)',
        }}>
          openflow.fm/xlive
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

/**
 * The sound, rendered offline from the same made-up show (scripts/soundtrack.mjs): the song
 * before quietly under the opening, then from the moment Play is pressed the song the
 * playhead is on, as the console plays it; under the rest once paused, out with the name.
 */
const Sound = () => {
  const { LENGTH, frameOf, mark } = useCut();
  const play = frameOf(mark('playing')), pause = frameOf(mark('paused'));
  const end = LENGTH;
  return (
    <>
      <Sequence from={0} durationInFrames={play + 6}>
        <Audio src={staticFile('song2.wav')} volume={(f) => interpolate(f, [0, FPS, play - 4, play + 4], [0, 0.2, 0.2, 0], clamp)} />
      </Sequence>
      <Sequence from={play}>
        {/* song3.wav starts at 441 s; the marker Play starts from is at 443 s. */}
        <Audio src={staticFile('song3.wav')} startFrom={2 * FPS} volume={(f) => {
          const g = f + play;
          return interpolate(g, [play, play + 3, pause, pause + 20, end - 45, end - 2], [0, 0.95, 0.95, 0.3, 0.3, 0], clamp);
        }} />
      </Sequence>
    </>
  );
};

export const Demo = ({ cut }: { cut: CutName }) => (
  <CutContext.Provider value={CUTS[cut]}>
    <AbsoluteFill style={{ backgroundColor: '#0e0e0e' }}>
      <Footage />
      <Captions />
      <SpedUp />
      <Outro />
      <Sound />
    </AbsoluteFill>
  </CutContext.Provider>
);

