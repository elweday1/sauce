# control-center

Customizable 8-column quick-settings grid with edit mode and a lazy subpage stack for applet panels.

**Kind:** Surface / Overlay · **Surfaces:** `pill`, `panel`

## Usage

```bash
sauce --only control-center            # run standalone
sauce module reload control-center     # reload live
```

## Surfaces

- `pill` → `ControlCenterPill.svelte`
- `panel` → `ControlCenterPanel.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `network`, `bluetooth`, `audio`, `battery`, `night-light`, `session`, `notifications`, `input-mode`

## IPC

- Target `control-center`: `close`, `edit`, `open`, `status`, `toggle`

```bash
sauce call control-center status
```

## Files

- `ControlCenterPanel.svelte`
- `ControlCenterPill.svelte`
- `cc-grid.svelte.ts`
- `deps.types.ts`
- `grid-math.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
