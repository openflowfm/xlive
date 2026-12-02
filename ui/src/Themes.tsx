import { useEffect } from 'react';
import { Button, Checkbox, SkinScope, Stack, Surface, Text, packs, skinFromPack, useSkin, useSystemMode } from '@satoramoto/zen';

type Mode = 'light' | 'dark';

/**
 * The curated themes (Figma zen collection, one mode each): a zen pack worn in one mode. Frost is
 * visual[flow]'s glass, the default; Graphite and Porcelain its opaque pair; X32 the console's face.
 */
export const THEMES = [
  { id: 'frost-dark', label: 'Frost', pack: 'visuals', mode: 'dark', blurb: 'Frosted glass over your desktop.' },
  { id: 'frost-light', label: 'Frost Light', pack: 'visuals', mode: 'light', blurb: 'The same glass, in daylight.' },
  { id: 'graphite', label: 'Graphite', pack: 'graphite', mode: 'dark', blurb: 'Solid near-black panels, no glass.' },
  { id: 'porcelain', label: 'Porcelain', pack: 'porcelain', mode: 'light', blurb: 'Warm paper and white cards.' },
  { id: 'x32', label: 'X32', pack: 'x32', mode: 'dark', blurb: 'The console’s steel and blue select lamp.' },
] as const satisfies readonly { id: string; label: string; pack: string; mode: Mode; blurb: string }[];

const MODE_KEY = 'xlive.mode';

/** The mode the saved theme is worn in (the skin itself is kept by zen's SkinProvider). */
export function savedMode(): Mode | null {
  try { const m = localStorage.getItem(MODE_KEY); return m === 'light' || m === 'dark' ? m : null; } catch { return null; }
}

/**
 * Follows the worn theme outside the page: an opaque pack paints the desktop app's window (the
 * glass packs let the native frost through), and the native frost turns light or dark with it.
 */
export function ThemeEffects() {
  const ctx = useSkin(), system = useSystemMode();
  const mode = ctx?.mode === 'system' ? system : ctx?.mode;
  const glass = !!packs.find((p) => p.id === ctx?.skin.base)?.desktop;
  useEffect(() => {
    const root = document.documentElement;
    if (glass) delete root.dataset.opaque; else root.dataset.opaque = '';
    if (mode) root.style.colorScheme = mode;
    const T = (window as any).__TAURI__;
    if (mode && T?.window?.getCurrentWindow) T.window.getCurrentWindow().setTheme(mode).catch(() => { /* older shell: frost stays dark */ });
  }, [glass, mode]);
  return null;
}

/** Each theme as a card: its name, what it is, its colours as chips, and a live piece of this app in it. */
export function ThemeChooser() {
  const ctx = useSkin(), system = useSystemMode();
  if (!ctx) return null;
  const mode = ctx.mode === 'system' ? system : ctx.mode;
  const pick = (t: (typeof THEMES)[number]) => {
    ctx.setSkin(skinFromPack(t.pack));
    ctx.setMode(t.mode);
    try { localStorage.setItem(MODE_KEY, t.mode); } catch { /* not kept */ }
  };
  return (
    <div className="xl-themes" role="radiogroup" aria-label="Theme">
      {THEMES.map((t) => {
        const pack = packs.find((p) => p.id === t.pack);
        if (!pack) return null;
        const on = ctx.skin.base === t.pack && mode === t.mode;
        const s = pack.facets.palette[t.mode];
        const chips = [s.action, s.accent, s.success, s.warning, s.danger, ...s.hues.slice(0, 4)];
        return (
          <button key={t.id} type="button" role="radio" aria-checked={on} className="xl-theme" onClick={() => pick(t)}>
            <span className="xl-theme-frame" inert aria-hidden="true" style={{ background: pack.desktop?.[t.mode] ?? s.surface[0] }}>
              <SkinScope skin={skinFromPack(t.pack)} mode={t.mode}>
                <Surface layer="base" border className="xl-theme-sample">
                  <Stack gap={1}>
                    {['Kick', 'Snare', 'Vox'].map((n, i) => (
                      <Surface key={n} layer={i < 2 ? 'raised' : 'ground'} border={i < 2} className="xl-theme-ch">
                        <Checkbox checked={i < 2} size="small" aria-label={n} />
                        <i className="xl-theme-dot" style={{ background: s.hues[i] }} />
                        <Text role="label" truncate>{n}</Text>
                        <span className="xl-meter-rail"><i style={{ width: `${[72, 58, 30][i]}%` }} /></span>
                      </Surface>
                    ))}
                    <Stack direction="row" gap={1} align="center">
                      <Text role="caption" tone="secondary">2 stems</Text>
                      <span style={{ flex: 1 }} />
                      <Button label="Export" variant="primary" />
                    </Stack>
                  </Stack>
                </Surface>
              </SkinScope>
            </span>
            <span className="xl-theme-meta">
              <span className="xl-theme-name">
                <Text role="label" tone={on ? 'accent' : 'primary'}>{t.label}</Text>
                <Text role="caption" tone="secondary">{on ? 'In use' : t.blurb}</Text>
              </span>
              <span className="xl-theme-chips" aria-hidden="true">
                {chips.map((c, i) => <i key={i} style={{ background: c }} />)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
