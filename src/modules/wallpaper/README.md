# wallpaper

Per-monitor wallpaper picker, Niri overview backdrop integration, and top-strip luminance sampling for adaptive contrast and OKLCH accent extraction.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`, `panel`, `tile` · **Settings page:** `look-and-feel/wallpaper`

## Usage

```bash
sauce --only wallpaper            # run standalone
sauce module reload wallpaper     # reload live
```

## Surfaces

- `overlay` → `WallpaperOverlay.svelte`
- `panel` → `WallpaperPanel.svelte`
- `tile` → `WallpaperTile.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `input-mode`
- **Optional binary:** `swww` (or `awww`, `swaybg`, `hyprpaper`): animated or compositor-managed wallpaper transitions — fallback: Uses native GTK4 layer-shell wallpaper surface

## IPC

- Target `wallpaper`: `close`, `next`, `open`, `set`, `status`

```bash
sauce call wallpaper status
```

## Settings

Configured under `modules.wallpaper.options` in `~/.config/shell/settings.json` (Settings → `look-and-feel/wallpaper`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `autoTheme` | `toggle` | `true` | Derive shell OKLCH accent colors automatically from the active wallpaper |
| `engine` | `select` | `'auto'` | Backend daemon used to render desktop wallpapers |

## Files

- `OverviewBackdrop.svelte`
- `WallpaperBackdrop.svelte`
- `WallpaperOverlay.svelte`
- `WallpaperPanel.svelte`
- `WallpaperTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
- `wallpaper-store.svelte.ts`
