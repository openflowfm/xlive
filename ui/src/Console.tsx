import { useEffect, useState, type ReactNode } from 'react';
import { Button, Fader, Knob, StatusDot, Surface, Text } from '@satoramoto/zen';
import { Console as Engine, MASTER, faderDb, type MasterState, type StripState } from './audio/console';
import { hms } from './engine/core.js';

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const signed = (v: number, d = 1) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;

/** Transport: play, where we are, a scrub bar with the session's markers. */
export function Transport({ engine, markers, duration }: { engine: Engine | null; markers: { seconds: number }[]; duration: number }) {
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [drag, setDrag] = useState<number | null>(null);
  useEffect(() => {
    if (!engine) return;
    let raf = 0;
    const tick = () => { setT(engine.player.position()); setPlaying(engine.player.isPlaying); raf = requestAnimationFrame(tick); };
    tick();
    engine.player.onEnded = () => setPlaying(false);
    return () => cancelAnimationFrame(raf);
  }, [engine]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!engine || e.code !== 'Space' || (e.target as HTMLElement)?.closest('input,textarea,[contenteditable]')) return;
      e.preventDefault();
      if (engine.player.isPlaying) engine.player.pause(); else void engine.player.play();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [engine]);
  const shown = drag ?? t;
  return (
    <div className="xl-transport">
      <Button label={playing ? 'Pause' : 'Play'} variant="primary" strong disabled={!engine}
        onPress={() => (engine?.player.isPlaying ? engine.player.pause() : engine?.player.play())} tip="Space" />
      <Button label="⏮" size="icon" variant="quiet" name="Back to start" disabled={!engine} onPress={() => engine?.player.seek(0)} />
      <Text role="numeral" tabular className="xl-time">{hms(shown)}</Text>
      <div className="xl-scrub">
        <input type="range" min={0} max={duration} step={0.01} value={shown} aria-label="Position" disabled={!engine}
          onChange={(e) => setDrag(+e.target.value)}
          onPointerUp={(e) => { engine?.player.seek(+(e.target as HTMLInputElement).value); setDrag(null); }}
          onKeyUp={(e) => { engine?.player.seek(+(e.target as HTMLInputElement).value); setDrag(null); }} />
        {markers.map((m, i) => (
          <button key={i} type="button" className="xl-marker" style={{ left: `${(m.seconds / duration) * 100}%` }}
            title={`Marker ${i + 1} · ${hms(m.seconds)}`} onClick={() => engine?.player.seek(m.seconds)} />
        ))}
      </div>
      <Text role="caption" tone="muted" tabular>{hms(duration)}</Text>
    </div>
  );
}

function useMeters(engine: Engine | null) {
  const empty = { strips: [] as number[], master: 0, reverb: 0, delay: 0 };
  const [m, setM] = useState(empty);
  useEffect(() => {
    if (!engine) return;
    // Peaks as meters read them: a dB scale from -60 to +6.
    const scale = (p: number) => (p <= 0.001 ? 0 : clamp((20 * Math.log10(p) + 60) / 66, 0, 1));
    const id = window.setInterval(() => {
      if (!engine.player.isPlaying) return setM(empty);
      const l = engine.levels();
      setM({ strips: l.strips.map(scale), master: scale(l.master), reverb: scale(l.reverb), delay: scale(l.delay) });
    }, 60);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine]);
  return m;
}

/** A vertical meter beside the fader: segments from -60 to +6 dB, amber near 0, red over. */
function VU({ value, label }: { value: number; label: string }) {
  const SEG = 24;
  const lit = Math.round(value * SEG);
  return (
    <Surface as="span" material="well" className="xl-vu" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={1} aria-valuenow={+value.toFixed(2)}>
      {Array.from({ length: SEG }, (_, i) => {
        const n = SEG - 1 - i; // top segment first
        const zone = n >= SEG - 2 ? 'red' : n >= SEG - 5 ? 'amber' : 'green';
        return <i key={i} data-zone={zone} data-on={n < lit || undefined} />;
      })}
    </Surface>
  );
}

/** A knob over a numeric range, stepping by `step` per notch; a click resets a centred one. */
function K({ label, value, min, max, step, text, center, onChange, hue }: {
  label: string; value: number; min: number; max: number; step: number; text: string; center?: boolean; hue?: 1 | 2 | 3 | 4 | 5; onChange(v: number): void;
}) {
  return (
    <Knob label={label} value="" tip={`${label} ${text}`} name={`${label} ${text}`} fraction={(value - min) / (max - min)} origin={center ? 'center' : 'min'} hue={hue}
      onstep={(d) => onChange(clamp(Math.round((value + d * step) / step) * step, min, max))}
      onpress={() => center && onChange(0)} />
  );
}

const db = (v: number) => (v <= -36 ? 'Kill' : signed(v));

/** One input module, top to bottom as on a Tascam Model 16: trim, EQ and the one-knob comp, echo sends, pan, mute/solo, the fader with its meter beside it, label. */
function Strip({ c, x, level, set }: { c: number; x: StripState; level: number; set(p: Partial<StripState>): void }) {
  return (
    <Surface layer="raised" border className="xl-strip" data-muted={x.mute || undefined}>
      <div className="xl-sec">
        <K label="Gain" value={x.trim} min={-24} max={24} step={0.5} center text={signed(x.trim)} onChange={(v) => set({ trim: v })} />
      </div>
      <div className="xl-sec" aria-label="EQ">
        <K label="Hi" value={x.high} min={-36} max={12} step={0.5} center hue={1} text={db(x.high)} onChange={(v) => set({ high: v })} />
        <K label="Mid" value={x.mid} min={-36} max={12} step={0.5} center hue={1} text={db(x.mid)} onChange={(v) => set({ mid: v })} />
        <K label="Lo" value={x.low} min={-36} max={12} step={0.5} center hue={1} text={db(x.low)} onChange={(v) => set({ low: v })} />
        <K label="Comp" value={x.comp} min={0} max={100} step={2} hue={2} text={x.comp ? `${x.comp}` : 'Off'} onChange={(v) => set({ comp: v })} />
      </div>
      <div className="xl-sec" aria-label="Echo sends">
        <K label="Rev" value={x.reverb} min={0} max={100} step={2} hue={3} text={`${x.reverb}`} onChange={(v) => set({ reverb: v })} />
        <K label="Dly" value={x.delay} min={0} max={100} step={2} hue={4} text={`${x.delay}`} onChange={(v) => set({ delay: v })} />
      </div>
      <div className="xl-sec">
        <K label="Pan" value={x.pan} min={-100} max={100} step={2} center text={x.pan === 0 ? 'C' : x.pan < 0 ? `L${-x.pan}` : `R${x.pan}`} onChange={(v) => set({ pan: v })} />
      </div>
      <div className="xl-strip-ms">
        <Button label="M" size="icon" on={x.mute} pressed={x.mute} name={`Mute channel ${c + 1}`} onPress={() => set({ mute: !x.mute })} />
        <Button label="S" size="icon" on={x.solo} pressed={x.solo} hue="t" name={`Solo channel ${c + 1}`} onPress={() => set({ solo: !x.solo })} />
      </div>
      <div className="xl-strip-fader">
        <Fader name={`${x.name || `Channel ${c + 1}`} level`} value={faderDb(x.fader)} level={x.fader} meter={level} kind="part" fillHeight onlevel={(v) => set({ fader: v })} />
        <VU value={level} label={`Channel ${c + 1} level`} />
      </div>
      <Surface as="label" material="screen" className="xl-scribble" title="Name this track">
        <Text role="caption" tabular>{c + 1}</Text>
        <input value={x.name} placeholder={`Ch ${c + 1}`} spellCheck={false} aria-label={`Name for channel ${c + 1}`}
          onChange={(e) => set({ name: e.target.value })} />
      </Surface>
    </Surface>
  );
}

/** A return track: the effect's own controls where an input has its EQ, then mute and a fader. */
function Return({ name, level, fader, mute, hue, onFader, onMute, children }: {
  name: string; level: number; fader: number; mute: boolean; hue: 3 | 4; onFader(v: number): void; onMute(): void; children: ReactNode;
}) {
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-return" data-muted={mute || undefined} data-hue={hue}>
      <div className="xl-sec xl-sec-grow" aria-label={`${name} controls`}>{children}</div>
      <div className="xl-strip-ms"><Button label="M" size="icon" on={mute} pressed={mute} name={`Mute ${name} return`} onPress={onMute} /></div>
      <div className="xl-strip-fader">
        <Fader name={`${name} return`} value={faderDb(fader)} level={fader} meter={level} kind="group" fillHeight onlevel={onFader} />
        <VU value={level} label={`${name} return level`} />
      </div>
      <Surface as="span" material="screen" className="xl-scribble"><Text role="caption">Ret</Text><Text role="label" truncate>{name}</Text></Surface>
    </Surface>
  );
}

function Master({ m, level, set }: { m: MasterState; level: number; set(p: Partial<MasterState>): void }) {
  return (
    <Surface layer="raised" border className="xl-strip xl-strip-master">
      <div className="xl-sec xl-sec-grow">
        <StatusDot hue={level > 0.97 ? 'd' : level > 0.01 ? 'ok' : 't'} glow={level > 0.01} name="Signal" />
      </div>
      <div className="xl-strip-fader">
        <Fader name="Master level" value={faderDb(m.fader)} level={m.fader} meter={level} kind="master" fillHeight onlevel={(v) => set({ fader: v })} />
        <VU value={level} label="Master level" />
      </div>
      <Surface as="span" material="screen" className="xl-scribble"><Text role="caption">L+R</Text><Text role="label">Master</Text></Surface>
    </Surface>
  );
}

/** The console: an input module for every channel with signal, the reverb and delay returns, and the master. */
export function ConsoleView({ engine, live, onChange, onName }: { engine: Engine; live: number[]; onChange(): void; onName(c: number, name: string): void }) {
  const [, bump] = useState(0);
  const meters = useMeters(engine);
  const set = (c: number) => (p: Partial<StripState>) => { engine.set(c, p); if ('name' in p) onName(c, p.name ?? ''); bump((n) => n + 1); onChange(); };
  const setM = (p: Partial<MasterState>) => { engine.setMaster(p); bump((n) => n + 1); onChange(); };
  const m = engine.masterState;
  return (
    <div className="xl-console">
      <div className="xl-strips">
        {live.map((c) => <Strip key={c} c={c} x={engine.strips[c]} level={meters.strips[c] ?? 0} set={set(c)} />)}
      </div>
      <div className="xl-bus">
        <Return name="Reverb" hue={3} level={meters.reverb} fader={m.reverbReturn} mute={m.reverbMute} onFader={(v) => setM({ reverbReturn: v })} onMute={() => setM({ reverbMute: !m.reverbMute })}>
          <K label="Dcy" value={m.reverbDecay} min={0.2} max={8} step={0.1} hue={3} text={`${m.reverbDecay.toFixed(1)}s`} onChange={(v) => setM({ reverbDecay: v })} />
          <K label="Tone" value={m.reverbTone} min={0} max={100} step={2} hue={3} text={`${m.reverbTone}`} onChange={(v) => setM({ reverbTone: v })} />
        </Return>
        <Return name="Delay" hue={4} level={meters.delay} fader={m.delayReturn} mute={m.delayMute} onFader={(v) => setM({ delayReturn: v })} onMute={() => setM({ delayMute: !m.delayMute })}>
          <K label="Time" value={m.delayTime} min={40} max={1500} step={5} hue={4} text={`${m.delayTime}ms`} onChange={(v) => setM({ delayTime: v })} />
          <K label="Fdbk" value={m.delayFeedback} min={0} max={90} step={2} hue={4} text={`${m.delayFeedback}`} onChange={(v) => setM({ delayFeedback: v })} />
          <K label="Tone" value={m.delayTone} min={0} max={100} step={2} hue={4} text={`${m.delayTone}`} onChange={(v) => setM({ delayTone: v })} />
        </Return>
        <Master m={m} level={meters.master} set={setM} />
      </div>
    </div>
  );
}

export { MASTER };
