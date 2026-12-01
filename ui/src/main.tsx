import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { SkinProvider } from '@satoramoto/zen';
import '@satoramoto/zen/zen.css';
import './app.css';
import { App } from './App';
import { isApp } from './backend';

// The whole page wears a zen skin: mix[flow]'s pack until someone picks another in Settings
// (kept in localStorage, so the browser and the desktop app each remember their own).
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SkinProvider storageKey="xlive.skin" defaultSkin="mixflow" defaultMode="dark" bleed>
      <App />
    </SkinProvider>
  </StrictMode>,
);

if (!isApp && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
