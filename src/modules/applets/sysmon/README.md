# sysmon

CPU, memory, disk, and network sparklines from `/proc` and `/sys` with a grouped process monitor (enhanced by `dgop` when installed).

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"sysmon"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable sysmon
sauce module disable sysmon
```

## Surfaces

- `pill` → `SysmonPill.svelte`
- `panel` → `SysmonPanel.svelte`

## Dependencies

- **Optional capabilities:** `session`
- **Optional binary:** `dgop`: cursor-tracked CPU, temperature, disk/net rates, and PSS/RSS process metrics — fallback: System Monitor falls back to lightweight /proc + ps telemetry

## IPC

- Target `sysmon`: `status`

```bash
sauce call sysmon status
```

## Files

- `SysmonPanel.svelte`
- `SysmonPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
- `sysmon-store.svelte.ts`
