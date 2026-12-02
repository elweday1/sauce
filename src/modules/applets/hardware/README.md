# hardware

Hardware telemetry pill displaying active power profile, battery charge limit, and platform sensors.

**Kind:** Applet · **Surfaces:** `pill`

## Usage

Place `"hardware"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable hardware
sauce module disable hardware
```

## Surfaces

- `pill` → `HardwarePill.svelte`

## Dependencies

- **Requires capabilities:** `hardware`

## Files

- `HardwarePill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
