# launcher-btn

Bar trigger button for the launcher with quick-action tools, theme switcher, and session menu.

**Kind:** Applet · **Surfaces:** `pill`

## Usage

Place `"launcher-btn"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable launcher-btn
sauce module disable launcher-btn
```

## Surfaces

- `pill` → `LauncherBtnPill.svelte`

## Dependencies

- **Optional capabilities:** `compositor`

## Files

- `LauncherBtnPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
