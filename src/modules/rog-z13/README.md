# rog-z13

Headless `hardware` capability provider for ASUS ROG Flow Z13 (`z13ctl`), composing `standard-linux` with APU temperature, package TDP, CPU/GPU fan RPM, charge limit, boot sound, and panel overdrive controls.

**Kind:** Capability Provider · **Provides:** `hardware` (priority 100)

## Usage

Auto-resolved whenever an enabled module requests the `hardware` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "rog-z13": { "enabled": true } } }
```

## Dependencies

- **Requires binary:** `z13ctl`: ASUS ROG Flow Z13 APU telemetry, fan RPM, charge limit, and armoury flags — fallback: Falls back to universal Linux UPower/sysfs hardware provider
- **Optional capabilities:** `session`

## IPC

- Target `rog-z13`: `cycleProfile`, `setProfile`, `status`

```bash
sauce call rog-z13 status
```

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `standard-base.svelte.ts`
- `types.ts`
