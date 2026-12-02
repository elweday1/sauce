# pipewire

Headless `audio` capability provider running `dist/native/audio` (`libpulse`/`pipewire-pulse`, with `wpctl` fallback), mono downmix via `module-remap-sink`, and `dist/native/pw-privacy` for real-time camera/screen-share detection.

**Kind:** Capability Provider · **Provides:** `audio` (priority 100)

## Usage

Auto-resolved whenever an enabled module requests the `audio` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "pipewire": { "enabled": true } } }
```

## Dependencies

- **Optional binary:** `wpctl`: PipeWire CLI fallback when native audio helper is absent — fallback: Uses compiled native dist/native/audio helper
- **Optional binary:** `pactl`: Mono Audio downmix module management — fallback: Mono Audio downmix disabled
- **Native helper:** `dist/native/audio` (`native/shell_audio.c`)
- **Native helper:** `dist/native/pw-privacy` (`native/shell_pw_privacy.c`) — Zero-idle-CPU native PipeWire camera and screen-share privacy monitor

## Files

- `index.svelte.ts`
- `manifest.json`
- `native/shell_audio.c`
- `native/shell_pw_privacy.c`
- `types.ts`
- `util.ts`
