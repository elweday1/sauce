# disk

Removable drive manager with `UDisks2` mount/eject, LUKS encrypted volume unlock, and mount-point usage gauges.

**Kind:** Applet · **Surfaces:** `tile`, `panel` · **Settings page:** `hardware/storage`

## Usage

Place `"disk"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable disk
sauce module disable disk
```

## Surfaces

- `tile` → `DiskTile.svelte`
- `panel` → `DiskPanel.svelte`

## IPC

- Target `disk`: `eject`, `lock`, `mount`, `status`, `unmount`

```bash
sauce call disk status
```

## Settings

Mounts its interactive panel under Settings → `hardware/storage`.

## Files

- `DiskPanel.svelte`
- `DiskTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
- `types.ts`
- `udisks.svelte.ts`
