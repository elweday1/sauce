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
- **Native helper (optional, built via `manifest.json`):** `dist/native/pw-privacy` (`native/shell_pw_privacy.c`, `libpipewire-0.3`) — single unified zero-idle-CPU PipeWire daemon providing audio state/control, live mic meter, mono/RNNoise filters, and camera/screen-share privacy (no `libpulse`, `pactl`, or `wpctl` required).
- **Optional capability:** `browser`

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
- `config-rev.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `native/shell_pw_privacy.c`
- `pipewire-provider.svelte.ts`
- `stream-media-tracker.svelte.ts`
- `stream-media.ts`
- `style.css`
- `types.ts`
