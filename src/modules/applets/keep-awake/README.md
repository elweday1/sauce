# keep-awake

Idle/sleep inhibitor toggle preventing display dimming, auto-lock, and automatic suspend.

**Kind:** Applet · **Surfaces:** `tile`

## Usage

Place `"keep-awake"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable keep-awake
sauce module disable keep-awake
```

## Surfaces

- `tile` → `KeepAwakeTile.svelte`

## Dependencies

- **Requires capabilities:** `session`

## IPC

- Target `keep-awake`: `off`, `on`, `status`, `toggle`

```bash
sauce call keep-awake status
```

## Files

- `KeepAwakeTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
