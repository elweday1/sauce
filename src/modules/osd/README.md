# osd

Reactive on-screen display for volume, mute, brightness, keyboard backlight, audio output switches, power profiles, and keyboard layout changes.

**Kind:** Surface / Overlay · **Surfaces:** `overlay` · **Settings page:** `workspace/capture`

## Usage

```bash
sauce --only osd            # run standalone
sauce module reload osd     # reload live
```

## Surfaces

- `overlay` → `OsdOverlay.svelte`

## Dependencies

- **Optional capabilities:** `audio`, `brightness`, `media`, `hardware`, `compositor`, `network`, `input-mode`

## IPC

- Target `osd`: `hide`, `show`, `status`

```bash
sauce call osd status
```

## Settings

Configured under `modules.osd.options` in `~/.config/shell/settings.json` (Settings → `workspace/capture`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `timeoutMs` | `slider` | `1900` | Duration before the volume and brightness overlay fades out |
| `volumeStep` | `slider` | `5` | Percentage change per volume key press |
| `brightnessStep` | `slider` | `5` | Percentage change per brightness key press |
| `visualFlash` | `toggle` | `false` | Show a subtle screen-edge flash for alerts and audio cues |

## Files

- `OsdOverlay.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `state.svelte.ts`
- `style.css`
