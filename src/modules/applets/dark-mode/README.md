# dark-mode

Dark/light theme toggle synchronized with XDG Desktop Portal `color-scheme`.

**Kind:** Applet · **Surfaces:** `tile`

## Usage

Place `"dark-mode"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable dark-mode
sauce module disable dark-mode
```

## Surfaces

- `tile` → `DarkModeTile.svelte`

## Dependencies

- **Optional capabilities:** `portal`

## IPC

- Target `dark-mode`: `status`, `toggle`

```bash
sauce call dark-mode status
```

## Files

- `DarkModeTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
