# notifications

Desktop notification toast stack, history center, inline reply, per-app mute/bypass rules, snooze, Focus Modes, and Do Not Disturb.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`, `pill`, `panel` · **Settings page:** `workspace/notifications`

## Usage

```bash
sauce --only notifications            # run standalone
sauce module reload notifications     # reload live
```

## Surfaces

- `overlay` → `NotificationsOverlay.svelte`
- `pill` → `NotificationsPill.svelte`
- `panel` → `NotificationsPanel.svelte`

## Dependencies

- **Requires capabilities:** `notifications`
- **Optional capabilities:** `compositor`, `session`, `input-mode`

## IPC

- Target `notifications`: `clear`, `dismiss`, `dnd`, `focus`, `status`, `toggle`, `undo`

```bash
sauce call notifications status
```

## Settings

Configured under `modules.notifications.options` in `~/.config/shell/settings.json` (Settings → `workspace/notifications`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `timeoutMs` | `slider` | `5000` | Popup duration for apps that do not request their own (applies live) |
| `maxPopups` | `slider` | `3` | Maximum number of simultaneous notification popups shown on screen |
| `osdTimeoutMs` | `slider` | `1900` | Visibility duration of OSD meters, toasts, and preview cards |
| `privacyMode` | `live toggle` | `false` | Hide notification content; live-bound to the daemon's privacy mask (shared with the notification center toggle, persisted in notification state) |
| `autoPresentation` | `toggle` | `true` | Auto-silence popups during fullscreen, screencast, or screen share |
| `visualFlash` | `toggle` | `false` | Flash the screen edge when urgent notifications arrive |

## Files

- `NotificationsOverlay.svelte`
- `NotificationsPanel.svelte`
- `NotificationsPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `state.svelte.ts`
- `style.css`
