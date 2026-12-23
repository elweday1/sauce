# workspaces

Per-monitor workspace strip with grouped application indicators and window focus/management actions.

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"workspaces"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable workspaces
sauce module disable workspaces
```

## Surfaces

- `pill` → `WorkspacesPill.svelte`
- `panel` → `WorkspacesPanel.svelte`

## Dependencies

- **Requires capabilities:** `compositor`
- **Optional capabilities:** `window-thumbs`

## Options

- `maxVisible` / `max-visible` (number, `1..12`, default `3`): Maximum workspaces shown on the bar pill.
- `showOverviewButton` / `show-overview-button` (boolean, default `false`): Show a quick overview toggle button when supported by the compositor.
- `showFocusedLabel` / `show-focused-label` (boolean, default `false`): Show the focused application name beside its icon in horizontal bars.
- `showEmpty` / `show-empty` (boolean, default `true`): Include empty workspaces in the visible bar strip.

## Files

- `WorkspacesPanel.svelte`
- `WorkspacesPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
- `workspace-dock.ts`
