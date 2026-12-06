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
- **Optional capabilities:** `notifications`

## IPC

- Target `keep-awake`: `off`, `on`, `status`, `toggle`, `gameModeOn`, `gameModeOff`, `gameModeToggle`

```bash
sauce call keep-awake status
```

## Files

- `KeepAwakeTile.svelte`
- `deps.types.ts`
- `game-mode.svelte.ts`
- `index.ts`
- `manifest.json`
