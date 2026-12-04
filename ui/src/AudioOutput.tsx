// Settings → Audio output, in the desktop app: which Core Audio device the console plays through,
// and which pair of its outputs the master goes to (3/4 of an interface, say). The choice belongs
// to this machine, so it's kept in localStorage, and handed to the engine (audio_set_output in
// src-tauri/src/lib.rs) when the app starts and whenever it changes. Playing switches the device
// to the session's sample rate.
import { useEffect, useState } from 'react';
import { Button, Select, Stack, Text } from '@satoramoto/zen';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const T = (window as any).__TAURI__;
const invoke = <R,>(cmd: string, args?: Record<string, unknown>): Promise<R> => T.core.invoke(cmd, args);

/** `device` null follows the system default; `first` is the master's left output, from 0. */
export interface OutputChoice { device: string | null; first: number }
export interface OutputDevice { name: string; channels: number; rate: number | null; rates: number[]; isDefault: boolean }

const KEY = 'xlive.output';
const DEFAULT: OutputChoice = { device: null, first: 0 };

export function savedOutput(): OutputChoice {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (v && (typeof v.device === 'string' || v.device === null) && Number.isInteger(v.first) && v.first >= 0) return { device: v.device, first: v.first };
  } catch { /* not kept */ }
  return DEFAULT;
}

function keepOutput(c: OutputChoice) {
  try { localStorage.setItem(KEY, JSON.stringify(c)); } catch { /* not kept */ }
  return invoke('audio_set_output', { choice: c });
}

let devices: Promise<OutputDevice[]> | null = null;
/** The output devices on this machine (looked up once; `refresh` looks again). */
export function outputDevices(refresh = false): Promise<OutputDevice[]> {
  if (!T?.core?.invoke) return Promise.resolve([]);
  if (refresh || !devices) devices = invoke<OutputDevice[]>('audio_outputs');
  return devices;
}

// The engine starts out on the system default: tell it what this machine chose.
if (T?.core?.invoke) void invoke('audio_set_output', { choice: savedOutput() }).catch(() => {});

/** "1/2", "3/4"… for a device with `channels` outputs (a mono device has just "1"). */
export function pairs(channels: number): string[] {
  if (channels < 2) return ['1'];
  return Array.from({ length: Math.floor(channels / 2) }, (_, i) => `${2 * i + 1}/${2 * i + 2}`);
}

const khz = (r: number) => `${(r / 1000).toFixed(r % 1000 ? 1 : 0)} kHz`;

export function OutputChooser() {
  const [choice, setChoice] = useState<OutputChoice>(savedOutput);
  const [devices, setDevices] = useState<OutputDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scan = (refresh = true) => { outputDevices(refresh).then(setDevices).catch((e) => { setDevices([]); setError(String(e)); }); };
  useEffect(() => scan(false), []);

  const set = (c: OutputChoice) => { setChoice(c); setError(null); keepOutput(c).catch((e) => setError(String(e))); };
  const list = devices ?? [];
  const sysDefault = list.find((d) => d.isDefault);
  const missing = choice.device !== null && devices !== null && !list.some((d) => d.name === choice.device);
  // The chosen device first, kept in the list even while it's unplugged, so the choice isn't lost.
  const names = [...list.map((d) => d.name), ...(missing && choice.device ? [choice.device] : [])];
  const items = [sysDefault ? `System default (${sysDefault.name})` : 'System default', ...names.map((n) => (missing && n === choice.device ? `${n} (not connected)` : n))];
  const index = choice.device === null ? 0 : names.indexOf(choice.device) + 1;
  const dev = choice.device === null ? sysDefault : list.find((d) => d.name === choice.device);
  const outs = pairs(dev?.channels ?? 2);
  const pairIndex = Math.min(Math.floor(choice.first / 2), outs.length - 1);

  return (
    <Stack gap={2}>
      <Stack direction="row" gap={2} align="center">
        <Select name="Device" label="Output device" items={items} index={Math.max(0, index)} disabled={devices === null}
          onChange={(i) => set({ device: i === 0 ? null : names[i - 1], first: 0 })} />
        <Button label="Refresh" variant="quiet" onPress={() => scan()} tip="Look for devices again (after plugging one in)" />
      </Stack>
      <Select name="Master to" label="Master outputs" items={outs} index={pairIndex} disabled={!dev || outs.length < 2}
        onChange={(i) => set({ ...choice, first: 2 * i })} />
      <Text role="caption" tone="secondary">
        {devices === null ? 'Looking for devices…'
          : missing ? 'Not connected, so the console plays through the system default until it is.'
          : dev ? `${dev.channels} output${dev.channels === 1 ? '' : 's'}${dev.rate ? `, running at ${khz(dev.rate)}` : ''}. Playing switches it to the session's rate.`
          : 'No output devices found.'}
      </Text>
      {error && <Text role="caption" tone="danger">{error}</Text>}
    </Stack>
  );
}
