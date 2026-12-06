# lock

Isolated `ext-session-lock-v1` Wayland lockscreen supporting interactive multi-step PAM (password + 2FA/OTP/FIDO2), parallel `fprintd` fingerprint unlock, multi-monitor hotplug, DPMS fade, media controls, OSK, and accessibility quick controls.

**Kind:** Surface / Overlay · **Surfaces:** `overlay` · **Settings page:** `security-privacy/screen-security`

## Usage

```bash
sauce lock          # run isolated lock entrypoint
sauce lock demo     # safe preview mode
```

In normal sessions `lock` runs under `sauce-lock.service` (`$XDG_RUNTIME_DIR/shell-lock.sock`), isolated from `sauce.service` with `--without notifications-daemon,pipewire,bluez`. Lock via `loginctl lock-session` or `sauce call --socket "$XDG_RUNTIME_DIR/shell-lock.sock" lock lock`.

## Surfaces

- `overlay` → `LockOverlay.svelte` (renders shared `#ui` `AuthScreen` + `authScreenCss`)

## Dependencies

- **Optional capabilities:** `session`, `media`, `battery`, `network`, `notifications`, `input-mode`, `portal`, `compositor`
- **Native helper:** `dist/native/pam` (`native/shell_pam.c`)

## IPC

- Target `lock`: `lock`, `status`, `demo (desktop host only)`

```bash
sauce call --socket "$XDG_RUNTIME_DIR/shell-lock.sock" lock status
```

## Settings

Configured under `modules.lock.options` in `~/.config/shell/settings.json` (Settings → `security-privacy/screen-security`):

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `showClock` | `toggle` | `true` | Display the large time and date header on the lock screen |
| `showAvatar` | `toggle` | `true` | Display your profile photo above the authentication prompt |
| `fingerprint` | `toggle` | `true` | Allow unlocking the session with fprintd biometric verification |
| `showMedia` | `toggle` | `true` | Display active MPRIS playback controls on the lock screen |
| `showSsid` | `toggle` | `false` | Display the connected Wi-Fi SSID in the lock screen status bar |
| `showPowerActions` | `toggle` | `true` | Allow suspend, reboot, and power off actions from the lock screen |

## PAM & Keyring Unlock

The lockscreen authenticates through PAM service `sauce` (falling back to `login` if `/etc/pam.d/sauce` does not exist). To unlock `gnome-keyring-daemon` automatically when unlocking the screen with your password, install `/etc/pam.d/sauce`:

```text
#%PAM-1.0
auth       include      system-local-login
-auth      optional     pam_gnome_keyring.so
account    include      system-local-login
password   include      system-local-login
session    include      system-local-login
-session   optional     pam_gnome_keyring.so auto_start
```

## Files

- `LockOverlay.svelte`
- `auth-types.ts`
- `controller.svelte.ts`
- `deps.types.ts`
- `entry.ts`
- `index.ts`
- `manifest.json`
- `native/shell_pam.c`
- `pam-fprint.svelte.ts`
