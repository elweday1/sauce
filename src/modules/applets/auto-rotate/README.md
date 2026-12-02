# auto-rotate

Quick screen auto-rotation toggle for accelerometer-equipped laptops and tablets.

**Kind:** Applet · **Surfaces:** `tile`

## Usage

Place `"auto-rotate"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable auto-rotate
sauce module disable auto-rotate
```

## Surfaces

- `tile` → `AutoRotateTile.svelte`

## Dependencies

- **Requires capabilities:** `input-mode`

## IPC

- Target `auto-rotate`: `off`, `on`, `status`, `toggle`

```bash
sauce call auto-rotate status
```

## Files

- `AutoRotateTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
