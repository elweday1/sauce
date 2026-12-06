# capture

Multi-monitor screenshot tool, Wayland screen recorder, on-device OCR (`tesseract`), QR scanner, and Visual Lens overlay.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`, `tile` · **Settings page:** `workspace/capture`

## Usage

```bash
sauce --only capture            # run standalone
sauce module reload capture     # reload live
```

## Surfaces

- `overlay` → `CaptureOverlay.svelte`
- `tile` → `CaptureTile.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `audio`, `input-mode`, `portal`
- **Optional binary:** `grim`: Wayland wlroots screen and region capture — fallback: Falls back to XDG Desktop Portal Screenshot when grim or wlr-screencopy is unavailable
- Built-in in-place Cairo screenshot annotation (`CaptureOverlay.svelte` + `annotate.ts` toggled by right-click or long-press; no `satty` or `swappy` binary needed)
- **Optional binary:** `tesseract`: local on-device OCR text extraction — fallback: OCR capture falls back to unavailable notice
- **Optional binary:** `gpu-screen-recorder` (or `wf-recorder`): Wayland video recording — fallback: Screen recording is unavailable

## IPC

- Target `capture`: `lens`, `ocr`, `qr`, `record`, `region`, `screen`, `status`, `stop-recording`, `window`

```bash
sauce call capture status
```

## Settings

Configured under `modules.capture.options` in `~/.config/shell/settings.json` (Settings → `workspace/capture`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `screenshotsDir` | `path` | `'~/Pictures/Screenshots'` | Directory where saved screenshots are stored |
| `recordingsDir` | `path` | `'~/Videos/Recordings'` | Directory where screen recordings are saved |
| `recorder` | `select` | `'auto'` | Preferred Wayland screen recording backend |
| `ocrLang` | `text` | `'eng'` | Tesseract language code(s) for text extraction (e.g. eng, eng+ara) |

## Files

- `CaptureOverlay.svelte`
- `CaptureTile.svelte`
- `annotate.ts`
- `capture-engine.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
