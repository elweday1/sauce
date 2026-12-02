# notifications-daemon

Headless `notifications` capability provider claiming `org.freedesktop.Notifications` on session D-Bus with sanitized Pango markup, actions, inline replies, progress values, Focus Modes, snooze, and bounded thumbnail caching.

**Kind:** Capability Provider · **Provides:** `notifications` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `notifications` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "notifications-daemon": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `compositor`, `audio`

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `types.ts`
