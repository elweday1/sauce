# audio-input

Microphone input gain slider, source selector, mute toggle, and list of active recording applications.

**Kind:** Applet · **Surfaces:** `tile`, `panel` · **Settings page:** `hardware/sound`

## Usage

Place `"audio-input"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable audio-input
sauce module disable audio-input
```

## Surfaces

- `tile` → `AudioInputTile.svelte`
- `panel` → `AudioInputPanel.svelte`

## Dependencies

- **Requires capabilities:** `audio`

## IPC

- Target `audio-input`: `mute`, `source`, `status`, `volume`

```bash
sauce call audio-input status
```

## Settings

Mounts its microphone panel plus the owned `stepPercent` slider under Settings → `hardware/sound` (applies instantly to the tile and panel).

## Files

- `AudioInputPanel.svelte`
- `AudioInputTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
