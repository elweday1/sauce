# launcher

Application and command launcher with built-in math/unit evaluator, clipboard/emoji/file search, GNOME `SearchProvider2`, KRunner, Rofi modes, Script Commands, and an on-demand Node.js runtime for `@raycast/api` and `@vicinae/api` extensions.

**Kind:** Surface / Overlay · **Surfaces:** `overlay` · **Settings page:** `workspace/launcher`

## Usage

```bash
sauce --only launcher            # run standalone
sauce module reload launcher     # reload live
```

## Surfaces

- `overlay` → `LauncherOverlay.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `clipboard`, `input-mode`, `network`, `night-light`, `notifications`, `session`
- **Optional binary:** `node`: Runs Raycast (@raycast/api) and Vicinae (@vicinae/api) TypeScript/React extensions on demand — fallback: Built-in native providers, GNOME SearchProvider2, KRunner, Rofi modes, and Script Commands remain fully available

## IPC

- Target `launcher`: `close`, `launchCommand`, `open`, `refresh`, `toggle`

```bash
sauce call launcher toggle
```

## Settings

Configured under `modules.launcher.options` in `~/.config/shell/settings.json` (Settings → `workspace/launcher`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `compactMode` | `toggle` | `true` | Show only the 60px search bar when root search is empty |
| `showFooter` | `toggle` | `false` | Display the bottom status bar with primary action and Ctrl+K actions hint |
| `position` | `select` | `'top'` | Vertical alignment of the launcher overlay on screen |
| `width` | `slider` | `770` | Preferred width of the launcher dialog |
| `height` | `slider` | `480` | Height of the launcher when showing results or views |
| `escapeBehavior` | `select` | `'close_window'` | Action taken when pressing Escape inside a pushed view |
| `wrapNavigation` | `toggle` | `true` | Loop selection from the last item back to the first |
| `maxResults` | `slider` | `32` | Maximum number of results displayed in root search |
| `gnomeSearch` | `toggle` | `true` | Include GNOME Shell search providers (live) |
| `externalCommand` | `text` | `''` | Advanced: run this command instead of the built-in launcher (empty = built-in) |

## Files

- `LauncherOverlay.svelte`
- `app-scope.ts`
- `controller.svelte.ts`
- `deps.types.ts`
- `icons.ts`
- `index.ts`
- `ir.ts`
- `manifest.json`
- `markdown.ts`
- `providers/extensions.ts`
- `providers/krunner.ts`
- `providers/rofi-modi.ts`
- `providers/script-commands.ts`
- `runtime/extension-host.mjs`
- `style.css`
- `types.ts`
- `unified.svelte.ts`
- `vicinae-compat.ts`
- `views/ActionPanelPopover.svelte`
- `views/DetailView.svelte`
- `views/FormView.svelte`
- `views/GridView.svelte`
- `views/LauncherIcon.svelte`
