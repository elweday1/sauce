# dock

Wayland application dock for pinned and running apps with grouped window cycling, hover thumbnails (via `window-thumbs`), and auto-hide/dodge modes.

**Kind:** Surface / Overlay · **Surfaces:** `overlay` · **Settings page:** `workspace/dock`

## Usage

```bash
sauce --only dock            # run standalone
sauce module reload dock     # reload live
```

## Surfaces

- `overlay` → `DockSurface.svelte`

## Dependencies

- **Requires capabilities:** `compositor`
- **Optional capabilities:** `input-mode`, `window-thumbs`

## IPC

- Target `dock`: `focus`, `pin`, `status`, `toggle`, `unpin`

```bash
sauce call dock status
```

## Settings

Configured under `modules.dock.options` in `~/.config/shell/settings.json` (Settings → `workspace/dock`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `position` | `select` | `'bottom'` | Screen edge where the app dock is anchored |
| `visibility` | `select` | `'dodge-windows'` | Control when the dock automatically hides or dodges overlapping windows |
| `iconSize` | `slider` | `44` | Size of pinned and running application icons in pixels |

## Files

- `DockSurface.svelte`
- `deps.types.ts`
- `dock-store.svelte.ts`
- `index.ts`
- `magnetic-wave.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` + `KeyframeRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
