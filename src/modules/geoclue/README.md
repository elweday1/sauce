# geoclue

Headless `location` capability provider using a privacy-first cascade: manual coordinates in config, `org.freedesktop.GeoClue2` D-Bus, or strictly opt-in IP lookup (`allowIpLocation: true`).

**Kind:** Capability Provider · **Provides:** `location` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `location` capability.

To force or configure this provider in `~/.config/shell/settings.json`:

```json
{
  "modules": {
    "geoclue": {
      "enabled": true,
      "options": {
        "allowIpLocation": false
      }
    }
  }
}
```

### Options

- `lat` / `latitude`, `lon` / `longitude`, `city`: Manual coordinates (takes priority with zero D-Bus or network requests).
- `allowIpLocation` (`allow-ip-location`): Opt-in IP geolocation fallback (`false` by default).
- `desktopId` (`desktop-id`): GeoClue2 client `DesktopId` (defaults to `dev.shell.Desktop`).

### Events

- `location:updated`: `{ lat, lon, city, source }`
- `location:in-use`: `{ inUse }`

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
