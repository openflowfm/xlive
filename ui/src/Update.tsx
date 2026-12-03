// In-place updates for the desktop app: asks the Rust side (update_check / update_install in
// src-tauri/src/lib.rs) whether the chosen release track has something newer, and offers it in the
// header. Shows nothing when up to date, offline, or in a build without the updater configured.
//
// Two tracks, chosen in Settings and kept in localStorage:
//   Stable  tagged releases (vX.Y.Z), what everyone gets by default.
//   Latest  a signed, notarised build of every merge to main, versioned like 0.1.3-latest.42.
import { useEffect, useState } from 'react';
import { Button, Segmented, Stack, Text } from '@satoramoto/zen';

const T = (window as any).__TAURI__;
const invoke = <R,>(cmd: string, args?: Record<string, unknown>): Promise<R> => T.core.invoke(cmd, args);

export type Track = 'stable' | 'latest';
const TRACK_KEY = 'xlive.track';

export function savedTrack(): Track {
  try { return localStorage.getItem(TRACK_KEY) === 'latest' ? 'latest' : 'stable'; } catch { return 'stable'; }
}
export function saveTrack(t: Track) {
  try { localStorage.setItem(TRACK_KEY, t); } catch { /* not kept */ }
}

export function UpdateButton({ track }: { track: Track }) {
  const [version, setVersion] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'installing' | 'failed'>('idle');
  useEffect(() => {
    if (!T?.core?.invoke) return;
    let live = true;
    setVersion(null);
    setState('idle');
    invoke<{ version: string } | null>('update_check', { track })
      .then((u) => { if (live) setVersion(u?.version ?? null); }).catch(() => {});
    return () => { live = false; };
  }, [track]);
  if (!version) return null;
  const install = () => {
    setState('installing');
    // On success the app restarts into the new version, so only a failure comes back.
    invoke('update_install', { track }).catch(() => setState('failed'));
  };
  return (
    <Button label={state === 'failed' ? 'Update failed, retry' : `Update to ${version}`} variant="secondary"
      waiting={state === 'installing'} disabled={state === 'installing'} onPress={install}
      tip="Download the new version and restart into it" />
  );
}

/** The release track picker for the Settings sheet, with the version running now. */
export function TrackChooser({ track, onChange }: { track: Track; onChange: (t: Track) => void }) {
  const [running, setRunning] = useState<string | null>(null);
  useEffect(() => { T?.app?.getVersion?.().then(setRunning).catch(() => {}); }, []);
  return (
    <Stack gap={2}>
      <Segmented label="Release track" items={['Stable', 'Latest']} index={track === 'latest' ? 1 : 0}
        onChange={(i) => { const t: Track = i ? 'latest' : 'stable'; saveTrack(t); onChange(t); }} />
      <Text role="caption" tone="secondary">
        {track === 'latest'
          ? 'Latest: a new build each time a change lands. Newest features first, less tested.'
          : 'Stable: numbered releases only. Recommended.'}
        {running ? ` You are running ${running}.` : ''}
      </Text>
    </Stack>
  );
}
