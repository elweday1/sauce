# tablet-sensors

Headless `input-mode` capability provider combining `dist/native/tablet-switch` (`SW_TABLET_MODE`), detachable-keyboard filtering, `iio-sensor-proxy` accelerometer/ALS D-Bus, and multi-backend Wayland OSK control (`phosh-osk-stevia`, `wvkbd`, `maliit-keyboard`).

**Kind:** Capability Provider · **Provides:** `input-mode` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `input-mode` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "tablet-sensors": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `compositor`
- **Optional binary:** `phosh-osk-stevia` (or `wvkbd-mobintl`, `wvkbd`, `maliit-keyboard`): on-screen keyboard (OSK) — fallback: Touch OSK disabled
- **Optional D-Bus:** `net.hadess.SensorProxy` (system bus, iio-sensor-proxy): accelerometer orientation and ambient light sensor
- **Native helper:** `dist/native/tablet-switch` (`native/shell_tablet_switch.c`) — Zero-idle-CPU Linux evdev SW_TABLET_MODE hinge monitor

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `native/shell_tablet_switch.c`
- `types.ts`
