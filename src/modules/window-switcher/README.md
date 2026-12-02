# window-switcher

Alt+Tab window switcher across workspaces with keyboard/mouse selection and live Wayland window thumbnails (also provides the `window-thumbs` capability used by `dock`).

**Kind:** Surface / Overlay · **Provides:** `window-thumbs` · **Surfaces:** `overlay`

## Usage

```bash
sauce --only window-switcher            # run standalone
sauce module reload window-switcher     # reload live
```

## Surfaces

- `overlay` → `WindowSwitcherOverlay.svelte`

## Dependencies

- **Requires capabilities:** `compositor`
- **Native helper:** `dist/native/thumbs` (`native/shell_thumbs.c`) — Silent, zero-clipboard Wayland ext-image-copy-capture-v1 live window thumbnail helper

## IPC

- Target `window-switcher`: `close`, `next`, `open`, `prev`, `toggle`

```bash
sauce call window-switcher toggle
```

## Files

- `WindowSwitcherOverlay.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `native/shell_thumbs.c`
- `style.css`
- `thumbs.svelte.ts`
- `types.ts`
