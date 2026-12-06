# night-light

Wayland Night Light quick-toggle tile and `night-light` capability provider driving `dist/native/gamma` (`zwlr_gamma_control_manager_v1`) with pure-JS NOAA solar elevation math, circadian transitions, and HDR conflict recovery.

**Kind:** Module + Capability Provider · **Provides:** `night-light` (priority 60)

## Usage

Provides the `night-light` Control Center quick-toggle tile and auto-resolves whenever an enabled module requests the `night-light` capability.

To configure in `~/.config/shell/settings.json`:

```json
{ "modules": { "night-light": { "enabled": true } } }
```

## IPC

Target `night-light`: `toggle`, `on`, `off`, `setKelvin <kelvin>`, `status`

## Dependencies

- **Optional capabilities:** `session`, `location`
- **Native helper:** `dist/native/gamma` (`native/shell_gamma.c`)

## Files

- `NightLightTile.svelte`
- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `native/shell_gamma.c`
- `native/wlr-gamma-control-unstable-v1.xml`
- `types.ts`
