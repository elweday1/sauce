# keyboard

Current XKB keyboard layout indicator with click, scroll, and keyboard layout cycling.

**Kind:** Applet · **Surfaces:** `pill`

## Usage

Place `"keyboard"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable keyboard
sauce module disable keyboard
```

## Surfaces

- `pill` → `KeyboardPill.svelte`

## Dependencies

- **Optional capabilities:** `compositor`

## IPC

- Target `keyboard`: `next`, `status`, `switchTo`

```bash
sauce call keyboard status
```

## Files

- `KeyboardPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
