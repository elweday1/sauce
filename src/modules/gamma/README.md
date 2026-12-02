# gamma

Headless `night-light` capability provider driving `dist/native/gamma` (`zwlr_gamma_control_manager_v1`) with pure-JS NOAA solar elevation math, circadian transitions, and HDR conflict recovery.

**Kind:** Capability Provider · **Provides:** `night-light` (priority 60)

## Usage

Auto-resolved whenever an enabled module requests the `night-light` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "gamma": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `session`, `location`
- **Native helper:** `dist/native/gamma` (`native/shell_gamma.c`)

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `native/shell_gamma.c`
- `native/wlr-gamma-control-unstable-v1.xml`
- `types.ts`
