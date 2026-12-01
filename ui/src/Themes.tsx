import { Button, Checkbox, SkinScope, Stack, Surface, Text, packs, skinFromPack, useSkin } from '@satoramoto/zen';

/**
 * The themes xlive[flow] offers: the packs that hold up on this app's screen, checked one by
 * one (the rest of zen's packs are tuned for other instruments and read lopsided here).
 * The first is the default, visual[flow]'s frosted glass, as on the other open[flow] apps.
 */
export const THEMES = ['visuals', 'mixflow', 'linear', 'elektron', 'push-3'] as const;

/** Each theme drawn live, on a small piece of this app, to choose one. */
export function ThemeChooser() {
  const ctx = useSkin();
  if (!ctx) return null;
  const current = ctx.skin.base;
  return (
    <div className="xl-themes" role="radiogroup" aria-label="Theme">
      {THEMES.map((id) => {
        const pack = packs.find((p) => p.id === id);
        if (!pack) return null;
        const on = current === id;
        return (
          <button key={id} type="button" role="radio" aria-checked={on} className="xl-theme" onClick={() => ctx.setSkin(skinFromPack(id))}>
            <span className="xl-theme-frame" inert aria-hidden="true" style={pack.desktop?.dark ? { background: pack.desktop.dark } : undefined}>
              <SkinScope skin={skinFromPack(id)} mode="dark">
                <Surface layer="base" border className="xl-theme-sample">
                  <Stack gap={1}>
                    {['Kick', 'Snare', 'Vox'].map((n, i) => (
                      <Surface key={n} layer={i < 2 ? 'raised' : 'ground'} border={i < 2} className="xl-theme-ch">
                        <Checkbox checked={i < 2} size="small" aria-label={n} />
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
            <Text role="label" tone={on ? 'accent' : 'primary'}>{pack.label}</Text>
          </button>
        );
      })}
    </div>
  );
}
