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
- `settings` (`system/date-time`) → `DateTimePane.svelte`; bar clock fields live on `workspace/clock-weather` (24-hour mirrored on `system/date-time`) and apply instantly

## Dependencies

- **Optional capabilities:** `calendar`, `session`

## Files

- `ClockPill.svelte`
- `DateTimePane.svelte`
- `clock-store.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
