import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Text } from '@satoramoto/zen';
import type { PlayerLike } from './audio/mix';
import type { Song } from './engine/songs';
import { hms } from './engine/core.js';

/**
 * The session bar, under the title bar: the transport, then the whole recording as one overview,
 * its loudness drawn as a waveform with the songs found in it marked out, the X-Live markers, and
 * the playhead. Click or drag anywhere on it to go there; the songs are the way to find your place
 * in a long show (Logic's and Ableton's arrangement overview, with Pro Tools' memory locations).
 * It sits at the top so it never sits on the edge of the screen that brings up the Dock.
 */
export function SessionBar({ player, duration, markers, env, songs, finding, onSeek }: {
  player: PlayerLike | null; duration: number; markers: { seconds: number }[];
  /** The mix's loudness across the session, dB per point (still filling while points are -Infinity). */
  env?: Float32Array; songs: Song[];
  /** Still reading the session for its songs. */
  finding?: boolean;
  /** Also told about a seek (the Channels tiles' playhead follows the player on its own). */
  onSeek?(seconds: number): void;
}) {
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!player) { setT(0); setPlaying(false); return; }
    let raf = 0;
    const tick = () => { setT(player.position()); setPlaying(player.isPlaying); raf = requestAnimationFrame(tick); };
    tick();
    player.onEnded = () => setPlaying(false);
    return () => cancelAnimationFrame(raf);
  }, [player]);

  const seek = (s: number) => { if (!player) return; const v = Math.max(0, Math.min(duration, s)); player.seek(v); onSeek?.(v); };
  // The song the playhead is in, or the last one before it.
  const at = songs.reduce((i, g, k) => (g.start <= t + 0.25 ? k : i), -1);
  const inSong = at >= 0 && t < songs[at].end;
  const prev = () => {
    // As in a DAW: back to this song's start, or to the one before if already there.
    const starts = [0, ...songs.map((g) => g.start), ...markers.map((m) => m.seconds)].sort((a, b) => a - b);
    seek([...starts].reverse().find((s) => s < t - 1.5) ?? 0);
  };
  const next = () => {
    const starts = [...songs.map((g) => g.start), ...markers.map((m) => m.seconds)].sort((a, b) => a - b);
    const s = starts.find((x) => x > t + 0.5);
    if (s !== undefined) seek(s);
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!player || (e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')) return;
      if (e.code === 'Space') { e.preventDefault(); if (player.isPlaying) player.pause(); else void player.play(); }
      // Return goes back to the start, as in Logic and Pro Tools; ⌥← and ⌥→ step through songs and markers.
      else if (e.key === 'Enter' && !(e.target as HTMLElement)?.closest('button,[role="button"],[role="slider"]')) { e.preventDefault(); seek(0); }
      else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
      else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); next(); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  return (
    <div className="xl-sbar xl-compact" role="toolbar" aria-label="Transport">
      <div className="xl-sbar-keys">
        <Button label="⏮" size="icon" variant="quiet" name="Previous song or marker" tip="Previous song or marker (⌥←)" disabled={!player} onPress={prev} />
        <Button label={playing ? 'Pause' : 'Play'} variant="primary" strong disabled={!player}
          onPress={() => (player?.isPlaying ? player.pause() : player?.play())} tip="Space" />
        <Button label="⏭" size="icon" variant="quiet" name="Next song or marker" tip="Next song or marker (⌥→)" disabled={!player || !(songs.length || markers.length)} onPress={next} />
      </div>
      <div className="xl-sbar-read">
        <Text role="numeral" tabular className="xl-time">{hms(t)}</Text>
        <Text role="caption" tone="muted" tabular className="xl-sbar-song">
          {songs.length ? (at >= 0 ? `${inSong ? 'Song' : 'After song'} ${at + 1} of ${songs.length}` : `${songs.length} songs`)
            : finding ? 'Finding songs…' : duration >= 120 ? 'No songs found' : ''}
        </Text>
      </div>
      <Overview duration={duration} t={t} markers={markers} env={env} songs={songs} disabled={!player} onSeek={seek} />
      <Text role="caption" tone="muted" tabular className="xl-sbar-len">{hms(duration)}</Text>
    </div>
  );
}

/** The overview itself: a slider over the whole session, drawn as the mix's loudness. */
function Overview({ duration, t, markers, env, songs, disabled, onSeek }: {
  duration: number; t: number; markers: { seconds: number }[]; env?: Float32Array; songs: Song[]; disabled: boolean; onSeek(s: number): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const d = duration || 1;
  // The loudness as a mirrored shape: 60 dB of range, louder outward, each column the loudest of
  // the points under it so short peaks still show at any width.
  const path = useMemo(() => {
    if (!env?.length) return '';
    const cols = Math.min(env.length, 1200), per = env.length / cols, top: string[] = [], bot: string[] = [];
    for (let i = 0; i < cols; i++) {
      let m = -Infinity;
      for (let k = Math.floor(i * per); k < Math.max(Math.floor(i * per) + 1, Math.floor((i + 1) * per)); k++) m = Math.max(m, env[k]);
      const y = Number.isFinite(m) ? Math.max(0.02, Math.min(1, (m + 60) / 60)) : 0;
      top.push(`${i} ${(1 - y).toFixed(3)}`, `${i + 1} ${(1 - y).toFixed(3)}`);
      bot.push(`${i + 1} ${(1 + y).toFixed(3)}`, `${i} ${(1 + y).toFixed(3)}`);
    }
    return { d: `M${top.join('L')}L${bot.reverse().join('L')}Z`, cols };
  }, [env]);
  const at = (clientX: number) => { const r = ref.current!.getBoundingClientRect(); return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * d; };
  const shown = drag ?? t;
  const song = (s: number) => songs.findIndex((g) => s >= g.start && s < g.end);
  const tip = hover === null ? null : (() => { const i = song(hover); return `${hms(hover)}${i >= 0 ? ` · Song ${i + 1}` : ''}`; })();
  return (
    <div ref={ref} className="xl-ov" role="slider" tabIndex={disabled ? -1 : 0} aria-label="Position in the session"
      aria-valuemin={0} aria-valuemax={Math.round(d)} aria-valuenow={Math.round(shown)} aria-valuetext={hms(shown)} aria-disabled={disabled || undefined}
      data-dragging={drag !== null || undefined}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* a scripted pointer */ }
        setDrag(at(e.clientX));
      }}
      onPointerMove={(e) => { const s = at(e.clientX); setHover(s); if (drag !== null) setDrag(s); }}
      onPointerUp={(e) => { if (drag === null) return; onSeek(at(e.clientX)); setDrag(null); }}
      onPointerCancel={() => setDrag(null)}
      onPointerLeave={() => setHover(null)}
      onKeyDown={(e) => {
        const big = e.shiftKey ? 30 : 5;
        if (e.key === 'ArrowLeft') onSeek(t - big);
        else if (e.key === 'ArrowRight') onSeek(t + big);
        else if (e.key === 'Home') onSeek(0);
        else if (e.key === 'End') onSeek(d);
        else if (e.key === 'PageUp') onSeek([...songs].reverse().find((g) => g.start < t - 1.5)?.start ?? 0);
        else if (e.key === 'PageDown') { const g = songs.find((x) => x.start > t + 0.5); if (g) onSeek(g.start); }
        else return;
        e.preventDefault();
      }}>
      {songs.map((g, i) => (
        <span key={i} className="xl-ov-song" data-odd={i % 2 || undefined} data-on={song(shown) === i || undefined}
          style={{ left: `${(g.start / d) * 100}%`, width: `${((g.end - g.start) / d) * 100}%` }}>
          <b>{i + 1}</b>
        </span>
      ))}
      {path ? (
        <svg className="xl-ov-wave" viewBox={`0 0 ${path.cols} 2`} preserveAspectRatio="none" aria-hidden><path d={path.d} /></svg>
      ) : <span className="xl-ov-wait" />}
      {markers.map((m, i) => <i key={i} className="xl-ov-marker" style={{ left: `${(m.seconds / d) * 100}%` }} title={`Marker ${i + 1} · ${hms(m.seconds)}`} />)}
      <i className="xl-ov-played" style={{ width: `${(shown / d) * 100}%` }} />
      <i className="xl-ov-head" style={{ left: `${(shown / d) * 100}%` }} />
      {hover !== null && drag === null && <i className="xl-ov-hover" style={{ left: `${(hover / d) * 100}%` }} />}
      {tip && <span className="xl-ov-tip" style={{ left: `${((drag ?? hover!) / d) * 100}%` }}>{drag !== null ? hms(drag) : tip}</span>}
    </div>
  );
}
