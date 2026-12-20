# clipboard-daemon

Headless `clipboard` capability provider running the native Wayland `ext-data-control-v1` helper (`dist/native/clipboard`) with `x-kde-passwordManagerHint` privacy filtering, lock-screen recording suppression, `0600` image cache (`PNG` / `JPEG` / `WebP`), and persisted pins (`cliphist` fallback when unavailable).

**Kind:** Capability Provider · **Provides:** `clipboard` (priority 100)

## Usage

Auto-resolved whenever an enabled module requests the `clipboard` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "clipboard-daemon": { "enabled": true } } }
```

## Dependencies

- **Native helper:** `dist/native/clipboard` (`native/shell_clipboard.c`)
- **Optional fallback:** `cliphist`, `wl-paste` (history/privacy fallback only; restore uses native `put` then Gdk.Clipboard, never `wl-copy`)

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `native/shell_clipboard.c`
- `types.ts`
