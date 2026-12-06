# bar

Multi-edge Wayland panel (`top`, `bottom`, `left`, `right`) with configurable `start`/`center`/`end` applet slots, drag-and-drop edit mode, and a shared lazy popover host.

**Kind:** Surface / Overlay · **Surfaces:** `overlay` · **Settings page:** `workspace/bar`

## Usage

```bash
sauce --only bar            # run standalone
sauce module reload bar     # reload live
```

## Surfaces

- `overlay` → `BarSurface.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `input-mode`, `session`

## IPC

- Target `bar`: `close`, `edit`, `focus`, `hide`, `open`, `show`, `status`, `toggle`

```bash
sauce call bar status
```

## Settings

Configured under `modules.bar.options` in `~/.config/shell/settings.json` (Settings → `workspace/bar`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `position` | `select` | `'top'` | Screen edge where the status bar is anchored |
| `height` | `slider` | `38` | Thickness of the bar in logical pixels |
| `floating` | `toggle` | `true` | Detach the bar from screen edges with rounded corners |
| `margin` | `slider` | `8` | Gap between the floating bar and screen edges |
| `defloatOnMaximize` | `toggle` | `true` | Dock the floating bar flush against the edge when a window is maximized |
| `adaptiveOpacity` | `toggle` | `true` | Adjust bar glass opacity based on wallpaper luminance and window overlap |
| `visibility` | `select` | `'always'` | Keep bar visible, auto-hide, or dodge maximized windows |

## Files

- `BarSectionsPane.svelte`
- `BarSurface.svelte`
- `SharedPopoverHost.svelte`
- `bar-popouts.svelte.ts`
- `bar-state.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
