import { Composition } from 'remotion';
import { Demo } from './Demo';
import { FPS, LENGTH } from './edit';

export const Root = () => (
  <Composition id="Demo" component={Demo} durationInFrames={LENGTH} fps={FPS} width={1920} height={1080} />
);
