# calendar

Headless `calendar` capability provider with a pure-TS RFC 5545 `.ics` parser/serializer (`RRULE` expansion, local CRUD in `~/.local/share/shell/calendars/local.ics`), optional `khal` sync, and video-meeting URL extraction.

**Kind:** Capability Provider · **Provides:** `calendar` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `calendar` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "calendar": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `session` (pause periodic refresh while locked/suspended/DPMS-off and refresh immediately on resume)
- **Optional binary:** `khal`: ingest events from khal / vdirsyncer CalDAV calendars — fallback: Pure-TS RFC 5545 .ics parser & local writable calendar remain fully functional

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `types.ts`
