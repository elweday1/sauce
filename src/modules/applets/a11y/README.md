# a11y

Accessibility controls for high contrast, reduced motion, reduced transparency, text scale, Orca screen reader, on-screen keyboard, and XDG portal sync.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel` · **Settings page:** `accessibility/vision`

## Usage

Place `"a11y"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable a11y
sauce module disable a11y
```

## Surfaces

- `pill` → `A11yPill.svelte`
- `tile` → `A11yTile.svelte`
- `panel` → `A11yPanel.svelte`

## Dependencies

- **Optional capabilities:** `portal`, `input-mode`, `audio`

## IPC

- Target `a11y`: `status`, `toggleHighContrast`

```bash
sauce call a11y status
```

## Settings

Mounts its interactive panel under Settings → `accessibility/vision` (live, store-backed) plus the owned `showPillWhenDefault` toggle (applies instantly). Theme-page changes to high contrast / reduce motion / transparency re-sync to the XDG Portal.

## Files

- `A11yPanel.svelte`
- `A11yPill.svelte`
- `A11yTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
