# media

MPRIS2 playback controls, album-art player, synchronized lyrics, audio output switcher, and optional `cava` spectrum visualizer.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel`

## Usage

Place `"media"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable media
sauce module disable media
```

## Surfaces

- `pill` → `MediaPill.svelte`
- `tile` → `MediaTile.svelte`
- `panel` → `MediaPanel.svelte`

## Dependencies

- **Requires capabilities:** `media`
- **Optional capabilities:** `audio`, `session`
- **Optional binary:** `cava`: real-time PipeWire/PulseAudio FFT spectrum visualizer in the Media bar pill — fallback: Media pill shows a play/pause button at the end instead of audio bars

## IPC

- Target `media`: `next`, `play-pause`, `prev`, `status`
- Target `mpris`: `next`, `play-pause`, `playPause`, `prev`, `status`

```bash
sauce call media status
```

## Files

- `BarLyricLine.svelte`
- `LyricsView.svelte`
- `MediaPanel.svelte`
- `MediaPill.svelte`
- `MediaTile.svelte`
- `MediaVisualizer.svelte`
- `WavySeekbar.svelte`
- `art-accent.ts`
- `cava-stream.svelte.ts`
- `deps.types.ts`
- `index.ts`
- `lyrics-state.svelte.ts`
- `lyrics.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
