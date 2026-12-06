# logind-idle

Headless `session` capability provider managing async `org.freedesktop.login1` D-Bus session state, Unix-FD sleep/idle inhibitors, `dist/native/idle` (`ext-idle-notify-v1`) dim/lock/DPMS/suspend stages, and memory/thermal pressure signals.

**Kind:** Capability Provider · **Provides:** `session` (priority 50) · **Settings page:** `hardware/power`

## Usage

Auto-resolved whenever an enabled module requests the `session` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "logind-idle": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `compositor`
- **Optional D-Bus:** `org.freedesktop.login1` (system bus, systemd-logind): session lock/sleep signals and power actions
- **Native helper:** `dist/native/idle` (`native/shell_idle.c`)

## Settings

Configured under `modules.logind-idle.options` in `~/.config/shell/settings.json` (Settings → `hardware/power`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `dimTimeout` | `slider` | `300` | Idle seconds before dimming display backlight (0 to disable) |
| `dimPercent` | `slider` | `25` | Target backlight percentage when screen dims while idle |
| `lockTimeout` | `slider` | `600` | Idle seconds before engaging the session lock screen (0 to disable) |
| `dpmsTimeout` | `slider` | `900` | Idle seconds before powering off monitors via DPMS (0 to disable) |
| `suspendTimeout` | `slider` | `0` | Idle seconds before suspending the system (0 to disable) |
| `lockBeforeSuspend` | `toggle` | `true` | Engage the lock screen before the system enters sleep |
| `inhibitOnAudio` | `toggle` | `true` | Pause idle dimming and suspend while audio or video is actively playing |

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `native/shell_idle.c`
- `types.ts`
