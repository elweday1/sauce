# standard-linux

Portable headless `hardware` capability provider using `org.freedesktop.UPower.PowerProfiles`, generic sysfs `charge_control_end_threshold`, and UPower/sysfs keyboard backlight.

**Kind:** Capability Provider · **Provides:** `hardware` (priority 10)

## Usage

Auto-resolved whenever an enabled module requests the `hardware` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "standard-linux": { "enabled": true } } }
```

## Dependencies

- **Optional binary:** `brightnessctl`: fallback keyboard LED brightness writer when UPower/sysfs is read-only — fallback: Uses UPower D-Bus and direct sysfs LED writes

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
