# brightness

Headless `brightness` capability provider handling internal `/sys/class/backlight/*` via `login1.Session.SetBrightness`, per-bus external DDC/CI via `ddcutil` (avoiding global eDP probes), and ALS auto-brightness.

**Kind:** Capability Provider · **Provides:** `brightness` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `brightness` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "brightness": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `input-mode`, `session`
- **Optional binary:** `ddcutil`: external monitor DDC/CI brightness over I2C — fallback: Internal backlight still works; external DDC/CI disabled

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `types.ts`
