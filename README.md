# shell

A native GTK4 + Wayland desktop shell built with **Svelte 5** on [`svelte-gjs`](../svelte-gjs).

Code-first, CSS-driven, zero settings-GUI bloat — every theme is pure GTK4 CSS hot-swapped live with zero restarts.

![just css.](docs/themes.png)

![Shell Showcase](docs/showcase.gif)

---

## Highlights

- **Pure CSS Theming** — One parameterized `base.css` + tiny (~25–140 line) theme skins (`glass`, `monolith`, `paper`, `phosphor`, `aurora`). Drop any `.css` file into `~/.config/shell/themes/` and it auto-discovers and hot-reloads instantly.
- **Direct Native IPC** — Speaks directly to `$NIRI_SOCKET` over Unix domain sockets (event stream + actions), uses native `libsoup 3.0` for HTTP, and compiles tiny C helpers for `ext-idle-notify-v1`, `zwlr_gamma_control_manager_v1`, PAM (`libpam`), and a ~1.5ms `shell-ipc` CLI.
- **Spring-Physics Control Center** — Drag-and-drop reordering & live tile resizing (`1/8` to `8/8` spans), unified Display & brightness tile, Wi-Fi / Bluetooth / VPN / Disk subpages, and a **Per-App Volume Mixer** (`pactl` sink-inputs + output routing).
- **Typed Hook / Event Bus** — React to `fullscreen`, `resume`, `suspend`, `theme-changed`, `monitor-hotplug`, `lock`, and `unlock` events via built-in hooks (e.g., automatic quiet mode during fullscreen, post-sleep re-sync) or `on "<event>" { run ... }` rules in `config.kdl`.
- **Laptop & Hardware Polish** — UPower battery telemetry & history sparkline, power profiles, auto-detected `z13ctl` hardware panel (APU temp, fan RPM, TDP, 80%↔100% charge cap), and atomic `ext-session-lock-v1` + `systemd-logind` lockscreen with `fprintd` fingerprint support.
- **Rich Top Bar** — Niri Workspace Dock, Cover-as-UI media pill with live synced karaoke lyrics & visualizer, Dash (`Home`, `Calendar`, `Media`, `Walls`), Prayer times, Weather, System Tray (`StatusNotifierWatcher` + `dbusmenu`), System Monitor, Notification Center (grouped + inline reply), and Privacy indicator.

---

## Quick Start

### Build & Install

```bash
npm install
./scripts/install.sh
systemctl --user restart shell.service
```

Include `~/.config/niri/shell/shell.kdl` in `~/.config/niri/config.kdl` for Niri blur rules and keybinds.

### Arch Linux

```bash
makepkg -si
systemctl --user enable --now shell.service
```

---

## Configuration (`~/.config/shell/config.kdl`)

Minimal, human-readable KDL — everything has sane defaults so an empty config works out of the box:

```kdl
theme {
    style "glass"          // glass | monolith | paper | phosphor | aurora | <custom>
    // accent "#8ab4f8"
    // font "Inter"
    // font-size 13
    // radius 16
}

bar {
    height 34
    margins 6
}

on "fullscreen" {
    // Runs whenever fullscreen state changes ($SHELL_EVENT, $SHELL_ACTIVE, $SHELL_APP_ID)
    run "notify-send" "Fullscreen" "$SHELL_ACTIVE"
}

on "theme-changed" {
    run "my-terminal-sync" "$SHELL_STYLE"
}
```

### Custom CSS Themes

Export the current starter stylesheet and tweak it live:

```bash
shell-ipc call theme export my-theme
$EDITOR ~/.config/shell/themes/my-theme.css
shell-ipc call theme style my-theme
```

Every save hot-reloads in place.

---

## IPC Reference (`shell-ipc`)

```bash
shell-ipc list                              # List all IPC targets
shell-ipc status                            # Live runtime status JSON
shell-ipc call theme style paper            # Live-switch CSS skin
shell-ipc call theme export custom          # Export starter skin to ~/.config/shell/themes/
shell-ipc call hooks list                   # Inspect registered & config.kdl hooks
shell-ipc call control-center toggle        # Toggle Control Center
shell-ipc call dash toggle wallpaper        # Open Dash to Wallpapers tab
shell-ipc call notifications toggle         # Toggle Notification Center
shell-ipc call audio increment 5            # Adjust volume + OSD
shell-ipc call brightness increment 5       # Adjust backlight + OSD
shell-ipc call lock demo                    # Safe Esc-dismissible lockscreen preview
shell-ipc call lock lock                    # Real ext-session-lock-v1 lock
```
