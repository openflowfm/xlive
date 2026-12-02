# What xlive[flow] needs from Zen

xlive[flow] now draws every size from one small hierarchy (the top of `ui/src/app.css`). Two
parts of it have no Zen variable yet, so xlive defines them itself as `--xl-*` stand-ins. When
Zen has them, delete the stand-ins and point the `--xl-*` tokens at Zen's variables.

## 1. A compact control height: `--control-h-compact`

**Why.** Every Zen control (Button in every `size`, Segmented, Select, NumberField, Checkbox
rows) takes its height from `--control-h`. Desktop apps put toolbars, title bars, transports and
list rows at a second, smaller height, usually about 22px against a 28 to 32px dialog control.
Today an app either overrides `--control-h` on a scope (which is what xlive's `.xl-compact`
does) or re-sizes Zen's classes by hand. That hand re-sizing is how xlive ended up with
18px, 22px and 30px buttons side by side.

**Add.**
- In the contract's control block, next to `--control-h` (`src/library/foundation/themes`,
  where each pack writes it):
  `--control-h-compact: calc(var(--control-h) * 11 / 15);`
  This is 22px at 30px. Packs can override it: visual[flow] (glass) 22px, mix[flow] 22px,
  Linear 20px (its `--control-h` is 28px).
- A density context. Either a `density="compact"` prop on `Group` / `ControlContext`, or a
  `.lib-compact` class, should do these four things:
  - set `--control-h: var(--control-h-compact)`;
  - set control text to the `caption` step;
  - set the inline padding of non-icon Buttons and Segmented segments to `--space-2`;
  - hide `.lib-segmented__caption`.
  This is xlive's `.xl-compact`.
- Popovers opened from a compact scope should go back to the regular `--control-h`. xlive has to
  reset this by hand on its panels (`.xl-panel`).
- Segmented has no inline padding of its own (its segments are 0px). Give it a default
  `padding-inline: var(--space-3)`, and `--space-2` when compact. xlive sets both by hand.

## 2. A micro type step: `--size-micro`

**Why.** Instrument UIs print legends smaller than a caption: knob and fader legends, readout
chips, insert slot plates, waveform tags. Zen's smallest role is `caption` (12px in the default
packs). Without a step below it, xlive had 8px, 8.5px, 9px, 10px and 10.5px literals spread
across its stylesheet.

**Add.**
- In the type scale (`src/library/foundation` type roles, next to `--size-caption`):
  - `--size-micro: calc(var(--size-caption) * 3 / 4);` (9px at a 12px caption);
  - `--tracking-micro: .06em;`
  - meant to be used in capitals (`text-transform: uppercase`).
- A `micro` member of `TEXT_ROLES` (`Text role="micro"`). It should use the same face as
  caption, weight body, `line-height: 1`, and the micro tracking.
- The music layer's own legends (`.yh-knob__label`, `.yh-fader__value`) should use it by default.
  xlive overrides both to the micro step today.

## How xlive maps onto Zen today

| xlive token | Value | Zen source |
|---|---|---|
| `--xl-type-title` | `--size-body`, weight strong | type role `body` |
| `--xl-type-label` | `--size-label` | type role `label` |
| `--xl-type-body` | `--size-body` | type role `body` |
| `--xl-type-caption` | `--size-caption` | type role `caption` |
| `--xl-type-micro` | `calc(var(--size-caption) * 3 / 4)` | **missing**: `--size-micro` |
| `--xl-track-micro` | `.06em` | **missing**: `--tracking-micro` |
| `--xl-control-h` | `--control-h` | contract |
| `--xl-control-h-compact` | `calc(var(--control-h) * 11 / 15)` | **missing**: `--control-h-compact` |
| `--xl-control-pad-compact` | `--space-2` | spacing scale |
| `--xl-bar-h` | compact control + `--space-3` | derived |
