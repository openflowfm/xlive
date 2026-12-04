import { useMemo } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { Outputs } from '../Outputs';
import { withApp } from './frame';
import { MASTER, RETURN, STRIP, type GroupState, type MixEngine, type ReturnState, type StripState, type Tap } from '../audio/mix';

/**
 * The Outputs sheet with an 18-out interface chosen in Settings (the master on 3/4): a drum kit,
 * a stereo guitar pair, a vocal, a drum group and the two FX returns, ready to go out to a desk.
 */
function fakeEngine(): MixEngine {
  const names = ['Kick', 'Snare', 'Hat', 'Tom 1', 'Tom 2', 'OH L', 'OH R', 'Bass', 'Gtr L', 'Gtr R', 'Keys', 'Lead vox', 'Vox 2'];
  const strips: StripState[] = names.map((name) => ({ ...STRIP, name, sends: [0, 0], inserts: [] }));
  const returns: ReturnState[] = [{ ...RETURN, name: 'Reverb', inserts: [] }, { ...RETURN, name: 'Delay', inserts: [] }];
  const groups: GroupState[] = [{ id: 'g', name: 'Drums', hue: 1, members: [0, 1, 2, 3, 4, 5], folded: false, bus: { ...STRIP, sends: [0, 0], inserts: [] } }];
  const e = {
    native: true, strips, returns, groups, masterState: { ...MASTER }, links: [[5, 6], [8, 9]], off: [12], tap: 'pre' as Tap, failed: {},
    set: (c: number, p: Partial<StripState>) => Object.assign(strips[c], p),
    setReturn: (r: number, p: Partial<ReturnState>) => Object.assign(returns[r], p),
    setGroup: (g: number, p: { bus?: Partial<StripState> }) => Object.assign(groups[g].bus, p.bus ?? {}),
    setTap: (t: Tap) => { e.tap = t; },
  };
  return e as unknown as MixEngine;
}

function Sheet() {
  const engine = useMemo(() => {
    try { localStorage.setItem('xlive.output', JSON.stringify({ device: 'Studio Interface', first: 2 })); } catch { /* story only */ }
    return fakeEngine();
  }, []);
  return <Outputs engine={engine} onClose={() => {}} />;
}

const meta = { title: 'xlive[flow]/Desktop app/Outputs', component: Sheet, decorators: [withApp], parameters: { layout: 'fullscreen' } } satisfies Meta<typeof Sheet>;
export default meta;
type Story = StoryObj<typeof meta>;

export const DirectOuts: Story = {};
