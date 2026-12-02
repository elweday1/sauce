# battery

Battery telemetry, UPower charge history graph, peripheral battery levels, active sleep inhibitors, and on-demand `/proc` energy culprits.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel`

## Usage

Place `"battery"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable battery
sauce module disable battery
```

## Surfaces

- `pill` → `BatteryPill.svelte`
- `tile` → `BatteryTile.svelte`
- `panel` → `BatteryPanel.svelte`

## Dependencies

- **Requires capabilities:** `battery`
- **Optional capabilities:** `hardware`, `session`, `brightness`

## Files

- `BatteryHistoryChart.svelte`
- `BatteryPanel.svelte`
- `BatteryPill.svelte`
- `BatteryTile.svelte`
- `battery-history.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
