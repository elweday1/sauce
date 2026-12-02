# audio

Output sink selector, input microphone controls, per-app stream mixer, accessibility mono downmix, and volume overdrive.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel` · **Settings page:** `hardware/sound`

## Usage

Place `"audio"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable audio
sauce module disable audio
```

## Surfaces

- `pill` → `AudioPill.svelte`
- `tile` → `AudioTile.svelte`
- `panel` → `AudioPanel.svelte`

## Dependencies

- **Requires capabilities:** `audio`
- **Optional binary:** `pactl`: Mono Audio downmix module management — fallback: Mono Audio downmix button is hidden

## IPC

- Target `audio`: `decrement`, `increment`, `mic-mute`, `mono`, `mute`, `status`, `volume`
- Target `mic`: `mute`, `status`, `toggle`, `volume`

```bash
sauce call audio status
```

## Settings

Mounts its interactive panel under Settings → `hardware/sound`.

## Files

- `AudioPanel.svelte`
- `AudioPill.svelte`
- `AudioTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
