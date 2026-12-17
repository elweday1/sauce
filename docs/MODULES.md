# Module Index

`sauce` auto-discovers **60 self-contained modules** from [`src/modules/`](../src/modules/) via `manifest.json` — zero central registry, zero runtime cross-module imports, and zero direct GTK/GJS/GI imports in module code.

## Surfaces & Overlays (18)

| Module | Surfaces | Provides | Summary |
| --- | --- | --- | --- |
| [`bar`](../src/modules/bar/README.md) | `overlay` | `bar-host` | Adaptive multi-edge desktop bar with shared lazy popover host |
| [`capture`](../src/modules/capture/README.md) | `overlay`, `tile` | — | Unified multi-monitor screenshot, screen recorder, inline Cairo annotations, and Scan (OCR/Lens, Translate, QR & Pin) |
| [`control-center`](../src/modules/control-center/README.md) | `pill`, `panel` | `control-center` | Customizable 8-column quick settings grid with lazy subpage stack |
| [`dash`](../src/modules/dash/README.md) | `pill`, `panel` | `dash` | Free integer 2D customizable dashboard with calendar, pluggable sources, timers, weather & world clocks |
| [`dock`](../src/modules/dock/README.md) | `overlay` | — | Pinned and running Wayland application dock with window cycling, auto-hide & generic `window-decorators` |
| [`greeter`](../src/modules/greeter/README.md) | `overlay` | — | Async greetd Wayland boot greeter with session picker, OSK, and A11y controls |
| [`keybinds-hud`](../src/modules/keybinds-hud/README.md) | `overlay` | — | Searchable live compositor + shell keybind cheat sheet overlay |
| [`launcher`](../src/modules/launcher/README.md) | `overlay` | `launcher` | Universal Raycast & Vicinae-compatible launcher with React extension runtime, GNOME SearchProvider2, KRunner, Rofi modes & Script Commands |
| [`lock`](../src/modules/lock/README.md) | `overlay` | `session-lock` | Hardened `ext-session-lock-v1` lockscreen with PAM, Fprintd, OSK, and A11y controls |
| [`notifications`](../src/modules/notifications/README.md) | `overlay`, `pill`, `panel` | `notifications` | Unified D-Bus notification daemon, popups, OSD meters, draggable preview cards, toasts, and Focus Modes |
| [`oobe`](../src/modules/oobe/manifest.json) | `overlay` | — | 60-second removable first-run wizard for layout preset, flagship theme, and compositor setup |
| [`osk`](../src/modules/osk/manifest.json) | `overlay` | `osk` | Native Wayland `zwp_input_method_v2` + virtual-keyboard touch keyboard |
| [`polkit`](../src/modules/polkit/README.md) | `overlay` | — | Native PolicyKit1 authentication agent with details transparency, multi-admin picker, and 30s timeout |
| [`powermenu`](../src/modules/powermenu/README.md) | `overlay` | — | Accessible floating power actions dock with mnemonics and async logind D-Bus execution |
| [`software-depot`](../src/modules/software-depot/manifest.json) | `inline`, `card`, `detail` | — | In-UI software updates & Flathub discovery for DNF5, Flatpak, and fwupd with live action log |
| [`tab-bar`](../src/modules/tab-bar/manifest.json) | `overlay` | — | Window-hugging compositor column tab bars with drag-and-drop, pin/lock toggles, and generic `window-decorators` |
| [`wallpaper`](../src/modules/wallpaper/README.md) | `overlay`, `panel`, `tile` | — | Per-monitor wallpaper manager, Niri overview backdrop, OKLCH dynamic palette extraction & luminance sampler |
| [`window-switcher`](../src/modules/window-switcher/README.md) | `overlay` | `window-thumbs` | Fast Alt+Tab keyboard/mouse window switcher across all workspaces with live Wayland thumbnails |

## Applets (21)

Lightweight bar pills, control-center tiles, and popout panels under `src/modules/applets/`:

| Module | Surfaces | Summary |
| --- | --- | --- |
| [`a11y`](../src/modules/applets/a11y/README.md) | `pill`, `tile`, `panel` | High contrast, reduced motion/transparency, text scale, Orca, OSK, and Portal sync |
| [`audio-input`](../src/modules/applets/audio-input/README.md) | `tile`, `panel` | Microphone input gain slider, source selector, mute & live recording apps |
| [`bg-apps`](../src/modules/applets/bg-apps/README.md) | `pill`, `tile`, `panel` | GNOME 48 Background Apps Monitor listing headless portal/Flatpak apps with 1-click Kill |
| [`clock`](../src/modules/applets/clock/README.md) | `pill` | Minute-aligned shared singleton clock with calendar agenda and 1-click meeting join |
| [`color-picker`](../src/modules/applets/color-picker/README.md) | `tile`, `panel` | Screen eyedropper with HEX/RGB/HSL/OKLCH copy, history, and WCAG contrast checker |
| [`dark-mode`](../src/modules/applets/dark-mode/README.md) | `tile` | Toggle between dark and light desktop themes with XDG portal color-scheme sync |
| [`disk`](../src/modules/applets/disk/README.md) | `tile`, `panel` | Removable drives, LUKS encrypted volume unlock, and zero-df mount gauges |
| [`emoji`](../src/modules/applets/emoji/README.md) | `pill`, `panel` | Searchable 220+ Emoji, NerdFont, and Material Symbols picker with recent history |
| [`focus-mode`](../src/modules/applets/focus-mode/README.md) | `pill`, `tile`, `panel` | Named Focus Modes (DND, Work, Gaming, Presentation, Sleep) with timed presets (provides `focus-mode`) |
| [`hardware`](../src/modules/applets/hardware/README.md) | `pill` | Generic hardware telemetry, power profiles & charge-limit indicator |
| [`keep-awake`](../src/modules/applets/keep-awake/README.md) | `tile` | Prevent display dimming, automatic lock, and idle suspend |
| [`keyboard`](../src/modules/applets/keyboard/README.md) | `pill` | Current XKB keyboard layout indicator with click, scroll, and keyboard cycling |
| [`launcher-btn`](../src/modules/applets/launcher-btn/README.md) | `pill` | 9-dot App Launcher bar trigger with quick tools, theme switcher, and session menu |
| [`notes`](../src/modules/applets/notes/manifest.json) | `inline`, `card`, `detail` | Portable scratchpad notes widget for Dash, Control Center, or Bar |
| [`prayer`](../src/modules/applets/prayer/README.md) | `pill`, `panel` | Hijri date, full-month Aladhan prayer schedule & next-prayer countdown |
| [`privacy`](../src/modules/applets/privacy/README.md) | `pill`, `panel` | Live mic, camera, screen-share, and location privacy indicators and Dynamic Cast switcher |
| [`sysmon`](../src/modules/applets/sysmon/README.md) | `pill`, `panel` | Zero-subprocess `/proc` & `/sys` sparklines and accessible grouped process monitor |
| [`tray`](../src/modules/applets/tray/README.md) | `pill`, `panel` | StatusNotifierItem tray icons with 3-tier visible/hidden/disabled overflow |
| [`vpn`](../src/modules/applets/vpn/README.md) | `tile`, `panel` | Toggleable VPN, WireGuard, and Tailscale tunnels with Disconnect All |
| [`weather`](../src/modules/applets/weather/README.md) | `pill`, `panel` | Open-Meteo weather forecast with persisted units and metered-network awareness |
| [`workspaces`](../src/modules/applets/workspaces/README.md) | `pill`, `panel` | Per-monitor workspaces, grouped application dock, and window management |

## System & Capability Modules (21)

Swappable headless backends and unified capability+UI modules under `src/modules/`:

| Module | Provides | Priority | Surfaces | Summary |
| --- | --- | ---: | --- | --- |
| [`audio`](../src/modules/audio/README.md) | `audio` | 100 | `pill`, `tile`, `panel` | PipeWire/PulseAudio native helper (`dist/native/audio`, `pw-privacy`), 1-to-1 browser stream correlation, per-app mixer, mono downmix & overdrive |
| [`auto-rotate`](../src/modules/auto-rotate/README.md) | `input-mode` | 50 | `tile` | Accelerometer auto-rotation, tablet hinge switch (`dist/native/tablet-switch`), ambient light sensor & OSK integration |
| [`battery`](../src/modules/battery/README.md) | `battery` | 60 | `pill`, `tile`, `panel` | Event-driven UPower D-Bus telemetry, history charts, peripherals, sleep inhibitors & energy culprits |
| [`bluetooth`](../src/modules/bluetooth/README.md) | `bluetooth` | 50 | `pill`, `tile`, `panel` | Direct `org.bluez` D-Bus adapter management, device connections, battery levels & live `Agent1` pairing |
| [`browser`](../src/modules/browser/manifest.json) | `browser` | 50 | `pill`, `panel` | Native C11 `browser-bridge` + WebExtension integration: per-tab media, downloads, privacy origins, PWA bridges, omnibox & `window-decorators` |
| [`calendar`](../src/modules/calendar/README.md) | `calendar` | 50 | headless | Pure-TS RFC 5545 `.ics` parser/serializer (`RRULE` expansion, local CRUD, optional `khal` sync, meeting URL extraction) |
| [`clipboard-daemon`](../src/modules/clipboard-daemon/README.md) | `clipboard` | 100 | headless | Native Wayland `ext-data-control-v1` helper (`dist/native/clipboard`) with password-manager filtering, `0600` PNG cache & persisted pins |
| [`displays`](../src/modules/displays/README.md) | `brightness` | 50 | `tile`, `panel` | Internal backlight (`login1`), per-bus DDC/CI (`ddcutil`), ALS auto-brightness, Night Light & compositor output modes |
| [`geoclue`](../src/modules/geoclue/README.md) | `location` | 50 | headless | Privacy-first location cascade: manual coordinates, `org.freedesktop.GeoClue2` D-Bus, or strictly opt-in IP lookup |
| [`hyprland`](../src/modules/hyprland/manifest.json) | `compositor` | 90 | headless | Event-driven Hyprland compositor backend over `.socket2.sock` & `hyprctl` with workspaces, outputs, inputs & keybinds |
| [`logind-idle`](../src/modules/logind-idle/README.md) | `session` | 50 | headless | Async `org.freedesktop.login1` session state, Unix-FD inhibitors, `ext-idle-notify-v1` (`dist/native/idle`) stages & pressure signals |
| [`media`](../src/modules/media/README.md) | `media` | 50 | `pill`, `tile`, `panel` | MPRIS2 playback controls, album cover player, synchronized lyrics, zero-poll position tracking & audio output switch |
| [`night-light`](../src/modules/night-light/README.md) | `night-light` | 60 | `tile` | Warm color temperature via `zwlr_gamma_control_manager_v1` (`dist/native/gamma`) with NOAA solar elevation scheduling |
| [`niri`](../src/modules/niri/README.md) | `compositor` | 100 | headless | Event-driven Niri compositor backend over `$NIRI_SOCKET` `EventStream` (workspaces, windows, outputs, screencasts, Dynamic Cast & KDL keybinds) |
| [`nl-planner`](../src/modules/nl-planner/manifest.json) | `command-planner` | — | headless | Optional Tier-2 local or remote LLM fallback for natural-language shell commands (`sauce do`) |
| [`rog-z13`](../src/modules/rog-z13/README.md) | `hardware` | 100 | headless | ASUS ROG Flow Z13 (`z13ctl`) provider composing `standard-linux` with APU temperature, TDP, fan RPM, charge cap & overdrive |
| [`screen-time`](../src/modules/screen-time/manifest.json) | `screen-time` | 55 | `pill`, `panel` + Settings | Local per-app and per-website digital wellbeing analytics, daily goals, and gentle break nudges |
| [`standard-linux`](../src/modules/standard-linux/README.md) | `hardware` | 10 | headless | Portable hardware provider using `UPower.PowerProfiles`, generic sysfs charge thresholds & keyboard backlight |
| [`strata`](../src/modules/strata/README.md) | `compositor` | 110 | headless | Event-driven Strata compositor backend over `$STRATA_SOCKET` NDJSON IPC |
| [`wifi`](../src/modules/wifi/README.md) | `network` | 50 | `pill`, `tile`, `panel` | Direct `org.freedesktop.NetworkManager` D-Bus (zero `nmcli` forks): Wi-Fi, WPA3/802.1X/Hidden, QR sharing, hotspots & captive portals |
| [`xdg`](../src/modules/xdg/manifest.json) | `portal` | 50 | Settings | Default apps, login autostart, XDG user dirs, fonts/icons/cursors, input/keybind/locale/printer settings & XDG Desktop Portal sync |

## Capability Map

| Capability | Providers (priority) |
| --- | --- |
| `audio` | [`audio`](../src/modules/audio/README.md) (100) |
| `bar-host` | [`bar`](../src/modules/bar/README.md) |
| `battery` | [`battery`](../src/modules/battery/README.md) (60) |
| `bluetooth` | [`bluetooth`](../src/modules/bluetooth/README.md) (50) |
| `brightness` | [`displays`](../src/modules/displays/README.md) (50) |
| `browser` | [`browser`](../src/modules/browser/manifest.json) (50) |
| `calendar` | [`calendar`](../src/modules/calendar/README.md) (50) |
| `clipboard` | [`clipboard-daemon`](../src/modules/clipboard-daemon/README.md) (100) |
| `command-planner` | [`nl-planner`](../src/modules/nl-planner/manifest.json) |
| `compositor` | [`strata`](../src/modules/strata/README.md) (110), [`niri`](../src/modules/niri/README.md) (100), [`hyprland`](../src/modules/hyprland/manifest.json) (90) |
| `control-center` | [`control-center`](../src/modules/control-center/README.md) |
| `dash` | [`dash`](../src/modules/dash/README.md) |
| `focus-mode` | [`focus-mode`](../src/modules/applets/focus-mode/README.md) |
| `hardware` | [`rog-z13`](../src/modules/rog-z13/README.md) (100), [`standard-linux`](../src/modules/standard-linux/README.md) (10) |
| `input-mode` | [`auto-rotate`](../src/modules/auto-rotate/README.md) (50) |
| `launcher` | [`launcher`](../src/modules/launcher/README.md) |
| `location` | [`geoclue`](../src/modules/geoclue/README.md) (50) |
| `media` | [`media`](../src/modules/media/README.md) (50) |
| `network` | [`wifi`](../src/modules/wifi/README.md) (50) |
| `night-light` | [`night-light`](../src/modules/night-light/README.md) (60) |
| `notifications` | [`notifications`](../src/modules/notifications/README.md) (50) |
| `osk` | [`osk`](../src/modules/osk/manifest.json) (100) |
| `portal` | [`xdg`](../src/modules/xdg/manifest.json) (50) |
| `screen-time` | [`screen-time`](../src/modules/screen-time/manifest.json) (55) |
| `session` | [`logind-idle`](../src/modules/logind-idle/README.md) (50) |
| `session-lock` | [`lock`](../src/modules/lock/README.md) |
| `window-thumbs` | [`window-switcher`](../src/modules/window-switcher/README.md) |
