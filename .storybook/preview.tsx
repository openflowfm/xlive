import type { Preview } from '@storybook/react-vite';
import '@satoramoto/zen/zen.css';
import '../ui/src/app.css';
import { installFakeTauri, wantsApp } from '../ui/src/stories/tauri';

// The Desktop app stories run in the app's shell; it has to be there before the app loads.
if (wantsApp()) installFakeTauri();

// Each story draws the whole page as main.tsx does (see ui/src/stories/Tour.stories.tsx).
const preview: Preview = {
  parameters: { layout: 'fullscreen', backgrounds: { disable: true } },
};

export default preview;
