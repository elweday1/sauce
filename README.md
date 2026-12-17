# sauce

Modular desktop suite for Wayland (`wlr-layer-shell`), built with GTK 4, Svelte 5, GJS, and a small C11 launcher/IPC binary. Zero Node.js or `libastal` at runtime.

![Themes](docs/themes.png)

![Showcase](docs/showcase.gif)

> **Note on Liquid Glass blur & animations:** The refracted glass backdrop blur and edge-aware popup animations shown above come from my **[Niri fork](https://github.com/elweday1/niri)** (custom backdrop surface shaders, popup animations, and `wp_alpha_modifier_v1`). `sauce` works out of the box on stock Niri, Hyprland, Strata, and other `wlr-layer-shell` compositors — without the fork, surfaces simply render with regular GTK 4 styling.

## Philosophy

`sauce` is built to be **partially forked to your liking**, not adopted as an all-or-nothing desktop environment.

Everything under `src/modules/` — surfaces, overlays, applets, and system backends — is an independent folder with its own `manifest.json`, zero-GTK Svelte 5 / TypeScript code (using `#sys/*`, `#ui/*`, and `#kit`), optional native C helper, and documentation. Modules never import each other at runtime; they talk only through opaque capability keys, events, and generic extension registries (such as `window-decorators`).

Take one piece standalone (`sauce --only notifications`, `sauce lock`, `sauce greeter`), delete everything you don't care about, swap a backend (`niri` ↔ `hyprland` ↔ `strata`, `rog-z13` ↔ `standard-linux`), switch between four flagship JSON-first themes (`glass`, `paper`, `ink`, `slate`), or drop live hot-reloading `.svelte` / `.ts` modules into `~/.config/shell/modules/` (or `$SAUCE_MODULES_DIR`).

See **[docs/PHILOSOPHY.md](docs/PHILOSOPHY.md)**, **[docs/PLATFORM.md](docs/PLATFORM.md)**, **[docs/ROADMAP.md](docs/ROADMAP.md)**, and **[CHANGELOG.md](CHANGELOG.md)**.

## Components

`sauce` ships **60 self-contained modules** auto-discovered from `src/modules/**/manifest.json`:

- **18 surfaces & overlays** (`bar`, `capture`, `control-center`, `dash`, `dock`, `greeter`, `keybinds-hud`, `launcher`, `lock`, `notifications`, `oobe`, `osk`, `polkit`, `powermenu`, `software-depot`, `tab-bar`, `wallpaper`, `window-switcher`)
- **21 applets** under `src/modules/applets/` (`a11y`, `audio-input`, `bg-apps`, `clock`, `color-picker`, `dark-mode`, `disk`, `emoji`, `focus-mode`, `hardware`, `keep-awake`, `keyboard`, `launcher-btn`, `notes`, `prayer`, `privacy`, `sysmon`, `tray`, `vpn`, `weather`, `workspaces`)
- **21 system & capability modules** (`audio`, `auto-rotate`, `battery`, `bluetooth`, `browser`, `calendar`, `clipboard-daemon`, `displays`, `geoclue`, `hyprland`, `logind-idle`, `media`, `night-light`, `niri`, `nl-planner`, `rog-z13`, `screen-time`, `standard-linux`, `strata`, `wifi`, `xdg`)

Browse the full index and capability map in **[docs/MODULES.md](docs/MODULES.md)**.

## Install

### Arch Linux

`PKGBUILD` builds split packages: **`sauce`** (host core + CLI + Settings), **`sauce-modules`** (official module pack), and **`sauce-desktop`** (meta-package).

```bash
git clone https://github.com/elweday1/sauce.git && cd sauce
makepkg -si
sauce init
systemctl --user enable --now sauce.service sauce-lock.service
```

### From Source

Requires build tools (`nodejs`, `npm`, `gcc`, `make`, `pkg-config`, `wayland-protocols`) and runtime packages (`gjs`, `gtk4`, `gtk4-layer-shell`, `libsoup3`, `wayland`, `libxkbcommon`, `pam`, `libpulse`, `pipewire`, `wireplumber`, `upower`, `networkmanager`, `polkit`, `udisks2`).

```bash
git clone https://github.com/elweday1/sauce.git && cd sauce
npm ci && make build
make install                # or: sudo make PREFIX=/usr install-system
sauce init                  # presets: desktop, minimal-bar, notifications-only, lock-only
systemctl --user enable --now sauce.service sauce-lock.service
```

For compositor integration, see [`compositors/README.md`](compositors/README.md) (for Niri, include [`compositors/niri/sauce.kdl`](compositors/niri/sauce.kdl) from `~/.config/niri/config.kdl`).

## Quick Commands

```bash
sauce                                       # start desktop suite
sauce --only notifications                  # run a single module standalone
sauce --version                             # print version
sauce lock demo                             # preview lockscreen safely (Esc to exit)
sauce greeter demo                          # preview greetd greeter safely
sauce settings                              # open Settings v2 & Theme Studio
sauce do "set volume to 40%"                # natural-language command execution
sauce call <target> <method> [args]         # call module IPC (~1 ms)
sauce module list|enable|disable|reload     # manage running modules live
sauce module new|add|remove|doctor          # scaffold, install, remove & check drop-in modules
sauce check [--all]                         # run health checks / full verification gate
```

For live zero-toolchain HMR during module development, drop source modules into `~/.config/shell/modules/` or point `SAUCE_MODULES_DIR=/path/to/modules` at a directory tree — edits compile transactionally and hot-reload in place.

Run `sauce help` for the complete CLI.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
