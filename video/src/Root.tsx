import { Composition } from 'remotion';
import { Demo } from './Demo';
import { CUTS, FPS } from './edit';

// Demo: the desktop app (the Desktop app stories' Tour). DemoWeb: the web page (the User stories' Tour).
export const Root = () => (
  <>
    <Composition id="Demo" component={Demo} defaultProps={{ cut: 'app' as const }} durationInFrames={CUTS.app.LENGTH} fps={FPS} width={1920} height={1080} />
    <Composition id="DemoWeb" component={Demo} defaultProps={{ cut: 'page' as const }} durationInFrames={CUTS.page.LENGTH} fps={FPS} width={1920} height={1080} />
  </>
);
