# niri

Headless `compositor` capability provider integrating directly with Niri over async `$NIRI_SOCKET` `EventStream` (workspaces, windows, outputs, screencasts, Dynamic Cast, color picker, and KDL keybind parsing).

**Kind:** Capability Provider · **Provides:** `compositor` (priority 100)

## Usage

Auto-resolved whenever an enabled module requests the `compositor` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "niri": { "enabled": true } } }
```

## Dependencies

- **Optional binary:** `niri`: Niri compositor workspace, output, cast, and touchpad integration — fallback: Falls back to generic Wayland compositor support

## Files

- `index.svelte.ts`
- `config-bridges.ts`
- `config-store.ts`
- `config-codec.ts`
- `kdl.ts`
- `manifest.json`
- `types.ts`
- `README.md`
