# xdg-portal

Headless `portal` capability provider syncing system appearance and accessibility via `Gio.Settings` (`org.gnome.desktop.{interface,a11y.interface}`), monitoring GNOME 48 Background Apps, and calling `Portal.Screenshot.PickColor`.

**Kind:** Capability Provider · **Provides:** `portal` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `portal` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "xdg-portal": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `compositor`
- **Optional D-Bus:** `org.freedesktop.portal.Desktop` (session bus, xdg-desktop-portal): color-scheme preference, background apps, and screenshots

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `types.ts`
