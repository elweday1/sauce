# focus-mode

Named Focus Modes (`dnd`, `work`, `gaming`, `presentation`, `sleep`) with timed presets.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel`

## Usage

Place `"focus-mode"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable focus-mode
sauce module disable focus-mode
```

## Surfaces

- `pill` → `FocusModePill.svelte`
- `tile` → `FocusModeTile.svelte`
- `panel` → `FocusModePanel.svelte`

## Dependencies

- **Requires capabilities:** `notifications`

## IPC

- Target `focus-mode`: `off`, `set`, `status`, `toggle`

```bash
sauce call focus-mode status
```

## Files

- `FocusModePanel.svelte`
- `FocusModePill.svelte`
- `FocusModeTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
