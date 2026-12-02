# Modules

`sauce` ships 63 built-in modules under [`src/modules/`](../src/modules/). Everything — desktop surfaces, bar/control-center applets, and headless system backends — is a module declared by a local `manifest.json` ([schema](../schemas/module-manifest.schema.json)).

| Group | Count | Location |
| --- | ---: | --- |
| [Surfaces & Overlays](#surfaces--overlays) | 16 | `src/modules/<id>/` |
| [Applets](#applets) | 29 | `src/modules/applets/<id>/` |
| [Capability Providers](#capability-providers) | 18 | `src/modules/<id>/` |
| **Total** | **63** | |

### Working with modules

- **Standalone mode:** `sauce --only <id>` starts one module plus only the capability providers it declares in `manifest.json`.
- **Disable specific modules:** `sauce --without <id1>,<id2>` or set `"enabled": false` under `modules.<id>` in `~/.config/shell/settings.json`.
- **Live control:** `sauce module list`, `sauce module enable|disable|reload <id>`, `sauce module check <id>`.
- **Custom modules:** `sauce module init <id>` scaffolds a module in `~/.config/shell/modules/<id>/`; `sauce module build <path>` compiles it (including any native C helpers declared in its manifest).

---

## Surfaces & Overlays

Top-level desktop surfaces, popouts, and standalone Wayland entrypoints.

### `bar`
- **Path:** `src/modules/bar/` · **Surfaces:** `overlay` · **Settings:** yes
- **Summary:** Multi-edge panel (`top`, `bottom`, `left`, `right`) with configurable left/center/right applet slots, edit mode, and a shared lazy popover host.
- **Optional capabilities:** `compositor`, `input-mode`, `session`
- **IPC (`bar`):** `open`, `close`, `toggle`, `show`, `hide`, `focus`, `edit`, `status`

### `capture`
- **Path:** `src/modules/capture/` · **Surfaces:** `overlay`, `tile` · **Settings:** yes
- **Summary:** Multi-monitor screenshot tool, screen recorder, on-device OCR, QR code scanner, and Visual Lens overlay.
- **Optional capabilities:** `compositor`, `audio`, `input-mode`, `portal`
- **Optional tools:** `grim` (falls back to XDG Desktop Portal Screenshot), `satty` or `swappy` (annotation), `tesseract` (OCR), `gpu-screen-recorder` or `wf-recorder` (recording)
- **IPC (`capture`):** `screen`, `region`, `window`, `record`, `stop-recording`, `ocr`, `qr`, `lens`, `status`

### `control-center`
- **Path:** `src/modules/control-center/` · **Surfaces:** `pill`, `panel`
- **Summary:** Customizable 8-column quick-settings grid with drag-and-drop edit mode and lazy subpage navigation for applet panels.
- **Optional capabilities:** `compositor`, `network`, `bluetooth`, `audio`, `battery`, `night-light`, `session`, `notifications`, `input-mode`
- **IPC (`control-center`):** `open`, `close`, `toggle`, `edit`, `status`

### `dash`
- **Path:** `src/modules/dash/` · **Surfaces:** `pill`, `panel`
- **Summary:** Customizable 2D dashboard with Month/Week/Day calendar views, timers, stopwatch, world clocks, and widget cards.
- **Optional capabilities:** `calendar`, `session`, `notifications`, `battery`, `media`
- **IPC (`dash`):** `open`, `close`, `toggle`, `timer`, `stopwatch`, `status`

### `dock`
- **Path:** `src/modules/dock/` · **Surfaces:** `overlay` · **Settings:** yes
- **Summary:** Application dock for pinned and running Wayland windows with grouped window cycling, live hover previews (when `window-thumbs` is available), and auto-hide.
- **Requires:** `compositor`
- **Optional capabilities:** `input-mode`, `window-thumbs`
- **IPC (`dock`):** `toggle`, `focus`, `pin`, `unpin`, `status`

### `greeter`
- **Path:** `src/modules/greeter/` · **Surfaces:** `overlay`
- **Summary:** Standalone `greetd` Wayland boot login screen with user/session picker, on-screen keyboard, and accessibility quick controls.
- **Isolated entry:** `sauce greeter` (preview safely without `greetd`: `sauce greeter demo`)
- **Setup hook:** `sauce module setup greeter install|uninstall` (requires root; configures `/etc/greetd/`)
- **Optional capabilities:** `compositor`, `input-mode`, `portal`
- **Optional tools:** `greetd`, `cage` (or `niri`, `sway`, `hyprland`)

### `keybinds-hud`
- **Path:** `src/modules/keybinds-hud/` · **Surfaces:** `overlay`
- **Summary:** Searchable keybind cheat-sheet overlay reading live compositor bindings (Niri KDL parser with `include` resolution) alongside shell shortcuts.
- **Optional capabilities:** `compositor`
- **IPC (`keybinds-hud`):** `open`, `close`, `toggle`

### `launcher`
- **Path:** `src/modules/launcher/` · **Surfaces:** `overlay` · **Settings:** yes
- **Summary:** Application and command launcher with built-in math/unit evaluator, clipboard/emoji/file providers, GNOME `SearchProvider2`, KRunner, Rofi modes, Script Commands, and an on-demand React runtime compatible with `@raycast/api` and `@vicinae/api` extensions.
- **Optional capabilities:** `compositor`, `clipboard`, `input-mode`, `network`, `night-light`, `notifications`, `session`
- **Optional tools:** `node` (only needed when running Raycast/Vicinae TypeScript/React extensions; native providers do not require Node.js)
- **IPC (`launcher`):** `open`, `close`, `toggle`, `launchCommand`, `refresh`

### `live-activity`
- **Path:** `src/modules/live-activity/` · **Surfaces:** `pill`, `panel`
- **Summary:** Dynamic status capsule surfacing active screen recordings, Niri Dynamic Cast sessions, running timers, upcoming meetings, and mic/camera privacy state.
- **Optional capabilities:** `audio`, `compositor`, `calendar`, `media`
- **IPC (`live-activity`):** `setRecording`, `setTimer`, `clearTimer`, `status`

### `lock`
- **Path:** `src/modules/lock/` · **Surfaces:** `overlay` · **Settings:** yes
- **Summary:** `ext-session-lock-v1` Wayland lockscreen supporting interactive multi-step PAM authentication (password + 2FA/OTP/FIDO2 prompts), parallel `fprintd` fingerprint unlock, multi-monitor hotplug, DPMS fade, media controls, OSK, and accessibility panel.
- **Isolated entry:** `sauce lock` (systemd unit: `sauce-lock.service`, socket: `$XDG_RUNTIME_DIR/shell-lock.sock`). Preview safely without engaging `ext-session-lock-v1`: `sauce lock demo`.
- **Native helper:** `dist/native/pam` (`PR_SET_DUMPABLE=0`, `mlock`, `explicit_bzero`, `dlopen("libpam.so.0")`, resolves `/etc/pam.d/{sauce,shell,system-auth,common-auth,login}`).
- **Optional capabilities:** `session`, `media`, `battery`, `network`, `notifications` (excluded in isolated `sauce-lock.service` to avoid bus collision with `sauce.service`), `input-mode`, `portal`, `compositor`
- **IPC (`lock`):** `lock`, `status` (plus `demo` when loaded in desktop mode; `unlock` and `forceReset` are permanently blocked by host policy)

### `notifications`
- **Path:** `src/modules/notifications/` · **Surfaces:** `overlay`, `pill`, `panel` · **Settings:** yes
- **Summary:** Notification toast stack, history center, inline reply, per-app mute/bypass rules, snooze, Focus Modes, and Do Not Disturb.
- **Requires:** `notifications`
- **Optional capabilities:** `compositor`, `session`, `input-mode`
- **IPC (`notifications`):** `toggle`, `dismiss`, `clear`, `undo`, `dnd`, `focus`, `status`

### `osd`
- **Path:** `src/modules/osd/` · **Surfaces:** `overlay` · **Settings:** yes
- **Summary:** Reactive on-screen display for volume, mute, brightness, keyboard backlight, audio output switches, power profiles, and keyboard layout changes.
- **Optional capabilities:** `audio`, `brightness`, `media`, `hardware`, `compositor`, `network`, `input-mode`
- **IPC (`osd`):** `show`, `hide`, `status`

### `polkit`
- **Path:** `src/modules/polkit/` · **Surfaces:** `overlay`
- **Summary:** Native `org.freedesktop.PolicyKit1` authentication agent with action-detail inspection, multi-admin user selector, and 30-second timeout.
- **Optional capabilities:** `session`, `input-mode` · **Optional D-Bus:** `org.freedesktop.PolicyKit1`
- **IPC (`polkit`):** `cancel`, `demo`, `status`

### `powermenu`
- **Path:** `src/modules/powermenu/` · **Surfaces:** `overlay`
- **Summary:** Floating session-action overlay (Lock, Suspend, Reboot, Shut Down, Log Out) with keyboard mnemonics and async `systemd-logind` execution.
- **Optional capabilities:** `session`, `compositor`, `input-mode`
- **IPC (`powermenu`):** `open`, `close`, `toggle`, `status`

### `wallpaper`
- **Path:** `src/modules/wallpaper/` · **Surfaces:** `overlay`, `panel`, `tile` · **Settings:** yes
- **Summary:** Per-monitor wallpaper picker, Niri overview backdrop support, and top-strip luminance sampling for adaptive bar contrast and OKLCH accent extraction.
- **Optional capabilities:** `compositor`, `input-mode`
- **Optional tools:** `swww` (or `awww`, `swaybg`, `hyprpaper`); falls back to a native GTK 4 layer-shell wallpaper surface
- **IPC (`wallpaper`):** `open`, `close`, `set`, `next`, `status`

### `window-switcher`
- **Path:** `src/modules/window-switcher/` · **Surfaces:** `overlay`
- **Provides:** `window-thumbs` (live Wayland window thumbnail cache shared with `dock`)
- **Summary:** Alt+Tab window switcher across workspaces with keyboard/mouse navigation and live window thumbnails.
- **Requires:** `compositor`
- **Native helper:** `dist/native/thumbs` (`ext-image-copy-capture-v1`)
- **IPC (`window-switcher`):** `open`, `close`, `toggle`, `next`, `prev`

---

## Applets

Bar pills, Control Center tiles, and lazy popover panels under `src/modules/applets/<id>/`.

| ID | Surfaces | Requires | Optional | IPC Target | Description |
| --- | --- | --- | --- | --- | --- |
| `a11y` | `pill`, `tile`, `panel` | — | `portal`, `input-mode`, `audio` | `a11y` | High contrast, reduced motion/transparency, text scale, Orca, OSK, and XDG portal sync. |
| `audio` | `pill`, `tile`, `panel` | `audio` | `pactl` (mono downmix) | `audio` | Output sinks, input microphones, per-app stream mixer, mono downmix, and volume overdrive. |
| `audio-input` | `tile`, `panel` | `audio` | — | `audio-input`, `mic` | Microphone gain slider, source selector, mute toggle, and active recording apps. |
| `auto-rotate` | `tile` | `input-mode` | — | `auto-rotate` | Quick screen auto-rotation toggle for accelerometer-equipped devices. |
| `battery` | `pill`, `tile`, `panel` | `battery` | `hardware`, `session`, `brightness` | — | Battery telemetry, charge history graph, peripheral batteries, sleep inhibitors, and on-demand energy culprits. |
| `bg-apps` | `pill`, `tile`, `panel` | `portal` | — | `bg-apps` | Background Apps monitor (`org.freedesktop.background.Monitor`) listing headless portal/Flatpak apps with one-click kill. |
| `bluetooth` | `pill`, `tile`, `panel` | `bluetooth` | — | — | Adapter power/discovery, paired device controls, battery levels, and live `Agent1` pairing prompts. |
| `clipboard` | `pill`, `tile`, `panel` | `clipboard` | — | `clipboard` | Searchable clipboard history with pinning, image thumbnails, and QR code preview. |
| `clock` | `pill` | — | `calendar`, `session` | — | Minute-aligned clock pill with calendar agenda popover and one-click meeting join. |
| `color-picker` | `tile`, `panel` | — | `portal`, `compositor` | `color-picker` | Screen eyedropper with HEX/RGB/HSL/OKLCH copy, history, and WCAG contrast checker. |
| `dark-mode` | `tile` | — | `portal` | `dark-mode` | Dark/light theme toggle synced with XDG Desktop Portal `color-scheme`. |
| `disk` | `pill`, `tile`, `panel` | — | — | `disk` | Removable drives, LUKS encrypted volume unlock (`UDisks2`), and mount usage gauges. |
| `displays` | `tile`, `panel` | — | `brightness`, `compositor`, `night-light`, `input-mode`, `ddcutil` | `displays`, `brightness` | Internal and external DDC/CI brightness, ALS auto-brightness, Night Light, and compositor output modes. |
| `emoji` | `pill`, `panel` | — | — | `emoji` | Searchable picker for 220+ Emoji, Nerd Font glyphs, and Material Symbols with recent history. |
| `focus-mode` | `pill`, `tile`, `panel` | `notifications` | — | `focus-mode` | Named Focus Modes (`dnd`, `work`, `gaming`, `presentation`, `sleep`) with timed presets. |
| `hardware` | `pill` | `hardware` | — | — | Hardware telemetry pill showing power profile, charge limit, and vendor sensors. |
| `keep-awake` | `tile` | `session` | — | `keep-awake` | Idle/sleep inhibitor toggle preventing dimming, auto-lock, and suspend. |
| `keyboard` | `pill` | — | `compositor` | `keyboard` | Current XKB keyboard layout indicator with click and scroll switching. |
| `launcher-btn` | `pill` | — | `compositor` | — | Bar trigger button for the launcher with quick tools, theme switcher, and session menu. |
| `media` | `pill`, `tile`, `panel` | `media` | `audio`, `session`, `cava` (spectrum) | `media`, `mpris` | MPRIS2 playback controls, album art player, synced lyrics, output switcher, and optional `cava` spectrum. |
| `night-light` | `tile` | `night-light` | — | `night-light`, `night` | Warm color-temperature filter toggle with shortcut to Displays settings. |
| `prayer` | `pill`, `panel` | — | `location`, `session`, `notifications`, `calendar` | — | Opt-in (`enabled: false` by default) Hijri date, monthly Aladhan prayer schedule, and countdown. |
| `privacy` | `pill`, `panel` | — | `audio`, `compositor` | `privacy` | Live mic, camera, and screen-share indicators plus Niri Dynamic Cast controls. |
| `sysmon` | `pill`, `panel` | — | `session`, `dgop` | `sysmon` | `/proc` and `/sys` sparklines with grouped process viewer (uses `dgop` when installed). |
| `tray` | `pill`, `panel` | — | — | `tray` | `StatusNotifierItem` tray icons with visible/hidden/disabled overflow management. |
| `vpn` | `tile`, `panel` | `network` | — | `vpn` | Toggleable NetworkManager VPN, WireGuard, and Tailscale tunnels with Disconnect All. |
| `weather` | `pill`, `panel` | — | `location`, `session`, `network`, `calendar` | — | Open-Meteo forecast via `Soup.Session` with persisted units and metered-network awareness. |
| `wifi` | `pill`, `tile`, `panel` | `network` | `input-mode` | — | Wireless network list, WPA2/WPA3/Enterprise/Hidden join, QR sharing, hotspot, and captive portal detection. |
| `workspaces` | `pill`, `panel` | `compositor` | — | — | Per-monitor workspace strip, grouped window indicators, and window actions. |

---

## Capability Providers

Headless modules under `src/modules/<id>/` that export a typed capability contract via `provides`. They are resolved automatically whenever an enabled surface or applet requests their capability (highest `priority` wins when multiple providers match).

| ID | Provides | Priority | Native Helpers | External / D-Bus | Description |
| --- | --- | ---: | --- | --- | --- |
| `bluez` | `bluetooth` | 50 | — | `org.bluez` | BlueZ D-Bus adapter/device state, `Agent1` interactive pairing, and peripheral battery readings. |
| `brightness` | `brightness` | 50 | — | `ddcutil` (opt) | Internal `/sys/class/backlight` via `login1.Session.SetBrightness`, per-bus external DDC/CI (`ddcutil`), and ALS auto-brightness. |
| `calendar` | `calendar` | 50 | — | `khal` (opt) | RFC 5545 `.ics` parser/serializer with `RRULE` expansion, local writable `.ics` CRUD, optional `khal` sync, and meeting-URL extraction. |
| `clipboard-daemon` | `clipboard` | 100 | `clipboard` | — | Persistent Wayland `ext-data-control-v1` clipboard history with `x-kde-passwordManagerHint` exclusion, `0600` image cache, and pinned items. |
| `gamma` | `night-light` | 60 | `gamma` | — | Wayland `zwlr_gamma_control_manager_v1` color temperature daemon with NOAA solar elevation math and HDR conflict detection. |
| `geoclue` | `location` | 50 | — | — | Privacy-first coordinates cascade: manual config, `org.freedesktop.GeoClue2`, or opt-in IP lookup (disabled by default). |
| `logind-idle` | `session` | 50 | `idle` | `org.freedesktop.login1` | Async `systemd-logind` session/sleep/idle inhibitors (Unix FD), Wayland `ext-idle-notify-v1` stage daemon, and thermal/memory pressure hooks. |
| `mpris` | `media` | 50 | — | — | Event-driven MPRIS2 D-Bus player tracking with zero-poll position extrapolation and cached `Soup.Session` cover-art fetching. |
| `niri` | `compositor` | 100 | — | `niri` (opt) | Async `$NIRI_SOCKET` `EventStream` integration for workspaces, windows, outputs, screencasts, Dynamic Cast, color picker, and KDL keybinds. |
| `nm` | `network` | 50 | — | `org.freedesktop.NetworkManager` | Native NetworkManager D-Bus backend for Wi-Fi (WPA2/WPA3/802.1X/Hidden), hotspots, VPN/WireGuard/Tailscale, airplane mode, and captive portals. |
| `notifications-daemon` | `notifications` | 50 | — | — | Standalone `org.freedesktop.Notifications` D-Bus server supporting markup, actions, inline reply, progress hints, focus modes, and bounded thumbnail caches. |
| `pipewire` | `audio` | 100 | `audio`, `pw-privacy` | `wpctl` (opt), `pactl` (opt) | Persistent `libpulse`/`pipewire-pulse` audio daemon (falls back to `wpctl`), mono remap sink, and real-time PipeWire camera/screen-share privacy monitor. |
| `rog-z13` | `hardware` | 100 | — | `z13ctl` (**required**) | ASUS ROG Flow Z13 telemetry (APU temp, TDP, fan RPM) and controls (power profile, charge limit, boot sound, panel overdrive); composes `standard-linux`. |
| `standard-linux` | `hardware` | 10 | — | `brightnessctl` (opt) | Portable Linux hardware provider: `UPower.PowerProfiles`, sysfs `charge_control_end_threshold`, and keyboard backlight via UPower/sysfs. |
| `tablet-sensors` | `input-mode` | 50 | `tablet-switch` | `iio-sensor-proxy` (opt), OSK binary (opt) | Evdev `SW_TABLET_MODE` hinge monitor, detachable-keyboard filter, accelerometer/ALS D-Bus (`SensorProxy`), and OSK controller (`phosh-osk-stevia`, `wvkbd`, `maliit`). |
| `upower` | `battery` | 60 | — | `org.freedesktop.UPower` | Event-driven UPower multi-battery aggregation, peripheral power levels, `GetHistory` graphs, logind sleep inhibitors, and on-demand `/proc` energy culprits. |
| `wayland-generic` | `compositor` | 10 | `wayland` | — | Compositor-agnostic Wayland backend using `ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, and `wl_output` v4 (Hyprland, Sway, River, COSMIC, Labwc, Wayfire). |
| `xdg-portal` | `portal` | 50 | — | `org.freedesktop.portal.Desktop` | XDG Desktop Portal settings/color-scheme/a11y sync (`Gio.Settings`), Background Apps monitor, and Portal Screenshot color picker. |

---

## Capability Map

Every capability key and the built-in module(s) that provide it:

| Capability | Providers (by priority) |
| --- | --- |
| `audio` | `pipewire` (100) |
| `battery` | `upower` (60) |
| `bluetooth` | `bluez` (50) |
| `brightness` | `brightness` (50) |
| `calendar` | `calendar` (50) |
| `clipboard` | `clipboard-daemon` (100) |
| `compositor` | `niri` (100), `wayland-generic` (10) |
| `hardware` | `rog-z13` (100, requires `z13ctl`), `standard-linux` (10) |
| `input-mode` | `tablet-sensors` (50) |
| `location` | `geoclue` (50) |
| `media` | `mpris` (50) |
| `network` | `nm` (50) |
| `night-light` | `gamma` (60) |
| `notifications` | `notifications-daemon` (50) |
| `portal` | `xdg-portal` (50) |
| `session` | `logind-idle` (50) |
| `window-thumbs` | `window-switcher` |

### Pinning or replacing a provider

To force a specific provider (for example, `wayland-generic` instead of `niri`, or a custom module in `~/.config/shell/modules/`), enable it explicitly in `~/.config/shell/settings.json`:

```json
{
  "modules": {
    "niri": { "enabled": false },
    "wayland-generic": { "enabled": true }
  }
}
```
