# live-activity

Dynamic status capsule surfacing active screen recordings, Niri Dynamic Cast sessions, running timers, upcoming meetings, and mic/camera privacy state.

**Kind:** Surface / Overlay · **Surfaces:** `pill`, `panel`

## Usage

```bash
sauce --only live-activity            # run standalone
sauce module reload live-activity     # reload live
```

## Surfaces

- `pill` → `LiveActivityPill.svelte`
- `panel` → `LiveActivityPanel.svelte`

## Dependencies

- **Optional capabilities:** `audio`, `compositor`, `calendar`, `media`

## IPC

- Target `live-activity`: `clearTimer`, `setRecording`, `setTimer`, `status`

```bash
sauce call live-activity status
```

## Files

- `LiveActivityPanel.svelte`
- `LiveActivityPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
