# upower

Headless `battery` capability provider using event-driven `org.freedesktop.UPower` D-Bus for multi-battery aggregation, peripheral power levels, `GetHistory` graphs, logind sleep inhibitors, and on-demand `/proc` energy culprits.

**Kind:** Capability Provider · **Provides:** `battery` (priority 60)

## Usage

Auto-resolved whenever an enabled module requests the `battery` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "upower": { "enabled": true } } }
```

## Dependencies

- **Optional D-Bus:** `org.freedesktop.UPower` (system bus, UPower): battery telemetry and peripheral power levels

## Files

- `index.svelte.ts`
- `manifest.json`
- `types.ts`
