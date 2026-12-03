import type { Meta, StoryObj } from '@storybook/react-vite';
import { App } from '../App';
import { Director } from './director';
import * as act from './acts';
import { beforeEach, withApp } from './frame';

/**
 * The same user stories in the desktop app: the page inside the Tauri window (its shell faked
 * by tauri.ts, the window's frost painted as a still), so the card is found as the app opens,
 * Export saves to the Desktop or the card, and the insert picker lists the Mac's Audio Units.
 * The demo video is recorded from this Tour.
 */
const meta = {
  title: 'xlive[flow]/Desktop app',
  component: App,
  decorators: [withApp],
  beforeEach,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof App>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The card is found as the app opens; then a look at another night. */
export const FindTheCard: Story = {
  play: async () => { const d = new Director(); d.roll(); await act.openCard(d); await act.browseSessions(d); d.end(); },
};

/** Only the channels with signal; the likely stereo pairs linked; the lead vocal named. */
export const SortTheChannels: Story = {
  play: async () => { const d = new Director(); d.speed = 0; await act.openCard(d); d.roll(); await act.sortChannels(d); d.end(); },
};

/** The console: play, shape a channel, group the drums, an Audio Unit on an insert, the master. */
export const MixOnTheConsole: Story = {
  play: async () => { const d = new Director(); d.speed = 0; await act.openCard(d); await act.sortChannels(d); d.roll(); await act.mix(d); d.end(); },
};

/** Export to the Desktop: one WAV per channel, the card left as it was. Sped up; it says so. */
export const ExportTheStems: Story = {
  play: async () => { const d = new Director(); d.speed = 0; await act.openCard(d); await act.sortChannels(d); d.roll(); await act.exportStems(d); d.end(); },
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
