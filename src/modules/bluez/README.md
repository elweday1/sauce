# bluez

Headless `bluetooth` capability provider talking directly to `org.bluez` over system D-Bus, including `org.bluez.Agent1` pairing flows and peripheral battery reporting.

**Kind:** Capability Provider · **Provides:** `bluetooth` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `bluetooth` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "bluez": { "enabled": true } } }
```

## Dependencies

- **Optional D-Bus:** `org.bluez` (system bus, BlueZ): Bluetooth device discovery and audio/HID pairing

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
