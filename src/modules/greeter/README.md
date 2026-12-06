# greeter

Standalone `greetd` Wayland boot login greeter with user/session picker, on-screen keyboard, and accessibility quick controls.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`

## Usage

```bash
sauce greeter          # run isolated greeter entrypoint
sauce greeter demo     # safe preview mode
sauce module setup greeter install|uninstall
```

Setup hook (`setup.sh`, requires root): Install or uninstall isolated greetd Wayland boot login session.

## Surfaces

- `overlay` → `GreeterView.svelte` (renders shared `#ui` `AuthScreen` + `authScreenCss`)

## Dependencies

- **Optional capabilities:** `compositor`, `input-mode`, `portal`
- **Optional binary:** `greetd`: System login daemon hosting the greeter
- **Optional binary:** `cage` (or `niri`, `sway`, `hyprland`): Wayland kiosk/compositor session for greeter UI

## Files

- `GreeterView.svelte`
- `deps.types.ts`
- `entry.ts`
- `greeter-client.ts`
- `index.ts`
- `manifest.json`
- `niri.kdl`
- `setup.sh`
