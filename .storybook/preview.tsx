import type { Preview } from '@storybook/react-vite';
import '@satoramoto/zen/zen.css';
import '../ui/src/app.css';

// Each story draws the whole page as main.tsx does (see ui/src/stories/Tour.stories.tsx).
const preview: Preview = {
  parameters: { layout: 'fullscreen', backgrounds: { disable: true } },
};

export default preview;
