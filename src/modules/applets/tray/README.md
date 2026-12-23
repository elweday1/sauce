# tray

StatusNotifierItem (`SNI`) system tray with three-tier visible/hidden/disabled icon overflow management.

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"tray"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable tray
sauce module disable tray
```

## Surfaces

- `pill` → `TrayPill.svelte`
- `panel` → `TrayPanel.svelte`

## IPC

- Target `tray`: `list`, `setVisibility`

```bash
sauce call tray list
```

## Files

- `TrayPanel.svelte`
- `TrayPill.svelte`
- `index.ts`
- `manifest.json`
- `sni.svelte.ts`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
- `types.ts`
