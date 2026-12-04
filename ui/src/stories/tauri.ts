// The desktop app's shell, faked for the "Desktop app" stories: the page runs as it does inside
// the Tauri window (isApp), with Tauri's global answering the few calls the UI makes beyond the
// backend (the updater, the window's theme, the plug-in list). It must be in place before the
// app's modules load, so .storybook/preview.tsx installs it when the story id asks for it.

/** The Desktop app stories' ids carry this; their iframe gets the fake shell. */
export const APP_STORY = 'desktop-app';
export const wantsApp = () => new URLSearchParams(location.search).get('id')?.includes(APP_STORY) ?? false;

/** Apple's own Audio Units, which every Mac has: what the plug-in list shows on a fresh Mac. */
const PLUGINS = [
  ['AUDelay', 'aufx:dely:appl'], ['AUDistortion', 'aufx:dist:appl'], ['AUDynamicsProcessor', 'aufx:dcmp:appl'],
  ['AUGraphicEQ', 'aufx:greq:appl'], ['AUMatrixReverb', 'aufx:mrev:appl'], ['AUNBandEQ', 'aufx:nbeq:appl'],
  ['AUPeakLimiter', 'aufx:lmtr:appl'], ['AUPitch', 'aufx:tmpt:appl'], ['AUReverb2', 'aufx:rvb2:appl'],
].map(([name, id]) => ({ kind: 'au' as const, id, name, vendor: 'Apple' }));

/** A Mac with an 18-out interface plugged in, as Settings → Audio output lists it. */
const OUTPUTS = [
  { name: 'MacBook Pro Speakers', channels: 2, rate: 48000, rates: [44100, 48000, 88200, 96000], isDefault: true },
  { name: 'Studio Interface', channels: 18, rate: 44100, rates: [44100, 48000, 88200, 96000], isDefault: false },
  { name: 'Aggregate Device', channels: 20, rate: 48000, rates: [44100, 48000], isDefault: false },
];

export function installFakeTauri() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as any;
  if (w.__TAURI__) return;
  const answers: Record<string, () => unknown> = {
    update_check: () => null,
    plugin_list: () => PLUGINS,
    audio_outputs: () => OUTPUTS,
    audio_set_output: () => null,
  };
  w.__TAURI__ = {
    core: {
      invoke: async (cmd: string) => {
        if (cmd in answers) return answers[cmd]();
        throw new Error(`${cmd}: not in the stories' shell`);
      },
    },
    event: { listen: async () => () => {} },
    window: { getCurrentWindow: () => ({ setTheme: async () => {} }) },
    opener: { revealItemInDir: async () => {} },
  };
  // The window's frost (macOS's HUD material over a dark desktop), as a still: the page is
  // see-through in the app, so the story paints what the glass would show.
  const s = document.createElement('style');
  s.textContent = `html, body { background:
    radial-gradient(ellipse 80% 60% at 30% -10%, rgb(120 96 170 / .28), transparent 70%),
    radial-gradient(ellipse 70% 60% at 85% 0%, rgb(170 90 140 / .18), transparent 70%),
    #1f1e22 !important; }`;
  document.head.append(s);
}
