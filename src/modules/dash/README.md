# dash

Customizable 2D dashboard with Month/Week/Day calendar views, timers, stopwatch, world clocks, and widget cards.

**Kind:** Surface / Overlay · **Surfaces:** `pill`, `panel`

## Usage

```bash
sauce --only dash            # run standalone
sauce module reload dash     # reload live
```

## Surfaces

- `pill` → `DashPill.svelte`
- `panel` → `DashPanel.svelte`

## Dependencies

- **Optional capabilities:** `calendar`, `session`, `notifications`, `battery`, `media`

## IPC

- Target `dash`: `close`, `open`, `status`, `stopwatch`, `timer`, `toggle`

```bash
sauce call dash status
```

## Files

- `CalendarWidget.svelte`
- `DashPanel.svelte`
- `DashPill.svelte`
- `dash-grid.svelte.ts`
- `dash-tools.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
