# sauce

A modular desktop suite for Wayland (`wlr-layer-shell`) built with GTK 4, Svelte 5, GJS, and a C11 core.

Run the full desktop (`bar`, `dock`, `control-center`, `dash`, `launcher`, `notifications`, `osd`, `capture`, `wallpaper`, `polkit`, `powermenu`, `window-switcher`), or launch any component standalone (`sauce --only notifications`, `sauce lock`, `sauce greeter`). Node.js is only used at build time; the runtime is `dist/sauce` (C11), GJS, GTK 4, and 9 small native C helpers.

![Themes](docs/themes.png)

![Showcase](docs/showcase.gif)

## Modules

`sauce` ships 63 modules in `src/modules/`, each defined by a local `manifest.json`:

- **16 surfaces & overlays:** `bar`, `dock`, `control-center`, `dash`, `launcher`, `notifications`, `osd`, `capture`, `wallpaper`, `window-switcher`, `keybinds-hud`, `live-activity`, `powermenu`, `polkit`, `lock`, `greeter`
- **29 applets:** `a11y`, `audio`, `audio-input`, `auto-rotate`, `battery`, `bg-apps`, `bluetooth`, `clipboard`, `clock`, `color-picker`, `dark-mode`, `disk`, `displays`, `emoji`, `focus-mode`, `hardware`, `keep-awake`, `keyboard`, `launcher-btn`, `media`, `night-light`, `prayer` (opt-in), `privacy`, `sysmon`, `tray`, `vpn`, `weather`, `wifi`, `workspaces`
- **18 capability providers:** `niri`, `wayland-generic`, `pipewire`, `bluez`, `nm`, `upower`, `mpris`, `brightness`, `gamma`, `calendar`, `clipboard-daemon`, `notifications-daemon`, `logind-idle`, `xdg-portal`, `geoclue`, `tablet-sensors`, `rog-z13`, `standard-linux`

See **[docs/MODULES.md](docs/MODULES.md)** for the full reference of all 63 modules, their capabilities, external tools, native helpers, and IPC methods.

## Compositor Support

- **Niri:** first-class integration via `$NIRI_SOCKET` (`niri` provider) and an optional drop-in at [`compositors/niri/sauce.kdl`](compositors/niri/sauce.kdl). Custom Liquid Glass backdrop shaders and edge-aware popup animations are available in [elweday1/niri](https://github.com/elweday1/niri).
- **Hyprland, Sway, River, COSMIC, Labwc, Wayfire:** supported via `wayland-generic` (`dist/native/wayland` using `ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, and `wl_output` v4).

## Installation

### Arch Linux

```bash
git clone https://github.com/elweday1/sauce.git
cd sauce
makepkg -si
sauce init
systemctl --user enable --now sauce.service sauce-lock.service
```

### From Source

**Build dependencies:** `nodejs`, `npm`, `gcc`, `make`, `pkg-config`, `wayland-protocols`

**Runtime dependencies:** `gjs`, `gtk4`, `gtk4-layer-shell`, `libsoup3`, `wayland`, `libxkbcommon`, `pam`, `libpulse`, `pipewire`, `wireplumber`, `upower`, `networkmanager`, `polkit`, `udisks2`

```bash
git clone https://github.com/elweday1/sauce.git
cd sauce
npm ci
make build

# User install (~/.local/bin/sauce + ~/.config/systemd/user/)
make install

# Or system-wide install (/usr/bin/sauce + /usr/lib/sauce + /usr/lib/systemd/user/)
sudo make PREFIX=/usr install-system

# Write starter ~/.config/shell/settings.json
# Presets: desktop (default), minimal-bar, notifications-only, lock-only
sauce init

# Enable desktop and isolated lockscreen user services
systemctl --user enable --now sauce.service sauce-lock.service
```

## Usage

```bash
# Runtime
sauce                                     # Start desktop suite
sauce --config presets/minimal-bar.json   # Start with a specific config/preset
sauce --only notifications                # Run one module + its required providers only
sauce lock                                # Run isolated ext-session-lock-v1 lockscreen daemon
sauce lock demo                           # Safe non-locking lockscreen preview (Esc to exit)
sauce greeter [demo]                      # Run greetd Wayland greeter (or preview)
sauce --version                           # Print version

# IPC (Unix socket, $XDG_RUNTIME_DIR/shell.sock)
sauce status [--json]                     # Runtime summary
sauce ping                                # Check daemon liveness
sauce list [--json]                       # List active IPC targets and methods
sauce call <target> <method> [args...]    # Invoke a module IPC method
sauce subscribe [topic...]                # Stream NDJSON host events
sauce settings [page[#anchor]]            # Open Settings window

# Modules
sauce module list                         # List loaded modules and capability bindings
sauce module enable|disable|reload <id>   # Toggle or reload modules live
sauce module check <id-or-path>           # Run lint and CSS checks on one module
sauce module setup <id> <action>          # Run a module setup script (e.g. greeter install)
sauce module init <id>                    # Scaffold a user module in ~/.config/shell/modules/
sauce module build <path> [outfile]       # Build a user module and its native C helpers

# Diagnostics, build & service
sauce check [--json]                      # Live or offline system, config, and binary checks
sauce check --all [--live]                # Full gate: system, tsc, eslint, svelte, GTK4 CSS, lint, tests
sauce build [--dev] [--force]             # Incremental bundle + native build
sauce service <start|stop|restart|status|logs>
```

## Architecture

```text
core/          C11 CLI, runtime launcher, manifest reader, IPC client -> dist/sauce
tools/         Manifest-driven build, check, linter, and install scripts
compositors/   Optional compositor configs (niri/sauce.kdl)
presets/       Starter configs (desktop, minimal-bar, notifications-only, lock-only)
systemd/       User units (sauce.service, sauce-lock.service)
src/
├── main.ts            Desktop entrypoint
├── HostApp.svelte     Top-level overlay mount
├── gtk/               Svelte 5 <-> GTK 4 / Wayland / GSK renderer + libwayland_blur.so
├── host/              Host runtime (boot, config, DAG module resolver, CSS, IPC, checker, theme)
├── ui/                Shared GTK 4 components and utilities
├── modules/           All 63 modules (surfaces, applets, capability providers)
└── styles/            OKLCH tokens, primitives, accessibility rules, and glass theme
```

Compiled native helpers live in `dist/native/` (`audio`, `clipboard`, `gamma`, `idle`, `pam`, `pw-privacy`, `tablet-switch`, `thumbs`, `wayland`, plus `libwayland_blur.so`). They are event-driven C11 binaries that communicate over pipes/sockets rather than polling.

The lockscreen (`sauce-lock.service`) runs in a separate process (`dist/lock.js`) on its own restricted socket (`$XDG_RUNTIME_DIR/shell-lock.sock`) exposing only read-only status/check methods and `lock.lock` — never `lock.unlock` or host mutation endpoints.

User themes and custom modules live in `~/.config/shell/themes/` and `~/.config/shell/modules/` without modifying the repository.

Further reading:
- [docs/MODULES.md](docs/MODULES.md) — full module reference (all 63 modules)
- [docs/PHILOSOPHY.md](docs/PHILOSOPHY.md) — architecture and runtime design notes
- [docs/AUDIT_CHECKLIST.md](docs/AUDIT_CHECKLIST.md) — quality and security audit checklist

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
