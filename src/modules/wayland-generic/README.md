# wayland-generic

Compositor-agnostic headless `compositor` capability provider running `dist/native/wayland` over `ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, and `wl_output` v4 (Hyprland, Sway, River, COSMIC, Labwc, Wayfire).

**Kind:** Capability Provider · **Provides:** `compositor` (priority 10)

## Usage

Auto-resolved whenever an enabled module requests the `compositor` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "wayland-generic": { "enabled": true } } }
```

## Dependencies

- **Native helper:** `dist/native/wayland` (`native/shell_wayland.c`)

## Files

- `index.svelte.ts`
- `manifest.json`
- `native/shell_wayland.c`
- `native/wlr-foreign-toplevel-management-unstable-v1.xml`
- `native/wlr-output-management-unstable-v1.xml`
- `native/wlr-output-power-management-unstable-v1.xml`
- `types.ts`
