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

## Files

- `WorkspacesPanel.svelte`
- `WorkspacesPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
- `workspace-dock.ts`
