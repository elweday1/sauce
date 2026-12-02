# geoclue

Headless `location` capability provider using a privacy-first cascade: manual coordinates in config, `org.freedesktop.GeoClue2` D-Bus, or strictly opt-in IP lookup (`allowIpLocation: true`).

**Kind:** Capability Provider · **Provides:** `location` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `location` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "geoclue": { "enabled": true } } }
```

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
