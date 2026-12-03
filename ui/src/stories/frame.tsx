import type { Decorator } from '@storybook/react-vite';
import { SkinProvider } from '@satoramoto/zen';
import { ThemeEffects } from '../Themes';
import { reset, type World } from './backend';
import { APP_STORY } from './tauri';

/** What a story can set: the card's world, and the theme (a zen pack and mode). */
export interface Params { world?: Partial<World>; theme?: string; mode?: 'dark' | 'light' }

/**
 * The page as main.tsx draws it, in a theme. The desktop app's shell is set up as the frame
 * loads (preview.tsx), so moving between the page's stories and the app's loads it again.
 */
export const withApp: Decorator = (Story, { parameters, id }) => {
  const p = parameters as Params;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (id.includes(APP_STORY) !== !!(window as any).__TAURI__) { location.replace(`iframe.html?id=${id}&viewMode=story`); return <></>; }
  return (
    <SkinProvider key={`${p.theme}-${p.mode}`} defaultSkin={p.theme ?? 'visuals'} defaultMode={p.mode ?? 'dark'} bleed>
      <ThemeEffects />
      <Story />
    </SkinProvider>
  );
};

/** A clean card reader before each story. */
export const beforeEach = ({ parameters }: { parameters: Record<string, unknown> }) => { reset((parameters as Params).world); };
