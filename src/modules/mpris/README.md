# mpris

Headless `media` capability provider tracking `org.mpris.MediaPlayer2.*` over session D-Bus with zero-poll position extrapolation and cached `Soup.Session` artwork fetching.

**Kind:** Capability Provider · **Provides:** `media` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `media` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "mpris": { "enabled": true } } }
```

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
