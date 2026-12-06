# auto-rotate

Quick screen auto-rotation toggle, hardware tablet-mode hinge monitor, ambient light sensor, and Wayland OSK provider.

**Kind:** Module (`provides: input-mode`) · **Surfaces:** `tile`

## Usage

Place `"auto-rotate"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable auto-rotate
sauce module disable auto-rotate
```

## Surfaces

- `tile` → `AutoRotateTile.svelte` (shown when an accelerometer is detected)

## Capabilities & Dependencies

- **Provides capability:** `input-mode`
- **Optional binaries:** `phosh-osk-stevia`, `wvkbd-mobintl`, `wvkbd`, `maliit-keyboard` (Wayland OSK)
- **Optional D-Bus:** `net.hadess.SensorProxy` (`iio-sensor-proxy`) for orientation & ambient lux
- **Native helper:** `tablet-switch` (`native/shell_tablet_switch.c`) for zero-idle-CPU evdev `SW_TABLET_MODE` & touchpad key monitoring

## IPC

- Target `auto-rotate`: `off`, `on`, `status`, `toggle`

```bash
sauce call auto-rotate status
```

## Files

- `AutoRotateTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `native/shell_tablet_switch.c`
- `sensors-deps.types.ts`
- `sensors-provider.svelte.ts`
- `types.ts`
