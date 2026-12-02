# night-light

Quick toggle for the warm color-temperature filter with a shortcut to Displays settings.

**Kind:** Applet · **Surfaces:** `tile`

## Usage

Place `"night-light"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable night-light
sauce module disable night-light
```

## Surfaces

- `tile` → `NightLightTile.svelte`

## Dependencies

- **Requires capabilities:** `night-light`

## IPC

- Target `night-light`: `kelvin`, `off`, `on`, `status`, `toggle`

```bash
sauce call night-light status
```

## Files

- `NightLightTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
