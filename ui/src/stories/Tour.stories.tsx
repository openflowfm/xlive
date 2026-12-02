import type { Decorator, Meta, StoryObj } from '@storybook/react-vite';
import { SkinProvider } from '@satoramoto/zen';
import { App } from '../App';
import { ThemeEffects } from '../Themes';
import { reset, type World } from './backend';
import { Director } from './director';
import * as act from './acts';

/**
 * xlive[flow]'s user stories, played on the real app. Each story starts from a clean page
 * and a made-up WING card (`backend.ts`: three nights of a band's run, made up sample by
 * sample, so nothing real is ever read); its `play` function then does what a person would,
 * with a cursor you can follow (`director.ts`). Watch one in Storybook, or record the Tour
 * for the demo video (`video/`).
 *
 * The stories never make a sound on their own: playback is pressed in the Console story, and
 * the page plays it like the app does, so mute the tab if you'd rather not hear it. The video
 * is recorded muted and gets its soundtrack rendered offline.
 */
interface Params { world?: Partial<World>; theme?: string; mode?: 'dark' | 'light' }

const withApp: Decorator = (Story, { parameters }) => {
  const p = parameters as Params;
  return (
    <SkinProvider key={`${p.theme}-${p.mode}`} defaultSkin={p.theme ?? 'visuals'} defaultMode={p.mode ?? 'dark'} bleed>
      <ThemeEffects />
      <Story />
    </SkinProvider>
  );
};

const meta = {
  title: 'xlive[flow]/User stories',
  component: App,
  decorators: [withApp],
  beforeEach: ({ parameters }) => { reset((parameters as Params).world); },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof App>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The first screen: no card yet. */
export const Welcome: Story = {};

/** Open the card: the WING's sessions appear, newest first, and the channels draw in. Then a look at another night. */
export const OpenTheCard: Story = {
  play: async () => {
    const d = new Director();
    d.roll();
    await act.openCard(d);
    await act.browseSessions(d);
    d.end();
  },
};

/** Find the channels that matter: only those with signal, the likely stereo pairs linked, a channel named. */
export const SortTheChannels: Story = {
  play: async () => {
    const d = new Director();
    d.speed = 0;
    await act.openCard(d);
    d.roll();
    await act.sortChannels(d);
    d.end();
  },
};

/** Mix it on the console: play, shape a channel, group the drums, the reverb return, the master. */
export const MixOnTheConsole: Story = {
  play: async () => {
    const d = new Director();
    d.speed = 0;
    await act.openCard(d);
    await act.sortChannels(d);
    d.roll();
    await act.mix(d);
    d.end();
  },
};

/** Export the stems: one WAV per channel, the card left exactly as it was. Sped up; it says so. */
export const ExportTheStems: Story = {
  play: async () => {
    const d = new Director();
    d.speed = 0;
    await act.openCard(d);
    await act.sortChannels(d);
    d.roll();
    await act.exportStems(d);
    d.end();
  },
};

/** Every story in one take: what the demo video records. */
export const Tour: Story = {
  play: async () => {
    const d = new Director();
    d.roll();
    await act.openCard(d);
    await act.browseSessions(d);
    await act.sortChannels(d);
    await act.mix(d);
    await act.exportStems(d);
    d.end();
  },
};
