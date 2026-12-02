import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SkinProvider } from '@satoramoto/zen';
import '@satoramoto/zen/zen.css';
import './app.css';
import { App } from './App';
import { isApp } from './backend';
import { ThemeEffects, savedMode } from './Themes';

// The whole page wears a zen skin: visual[flow]'s frosted-glass pack until someone picks another in Settings
// (kept in localStorage, so the browser and the desktop app each remember their own).
// ?theme=<pack>&mode=light|dark previews a pack without touching the saved choice.
const q = new URLSearchParams(location.search);
const preview = q.get('theme');
// Each curated theme is a pack in one mode (Themes.tsx); the mode is kept beside zen's saved skin.
const asked = q.get('mode');
const mode = asked === 'light' || asked === 'dark' ? asked : (preview ? 'dark' : savedMode() ?? 'dark');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SkinProvider storageKey={preview ? undefined : 'xlive.skin'} defaultSkin={preview ?? 'visuals'} defaultMode={mode} bleed>
      <ThemeEffects />
      <App />
    </SkinProvider>
  </StrictMode>,
);

if (!isApp && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
