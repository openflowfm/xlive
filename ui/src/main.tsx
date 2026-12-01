import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SkinProvider } from '@satoramoto/zen';
import '@satoramoto/zen/zen.css';
import './app.css';
import { App } from './App';
import { isApp } from './backend';

// The whole page wears a zen skin: visual[flow]'s frosted-glass pack until someone picks another in Settings
// (kept in localStorage, so the browser and the desktop app each remember their own).
// ?theme=<pack>&mode=light|dark previews a pack without touching the saved choice.
const q = new URLSearchParams(location.search);
const preview = q.get('theme');
// Dark only for now: the offered packs are checked in dark; light comes once each is checked there.
const mode = q.get('mode') === 'light' ? 'light' : 'dark';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SkinProvider storageKey={preview ? undefined : 'xlive.skin'} defaultSkin={preview ?? 'visuals'} defaultMode={mode} bleed>
      <App />
    </SkinProvider>
  </StrictMode>,
);

if (!isApp && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
