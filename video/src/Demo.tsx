import { loadFont } from '@remotion/google-fonts/InterTight';
import { useMemo } from 'react';
import { AbsoluteFill, Audio, Easing, Img, interpolate, Sequence, staticFile, useCurrentFrame } from 'remotion';
import {
  CAMERA, FOOTAGE_END, FOOTAGE_START, FPS, LENGTH, MARKS, OUTRO_START, PAGE, PATH,
  footageAt, frameOf, mark, pictureAt, spedUp,
} from './edit';

// The openflow.fm look, as the visual[flow] teaser wears it: Inter Tight only, white, with
// [flow] lighter and grey; the only colour the violet-to-magenta stage light; the address in
// the site's white pill.
const { fontFamily: sans } = loadFont('normal', { weights: ['400', '500', '600'], subsets: ['latin'] });
const MUTED = '#acafb9';
const SHADOW = '0 2px 24px rgba(0,0,0,0.55)';
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;
const W = 1920, H = 1080;

/** The camera at each video frame: zoom and the point it looks at, eased between the keys, following the cursor. */
function useCamera() {
  return useMemo(() => {
    const out: { z: number; x: number; y: number }[] = [];
    let x = W / 2, y = H / 2, z = CAMERA[0].zoom, pi = 0;
    for (let f = 0; f < LENGTH; f++) {
      const t = footageAt(f);
      const key = [...CAMERA].reverse().find((k) => k.at <= t) ?? CAMERA[0];
      // The cursor's place by now, in video px.
      while (pi + 1 < PATH.length && PATH[pi + 1].at <= t) pi++;
      const cur = PATH.length ? [PATH[pi].x * PAGE, PATH[pi].y * PAGE] : [W / 2, H / 2];
      const [tx, ty] = key.look ?? cur;
      // Follow gently: the cursor leads, the camera eases after it.
      const k = f === 0 ? 1 : 0.07, kz = f === 0 ? 1 : 0.06;
      x += (tx - x) * k; y += (ty - y) * k; z += (key.zoom - z) * kz;
      out.push({ z, x, y });
    }
    return out;
  }, []);
}

const Footage = () => {
  const frame = useCurrentFrame();
  const cam = useCamera()[Math.min(frame, LENGTH - 1)];
  const pic = pictureAt(footageAt(Math.min(frame, FOOTAGE_END)));
  // Keep the picture filling the frame: the point looked at can't pull an edge in.
  const half = [W / 2 / cam.z, H / 2 / cam.z];
  const cx = Math.min(W - half[0], Math.max(half[0], cam.x)), cy = Math.min(H - half[1], Math.max(half[1], cam.y));
  const fadeIn = interpolate(frame, [0, FOOTAGE_START * 0.8], [0, 1], clamp);
  const toOutro = interpolate(frame, [OUTRO_START - 12, OUTRO_START + 18], [0, 1], clamp);
  return (
    <AbsoluteFill style={{ opacity: fadeIn }}>
      <AbsoluteFill style={{
        transform: `scale(${cam.z * (1 + toOutro * 0.06)}) translate(${W / 2 - cx}px, ${H / 2 - cy}px)`,
        transformOrigin: '50% 50%', filter: toOutro ? `blur(${toOutro * 18}px) brightness(${1 - toOutro * 0.55})` : undefined,
      }}>
        <Img src={staticFile(`tour/${pic.name}`)} style={{ width: W, height: H }} />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

/** One caption per chapter, low and centred, from the story's own words. */
const Captions = () => {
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

export const Demo = () => (
  <AbsoluteFill style={{ backgroundColor: '#0e0e0e' }}>
    <Footage />
    <Captions />
    <SpedUp />
    <Outro />
    <Sound />
  </AbsoluteFill>
);

