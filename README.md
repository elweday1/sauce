# sauce

Modular desktop components for Wayland (`wlr-layer-shell`), built with GTK 4, Svelte 5, GJS, and a small C11 launcher/IPC binary. No Node.js or `libastal` at runtime.

![Themes](docs/themes.png)

![Showcase](docs/showcase.gif)

> **Note on Liquid Glass blur & animations:** The refracted glass backdrop blur and edge-aware popup animations shown above come from my **[Niri fork](https://github.com/elweday1/niri)** (custom backdrop surface shaders, popup animations, and `wp_alpha_modifier_v1`). `sauce` works out of the box on stock Niri and other `wlr-layer-shell` compositors (Hyprland, Sway, River, COSMIC, Labwc, Wayfire) — without the fork, surfaces simply render with regular GTK 4 styling.

## Philosophy

`sauce` is built to be **partially forked to your liking**, not adopted as an all-or-nothing desktop environment.

Everything under `src/modules/` — panels, overlays, applets, and system backends — is an independent folder with its own `manifest.json`, code, optional native C helper, and `README.md`. Modules never import each other at runtime; they talk only through opaque capability keys and events. Take one piece standalone (`sauce --only notifications`, `sauce lock`, `sauce greeter`), delete everything you don't care about, swap a backend (`niri` ↔ `wayland-generic`, `rog-z13` ↔ `standard-linux`), or drop your own modules and themes into `~/.config/shell/{modules,themes}/`.

See **[docs/PHILOSOPHY.md](docs/PHILOSOPHY.md)** for the full architecture rules.

## Components

Every component is documented individually in its own `src/modules/<name>/README.md`:

- **16 surfaces & overlays** (`bar`, `dock`, `control-center`, `dash`, `launcher`, `notifications`, `osd`, `capture`, `wallpaper`, `window-switcher`, `keybinds-hud`, `live-activity`, `powermenu`, `polkit`, `lock`, `greeter`)
- **29 applets** under `src/modules/applets/`
- **18 swappable capability providers** (`niri`, `wayland-generic`, `pipewire`, `nm`, `bluez`, `upower`, `mpris`, `logind-idle`, etc.)

Browse the full index in **[docs/MODULES.md](docs/MODULES.md)**.

## Install

### Arch Linux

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

For Niri, include [`compositors/niri/sauce.kdl`](compositors/niri/sauce.kdl) from `~/.config/niri/config.kdl`.

## Quick Commands

```bash
sauce                                 # start desktop suite
sauce --only notifications            # run a single module standalone
sauce lock demo                       # preview lockscreen safely (Esc to exit)
sauce greeter demo                    # preview greetd greeter safely
sauce settings                        # open settings
sauce call <target> <method> [args]   # call module IPC (~1 ms)
sauce module list|enable|disable|init # manage or scaffold modules
sauce check [--all]                   # run health checks / full verification
```

Run `sauce help` for the complete CLI.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
