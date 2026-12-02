// In-place updates for the desktop app: asks the Rust side (update_check / update_install in
// src-tauri/src/lib.rs) whether GitHub's latest release is newer, and offers it in the header.
// Shows nothing when up to date, offline, or in a build without the updater configured.
import { useEffect, useState } from 'react';
import { Button } from '@satoramoto/zen';

const T = (window as any).__TAURI__;
const invoke = <R,>(cmd: string): Promise<R> => T.core.invoke(cmd);

export function UpdateButton() {
  const [version, setVersion] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'installing' | 'failed'>('idle');
  useEffect(() => {
    if (!T?.core?.invoke) return;
    invoke<{ version: string } | null>('update_check').then((u) => setVersion(u?.version ?? null)).catch(() => {});
  }, []);
  if (!version) return null;
  const install = () => {
    setState('installing');
    // On success the app restarts into the new version, so only a failure comes back.
    invoke('update_install').catch(() => setState('failed'));
  };
  return (
    <Button label={state === 'failed' ? 'Update failed, retry' : `Update to ${version}`} variant="secondary"
      waiting={state === 'installing'} disabled={state === 'installing'} onPress={install}
      tip="Download the new version and restart into it" />
  );
}
