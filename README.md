# sauce

**Modular Desktop Suite for Wayland** — *you bring the compositor; `sauce` brings the desktop.*

Built natively on **GTK 4**, **Svelte 5**, **GJS**, and a small modular **C11 core** — unified around a single opaque concept (**modules**) with **zero Node.js required at runtime** and **0% idle CPU**.

Use **any single module standalone** (`sauce --only notifications`, `sauce lock`, `sauce greeter` — zero hidden background daemons, zero D-Bus turf wars), or compose them via `~/.config/shell/settings.json` into a cohesive desktop on Niri, Hyprland, Sway, River, or any `wlr-layer-shell` compositor.

Read the guiding principles in **[docs/PHILOSOPHY.md](docs/PHILOSOPHY.md)** and the audit checklist in **[docs/AUDIT_CHECKLIST.md](docs/AUDIT_CHECKLIST.md)**.

![just css.](docs/themes.png)

![Showcase](docs/showcase.gif)

---

## Architecture (Opaque 1-Concept Module Design)

```text
core/                # Modular native C11 core (main, launch, ipc, manifest, setup, json, common) -> dist/sauce
tools/               # Incremental manifest-driven dev toolchain (build, check, lint-shell, install, cli)
compositors/         # Optional compositor drop-ins (niri/sauce.kdl, ...)
presets/             # desktop.json, minimal-bar.json, notifications-only.json, lock-only.json
src/
├── main.ts          # ~20-line opaque desktop entrypoint
├── HostApp.svelte   # Opaque overlay surface host
├── gtk/             # Layer 0: Svelte 5 <-> GTK 4.22 / Wayland / GSK / motion / http / storage + wayland_blur.c
├── host/            # Layer 1: 100% opaque host runtime (boot, config, acyclic DAG registry, css, ipc, checker, theme, native)
├── ui/              # Generic accessible GTK 4 primitives (`components/`) & shared UI libs (`lib/`)
├── modules/         # All 63 modules as peers: UI surfaces, containers, applets & headless capability modules
└── styles/          # OKLCH WCAG 2.1 AA/AAA tokens, primitives, a11y rules & unified Glass stylesheet (dark/light/HC)
```

---

## Highlights

- **Single Native C11 Binary (`dist/sauce`)** — Zero bash wrappers, zero Node at runtime. Handles GJS runtime launch (`LD_PRELOAD` + atomic `0600` fontconfig), dynamic `dist/manifest.json` entry discovery, ~1 ms Unix-socket IPC (`--timeout`, `--socket`, `--json`, `--raw`, TTY pretty output), pure-C `sauce init`, zero-Node `module setup` elevation (`sudo`/`pkexec`), systemd controls, and dev delegation.
- **One Concept Only: Everything Is a Module** — Single-consumer backends live inside their owning module (`lock`, `launcher`, `disk`, `tray`). Shared or swappable backends (`niri`, `wayland-generic`, `pipewire`, `bluez`, `nm`, `upower`, `mpris`, `logind-idle`, `rog-z13`, `standard-linux`, etc.) are headless peer modules directly in `src/modules/<id>/` declaring `provides: '<capability>'`. One unified acyclic DAG resolves dependencies cleanly and rejects cycles both statically and at runtime.
- **100% Black-Box Manifest-First Modules** — Every module declares all static metadata, structured dependencies (`requires` / `optional` `{ capabilities, binaries, dbus }`), and owned `build` artifacts (`native`, `entry`, `setup`, `assets`) in a local `manifest.json` (`schemas/module-manifest.schema.json`), while `index.ts` exports only executable `ModuleBehavior`. Zero central module registry.
- **Zero-Idle-CPU Native Helpers** — 9 tiny C11 helpers in `dist/native/` (`audio`, `clipboard`, `gamma`, `idle`, `pam`, `pw-privacy`, `tablet-switch`, `thumbs`, `wayland`) plus `libwayland_blur.so` (`ext-background-effect-v1` + `wp_alpha_modifier_v1`).
- **Unified Quality & Health Checker (`sauce check`)** — Combines live/offline system, config, security & active-module binary health with TypeScript (`tsc`), ESLint 9 + Svelte 5 runes/async linting, `svelte-check`, real GTK 4.22 `Gtk.CssProvider` validation, custom GJS/Security/Opaque-Boundary/Cycle enforcement (`tools/lint-shell.mjs`), and unit + real-GJS smoke tests.
- **Git-Friendly User Extensions** — Drop custom themes or modules (including their own `manifest.json` native C helpers) into `~/.config/shell/{themes,modules}/` and compile via `sauce module build <path>`.

---

## Installation

### Arch Linux (PKGBUILD / AUR)

```bash
git clone https://github.com/elweday1/sauce.git
cd sauce
makepkg -si
sauce init
systemctl --user enable --now sauce.service sauce-lock.service
```

### From Source (Any Linux Distro)

Requires build tools (`nodejs`, `npm`, `gcc`, `make`, `pkg-config`, `wayland-protocols`) and runtime libraries (`gjs`, `gtk4`, `gtk4-layer-shell`, `libsoup3`, `wayland`, `libxkbcommon`, `pam`, `libpulse`, `pipewire`, `wireplumber`, `upower`, `networkmanager`, `polkit`, `udisks2`).

```bash
git clone https://github.com/elweday1/sauce.git
cd sauce
npm ci
make build

# User install (~/.local/bin/sauce + user systemd units):
make install

# OR system-wide install (/usr/bin/sauce + /usr/lib/sauce + /usr/lib/systemd/user):
sudo make PREFIX=/usr install-system

# Write starter settings.json (desktop | minimal-bar | notifications-only | lock-only):
sauce init
```

Optional Niri integration: include `compositors/niri/sauce.kdl` in `~/.config/niri/config.kdl` (for optional custom Liquid Glass shaders and edge-aware popup animations, see [elweday1/niri](https://github.com/elweday1/niri)).

---

## Unified `sauce` Commands

```bash
# Runtime & First-Run Setup
sauce                                          # Launch desktop suite (default)
sauce init [--preset minimal-bar]              # Write starter settings.json
sauce --version                                # Print version
sauce --config presets/minimal-bar.json        # Minimal bar only
sauce --only notifications                     # Standalone notification daemon (0 unrelated modules)
sauce <entry> [demo]                           # Run any manifest-declared isolated entry (e.g. lock, greeter)

# Native C11 IPC (~1 ms)
sauce status [--json]                          # Live runtime status
sauce ping                                     # Ping running daemon
sauce list [--json]                            # List active IPC targets & methods
sauce subscribe [topic...]                     # Stream real-time NDJSON host events
sauce call <target> <method> [args...]         # Invoke any module IPC method
sauce settings [page[#anchor]]                 # Open Settings window

# Unified Checker (Health + Lint + Types + Tests)
sauce check [--json]                           # Live or offline system, security, config & active binary health
sauce check --all [--live]                     # Full quality & health gate
sauce check --only ts,eslint,svelte,css,shell  # Run selected check stages
sauce module check <id-or-path>                # Scoped lint & CSS check on any module

# Modules & Service
sauce module list                              # List active modules & provided capabilities
sauce module enable|disable|reload <id>        # Hot-swap modules live via IPC
sauce module init <id>                         # Scaffold a custom user module
sauce module build <path> [outfile]            # Compile a user module (+ any manifest native C helper)
sauce module setup [id] [action] [args...]     # Run a module's self-contained setup hook (auto sudo/pkexec)
sauce build [--dev] [--force] [--from-config]  # Incremental build
sauce restart | sauce logs [-f]                # Systemd user service helpers
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
