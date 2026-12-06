# displays

Internal and external DDC/CI display brightness sliders, ALS auto-brightness, Night Light controls, and compositor output mode settings.

**Kind:** Applet · **Surfaces:** `tile`, `panel` · **Settings page:** `hardware/displays`

## Usage

Place `"displays"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable displays
sauce module disable displays
```

## Surfaces

- `tile` → `DisplaysTile.svelte`
- `panel` → `DisplaysPanel.svelte`

## Dependencies

- **Optional capabilities:** `brightness`, `compositor`, `night-light`, `input-mode`
- **Optional binary:** `ddcutil`: external monitor DDC/CI brightness control over I2C — fallback: External monitor DDC/CI brightness and Re-probe External button are hidden

## IPC

- Target `displays`: `brightness`, `decrement`, `increment`, `kelvin`, `night-light`, `status`
- Target `brightness`: `brightness`, `decrement`, `increment`, `set`, `status`
- Target `night`: `kelvin`, `off`, `on`, `status`, `toggle`

```bash
sauce call displays status
```

## Settings

Mounts its interactive panel under Settings → `hardware/displays`.

## Files

- `DisplaysPanel.svelte`
- `DisplaysTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
