# clipboard

Searchable clipboard history popover with pinning, image thumbnail previews, and one-click QR code rendering.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel`

## Usage

Place `"clipboard"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable clipboard
sauce module disable clipboard
```

## Surfaces

- `pill` → `ClipboardPill.svelte`
- `tile` → `ClipboardTile.svelte`
- `panel` → `ClipboardPanel.svelte`

## Dependencies

- **Requires capabilities:** `clipboard`

## IPC

- Target `clipboard`: `status`, `wipe`

```bash
sauce call clipboard status
```

## Files

- `ClipboardPanel.svelte`
- `ClipboardPill.svelte`
- `ClipboardTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
