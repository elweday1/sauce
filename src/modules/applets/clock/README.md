# clock

Minute-aligned bar clock pill with calendar agenda popover and one-click meeting join links.

**Kind:** Applet · **Surfaces:** `pill`

## Usage

Place `"clock"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable clock
sauce module disable clock
```

## Surfaces

- `pill` → `ClockPill.svelte`

## Dependencies

- **Optional capabilities:** `calendar`, `session`

## Files

- `ClockPill.svelte`
- `clock-store.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
