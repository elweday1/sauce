# Module Index

Every module in `sauce` lives in its own self-contained folder under [`src/modules/`](../src/modules/) with a `manifest.json` and its own `README.md`.

## Surfaces & Overlays (16)

| Module | Surfaces | Summary |
| --- | --- | --- |
| [`bar`](../src/modules/bar/README.md) | `overlay` | Adaptive multi-edge desktop bar with shared lazy popover host |
| [`capture`](../src/modules/capture/README.md) | `overlay`, `tile` | Hardened multi-monitor screenshot, screen recorder, OCR, QR scanner, and Visual Lens |
| [`control-center`](../src/modules/control-center/README.md) | `pill`, `panel` | Customizable 8-column quick settings grid with lazy subpage stack |
| [`dash`](../src/modules/dash/README.md) | `pill`, `panel` | 2D customizable dashboard with Month/Week/Day calendar, pluggable sources, timers & world clocks |
| [`dock`](../src/modules/dock/README.md) | `overlay` | Pinned and running Wayland application dock with window cycling and auto-hide |
| [`greeter`](../src/modules/greeter/README.md) | `overlay` | Async greetd Wayland boot greeter with session picker, OSK, and A11y controls |
| [`keybinds-hud`](../src/modules/keybinds-hud/README.md) | `overlay` | Searchable live compositor (Niri) + shell keybind cheat sheet overlay (Mod+/) |
| [`launcher`](../src/modules/launcher/README.md) | `overlay` | Universal Raycast & Vicinae-compatible launcher with React extension runtime, GNOME SearchProvider2, KRunner, Rofi modes, and Script Commands |
| [`live-activity`](../src/modules/live-activity/README.md) | `pill`, `panel` | Dynamic Island capsule for screen recording, Dynamic Cast, timers, upcoming meetings, and privacy |
| [`lock`](../src/modules/lock/README.md) | `overlay` | Hardened ext-session-lock-v1 lockscreen with PAM, Fprintd, OSK, and A11y controls |
| [`notifications`](../src/modules/notifications/README.md) | `overlay`, `pill`, `panel` | Desktop notification toasts, notification center, Focus Modes, and Do Not Disturb |
| [`osd`](../src/modules/osd/README.md) | `overlay` | Reactive OSD overlay for volume, brightness, media, audio output, keyboard backlight, power profiles, and layouts |
| [`polkit`](../src/modules/polkit/README.md) | `overlay` | Native PolicyKit1 authentication agent with details transparency, multi-admin picker, and 30s timeout |
| [`powermenu`](../src/modules/powermenu/README.md) | `overlay` | Accessible floating power actions dock with mnemonics and async logind D-Bus execution |
| [`wallpaper`](../src/modules/wallpaper/README.md) | `overlay`, `panel`, `tile` | Per-monitor wallpaper manager, Niri overview backdrop, and top-strip luminance sampler |
| [`window-switcher`](../src/modules/window-switcher/README.md) | `overlay` | Fast Alt+Tab keyboard/mouse window switcher across all workspaces with live Wayland thumbnails |

## Applets (29)

| Module | Surfaces | Summary |
| --- | --- | --- |
| [`a11y`](../src/modules/applets/a11y/README.md) | `pill`, `tile`, `panel` | High contrast, reduced motion/transparency, text scale, Orca, OSK, and Portal sync |
| [`audio-input`](../src/modules/applets/audio-input/README.md) | `tile`, `panel` | Microphone input gain slider, source selector, mute & live recording apps |
| [`audio`](../src/modules/applets/audio/README.md) | `pill`, `tile`, `panel` | Output sinks, input microphones, per-app mixer, mono downmix & volume overdrive |
| [`auto-rotate`](../src/modules/applets/auto-rotate/README.md) | `tile` | Quick automatic screen rotation toggle for accelerometer-equipped devices |
| [`battery`](../src/modules/applets/battery/README.md) | `pill`, `tile`, `panel` | Battery telemetry, history chart, peripherals, sleep inhibitors, energy culprits & hardware controls |
| [`bg-apps`](../src/modules/applets/bg-apps/README.md) | `pill`, `tile`, `panel` | GNOME 48 Background Apps Monitor listing headless portal/Flatpak apps with 1-click Kill |
| [`bluetooth`](../src/modules/applets/bluetooth/README.md) | `pill`, `tile`, `panel` | Bluetooth adapter, device connections, battery levels & live Agent1 pairing |
| [`clipboard`](../src/modules/applets/clipboard/README.md) | `pill`, `tile`, `panel` | Searchable clipboard history with pinning, image thumbnails & 1-click QR preview |
| [`clock`](../src/modules/applets/clock/README.md) | `pill` | Minute-aligned shared singleton clock with calendar agenda and 1-click meeting join |
| [`color-picker`](../src/modules/applets/color-picker/README.md) | `tile`, `panel` | Screen eyedropper with HEX/RGB/HSL/OKLCH copy, history, and WCAG contrast checker |
| [`dark-mode`](../src/modules/applets/dark-mode/README.md) | `tile` | Toggle between dark and light desktop themes with XDG portal color-scheme sync |
| [`disk`](../src/modules/applets/disk/README.md) | `tile`, `panel` | Removable drives, LUKS encrypted volume unlock, and zero-df mount gauges |
| [`displays`](../src/modules/applets/displays/README.md) | `tile`, `panel` | Internal & DDC/CI brightness, ALS auto-brightness, Night Light & compositor output modes |
| [`emoji`](../src/modules/applets/emoji/README.md) | `pill`, `panel` | Searchable 220+ Emoji, NerdFont, and Material Symbols picker with recent history |
| [`focus-mode`](../src/modules/applets/focus-mode/README.md) | `pill`, `tile`, `panel` | Named Focus Modes (DND, Work, Gaming, Presentation, Sleep) with timed presets |
| [`hardware`](../src/modules/applets/hardware/README.md) | `pill` | Generic hardware telemetry, power profiles & charge-limit indicator |
| [`keep-awake`](../src/modules/applets/keep-awake/README.md) | `tile` | Prevent display dimming, automatic lock, and idle suspend |
| [`keyboard`](../src/modules/applets/keyboard/README.md) | `pill` | Current XKB keyboard layout indicator with click, scroll, and keyboard cycling |
| [`launcher-btn`](../src/modules/applets/launcher-btn/README.md) | `pill` | 9-dot App Launcher bar trigger with quick tools, theme switcher, and session menu |
| [`media`](../src/modules/applets/media/README.md) | `pill`, `tile`, `panel` | MPRIS2 playback controls, album cover player, synchronized lyrics & audio output switch |
| [`night-light`](../src/modules/applets/night-light/README.md) | `tile` | Quick warm color temperature filter toggle with Displays settings shortcut |
| [`prayer`](../src/modules/applets/prayer/README.md) | `pill`, `panel` | Hijri date, full-month Aladhan prayer schedule & next-prayer countdown |
| [`privacy`](../src/modules/applets/privacy/README.md) | `pill`, `panel` | Live mic, camera, screen-share privacy indicators and Niri Dynamic Cast switcher |
| [`sysmon`](../src/modules/applets/sysmon/README.md) | `pill`, `panel` | Zero-subprocess /proc & /sys sparklines and accessible grouped process monitor |
| [`tray`](../src/modules/applets/tray/README.md) | `pill`, `panel` | StatusNotifierItem tray icons with 3-tier visible/hidden/disabled overflow |
| [`vpn`](../src/modules/applets/vpn/README.md) | `tile`, `panel` | Toggleable VPN, WireGuard, and Tailscale tunnels with Disconnect All |
| [`weather`](../src/modules/applets/weather/README.md) | `pill`, `panel` | Open-Meteo weather forecast with persisted units, Soup.Session & metered-network awareness |
| [`wifi`](../src/modules/applets/wifi/README.md) | `pill`, `tile`, `panel` | Wireless networks, WPA3/Enterprise/Hidden join, QR sharing, hotspot & captive portal |
| [`workspaces`](../src/modules/applets/workspaces/README.md) | `pill`, `panel` | Per-monitor workspaces, grouped application dock, and window management |

## Capability Providers (18)

| Module | Provides | Priority | Summary |
| --- | --- | ---: | --- |
| [`bluez`](../src/modules/bluez/README.md) | `bluetooth` | 50 | Headless `bluetooth` capability provider talking directly to `org.bluez` over system D-Bus, including `org.bluez.Agent1` pairing flows and peripheral battery reporting |
| [`brightness`](../src/modules/brightness/README.md) | `brightness` | 50 | Headless `brightness` capability provider handling internal `/sys/class/backlight/*` via `login1.Session.SetBrightness`, per-bus external DDC/CI via `ddcutil` (avoiding global eDP probes), and ALS auto-brightness |
| [`calendar`](../src/modules/calendar/README.md) | `calendar` | 50 | Headless `calendar` capability provider with a pure-TS RFC 5545 `.ics` parser/serializer (`RRULE` expansion, local CRUD in `~/.local/share/shell/calendars/local.ics`), optional `khal` sync, and video-meeting URL extraction |
| [`clipboard-daemon`](../src/modules/clipboard-daemon/README.md) | `clipboard` | 100 | Headless `clipboard` capability provider running the native Wayland `ext-data-control-v1` helper (`dist/native/clipboard`) with `x-kde-passwordManagerHint` privacy filtering, `0600` PNG cache, and persisted pins |
| [`gamma`](../src/modules/gamma/README.md) | `night-light` | 60 | Headless `night-light` capability provider driving `dist/native/gamma` (`zwlr_gamma_control_manager_v1`) with pure-JS NOAA solar elevation math, circadian transitions, and HDR conflict recovery |
| [`geoclue`](../src/modules/geoclue/README.md) | `location` | 50 | Headless `location` capability provider using a privacy-first cascade: manual coordinates in config, `org.freedesktop.GeoClue2` D-Bus, or strictly opt-in IP lookup (`allowIpLocation: true`) |
| [`logind-idle`](../src/modules/logind-idle/README.md) | `session` | 50 | Headless `session` capability provider managing async `org.freedesktop.login1` D-Bus session state, Unix-FD sleep/idle inhibitors, `dist/native/idle` (`ext-idle-notify-v1`) dim/lock/DPMS/suspend stages, and memory/thermal pressure signals |
| [`mpris`](../src/modules/mpris/README.md) | `media` | 50 | Headless `media` capability provider tracking `org.mpris.MediaPlayer2.*` over session D-Bus with zero-poll position extrapolation and cached `Soup.Session` artwork fetching |
| [`niri`](../src/modules/niri/README.md) | `compositor` | 100 | Headless `compositor` capability provider integrating directly with Niri over async `$NIRI_SOCKET` `EventStream` (workspaces, windows, outputs, screencasts, Dynamic Cast, color picker, and KDL keybind parsing) |
| [`nm`](../src/modules/nm/README.md) | `network` | 50 | Headless `network` capability provider talking directly to `org.freedesktop.NetworkManager` D-Bus (zero `nmcli` forks) for Wi-Fi, WPA3/802.1X/Hidden, hotspots, VPN/WireGuard/Tailscale, airplane mode, and captive portals |
| [`notifications-daemon`](../src/modules/notifications-daemon/README.md) | `notifications` | 50 | Headless `notifications` capability provider claiming `org.freedesktop.Notifications` on session D-Bus with sanitized Pango markup, actions, inline replies, progress values, Focus Modes, snooze, and bounded thumbnail caching |
| [`pipewire`](../src/modules/pipewire/README.md) | `audio` | 100 | Headless `audio` capability provider running `dist/native/audio` (`libpulse`/`pipewire-pulse`, with `wpctl` fallback), mono downmix via `module-remap-sink`, and `dist/native/pw-privacy` for real-time camera/screen-share detection |
| [`rog-z13`](../src/modules/rog-z13/README.md) | `hardware` | 100 | Headless `hardware` capability provider for ASUS ROG Flow Z13 (`z13ctl`), composing `standard-linux` with APU temperature, package TDP, CPU/GPU fan RPM, charge limit, boot sound, and panel overdrive controls |
| [`standard-linux`](../src/modules/standard-linux/README.md) | `hardware` | 10 | Portable headless `hardware` capability provider using `org.freedesktop.UPower.PowerProfiles`, generic sysfs `charge_control_end_threshold`, and UPower/sysfs keyboard backlight |
| [`tablet-sensors`](../src/modules/tablet-sensors/README.md) | `input-mode` | 50 | Headless `input-mode` capability provider combining `dist/native/tablet-switch` (`SW_TABLET_MODE`), detachable-keyboard filtering, `iio-sensor-proxy` accelerometer/ALS D-Bus, and multi-backend Wayland OSK control (`phosh-osk-stevia`, `wvkbd`, `maliit-keyboard`) |
| [`upower`](../src/modules/upower/README.md) | `battery` | 60 | Headless `battery` capability provider using event-driven `org.freedesktop.UPower` D-Bus for multi-battery aggregation, peripheral power levels, `GetHistory` graphs, logind sleep inhibitors, and on-demand `/proc` energy culprits |
| [`wayland-generic`](../src/modules/wayland-generic/README.md) | `compositor` | 10 | Compositor-agnostic headless `compositor` capability provider running `dist/native/wayland` over `ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, and `wl_output` v4 (Hyprland, Sway, River, COSMIC, Labwc, Wayfire) |
| [`xdg-portal`](../src/modules/xdg-portal/README.md) | `portal` | 50 | Headless `portal` capability provider syncing system appearance and accessibility via `Gio.Settings` (`org.gnome.desktop.{interface,a11y.interface}`), monitoring GNOME 48 Background Apps, and calling `Portal.Screenshot.PickColor` |

## Capability Map

| Capability | Providers |
| --- | --- |
| `audio` | [`pipewire`](../src/modules/pipewire/README.md) (100) |
| `battery` | [`upower`](../src/modules/upower/README.md) (60) |
| `bluetooth` | [`bluez`](../src/modules/bluez/README.md) (50) |
| `brightness` | [`brightness`](../src/modules/brightness/README.md) (50) |
| `calendar` | [`calendar`](../src/modules/calendar/README.md) (50) |
| `clipboard` | [`clipboard-daemon`](../src/modules/clipboard-daemon/README.md) (100) |
| `compositor` | [`niri`](../src/modules/niri/README.md) (100), [`wayland-generic`](../src/modules/wayland-generic/README.md) (10) |
| `hardware` | [`rog-z13`](../src/modules/rog-z13/README.md) (100), [`standard-linux`](../src/modules/standard-linux/README.md) (10) |
| `input-mode` | [`tablet-sensors`](../src/modules/tablet-sensors/README.md) (50) |
| `location` | [`geoclue`](../src/modules/geoclue/README.md) (50) |
| `media` | [`mpris`](../src/modules/mpris/README.md) (50) |
| `network` | [`nm`](../src/modules/nm/README.md) (50) |
| `night-light` | [`gamma`](../src/modules/gamma/README.md) (60) |
| `notifications` | [`notifications-daemon`](../src/modules/notifications-daemon/README.md) (50) |
| `portal` | [`xdg-portal`](../src/modules/xdg-portal/README.md) (50) |
| `session` | [`logind-idle`](../src/modules/logind-idle/README.md) (50) |
| `window-thumbs` | [`window-switcher`](../src/modules/window-switcher/README.md) |
