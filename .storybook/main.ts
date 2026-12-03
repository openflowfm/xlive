import type { StorybookConfig } from '@storybook/react-vite';
import { fileURLToPath } from 'node:url';

// The app's user stories, played on a made-up card (ui/src/stories/). Everything the App
// imports as './backend' is answered by the stories' backend instead (the same browser
// engine underneath, a fake card on top), so the stories never touch a real card or disk.
// Nothing here ships: the app's build starts from ui/index.html and never imports a story.
const storyBackend = fileURLToPath(new URL('../ui/src/stories/backend.ts', import.meta.url));
// The app's console module, as the stories' desktop app shows it (ui/src/stories/console.ts).
const storyConsole = fileURLToPath(new URL('../ui/src/stories/console.ts', import.meta.url));

const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../ui/src/**/*.stories.tsx'],
  staticDirs: ['../ui/public'],
  core: { disableTelemetry: true },
  viteFinal: (config) => ({
    ...config,
    plugins: [
      ...(config.plugins ?? []),
      {
        name: 'xlive-story-backend',
        enforce: 'pre',
        async resolveId(id, importer) {
          if (id === './backend' && importer && !importer.includes('/stories/')) return storyBackend;
          if (id === './audio/console' && importer?.endsWith('/ui/src/App.tsx')) return storyConsole;
          return null;
        },
      },
    ],
    worker: { format: 'es' },
    cacheDir: 'node_modules/.vite/storybook',
  }),
};

export default config;
