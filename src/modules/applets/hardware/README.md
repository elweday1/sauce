# hardware

Hardware telemetry pill displaying active power profile, battery charge limit, and platform sensors.

**Kind:** Applet · **Surfaces:** `pill` · **Settings page:** `hardware/power`

## Usage

Place `"hardware"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable hardware
sauce module disable hardware
```

## Surfaces

- `pill` → `HardwarePill.svelte`
- `settings` (`hardware/power`) → `HardwarePowerPane.svelte`

## Dependencies

- **Requires capabilities:** `hardware`
- **Optional capabilities:** `battery` (live battery telemetry card in `HardwarePowerPane.svelte`)

## Settings

Power pane + owned `sensorId` (featured bar sensor, applies instantly) under Settings → `hardware/power`.

## Files

- `HardwarePill.svelte`
- `HardwarePowerPane.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
