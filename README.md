# shell

A modular, native **GTK 4 + Wayland desktop suite** built with **Svelte 5**, **GJS**, and a small modular **C core** — unified around a single opaque concept (**modules**) with zero Node.js required at runtime.

Use **any single module standalone** (e.g., `shell --only notifications`, `shell lock`, `shell greeter` — zero hidden background daemons, zero D-Bus turf wars), or compose them via `config.kdl` into a cohesive desktop.

Read the guiding principles in **[docs/PHILOSOPHY.md](docs/PHILOSOPHY.md)** and the audit checklist in **[docs/AUDIT_CHECKLIST.md](docs/AUDIT_CHECKLIST.md)**.

![just css.](docs/themes.png)

![Shell Showcase](docs/showcase.gif)

---

## Architecture (Opaque 1-Concept Module Design)

```text
core/                # Modular native C core (main, launch, ipc, manifest, setup, json, common) -> dist/shell
tools/               # Incremental manifest-driven dev toolchain (build, check, lint-shell, install, cli)
presets/             # desktop.json, minimal-bar.json, notifications-only.json, lock-only.json
src/
├── main.ts          # ~20-line opaque desktop entrypoint
├── HostApp.svelte   # Opaque overlay surface host
├── gtk/             # Layer 0: Svelte 5 <-> GTK 4.22 / Wayland / GSK / motion / storage + gtk/blur/wayland_blur.c
├── host/            # Layer 1: 100% opaque host runtime (boot, config, acyclic DAG registry, css, ipc, checker, theme, hooks, state-store)
├── ui/              # Generic accessible GTK 4 primitives (`components/`) & shared UI libs (`lib/`)
├── modules/         # All modules as peers: UI surfaces, containers, applets & headless capability modules (`<id>/manifest.json`)
└── styles/          # OKLCH WCAG 2.1 AA/AAA tokens, primitives, a11y rules & unified Glass stylesheet (dark/light/HC)
```

---

## Highlights

- **Single Native C Binary (`dist/shell`)** — Zero bash wrappers, zero Node at runtime. Handles GJS runtime launch (`LD_PRELOAD` + atomic `0600` fontconfig), dynamic `dist/manifest.json` entry discovery, ~1 ms Unix-socket IPC (`--timeout`, `--socket`, `--json`, `--raw`, TTY pretty output), zero-Node `module setup` elevation (`sudo`/`pkexec`), systemd controls, and dev delegation to `tools/cli.mjs`.
- **One Concept Only: Everything Is a Module** — Single-consumer backends live inside their owning module (`lock`, `launcher`, `disk`, `tray`). Shared or swappable backends (`niri`, `wayland-generic`, `pipewire`, `bluez`, `nm`, `upower`, `mpris`, `logind-idle`, `rog-z13`, `standard-linux`, etc.) are headless peer modules directly in `src/modules/<id>/` declaring `provides: '<capability>'`. One unified acyclic DAG resolves dependencies cleanly and rejects circular dependencies both statically and at runtime.
- **100% Black-Box Manifest-First Modules** — Every module declares all static metadata, structured dependencies (`requires` / `optional` `{ capabilities, binaries, dbus }`), and owned `build` artifacts (`native`, `entry`, `setup`, `assets`) in a local `manifest.json` (`schemas/module-manifest.schema.json`), while `index.ts` exports only executable `ModuleBehavior`. Zero central module list (`#modules/catalog` is generated virtually at build time). Core knows zero module names.
- **Unified Quality & Health Checker (`shell check`)** — Combines live/offline system, config, security & active-module binary health with TypeScript (`tsc`), ESLint 9 + Svelte 5 runes/async linting, `svelte-check`, real GTK 4.22 `Gtk.CssProvider` validation, custom GJS/Security/Opaque-Boundary/Cycle enforcement (`tools/lint-shell.mjs`), and unit tests.
- **Git-Friendly User Extensions** — Drop custom themes or modules (UI or headless capability modules, including their own `manifest.json` native C helpers!) into `~/.config/shell/{themes,modules}/` and compile via `shell module build <path>`.

---

## Quick Start

### Build, Check & Install

```bash
npm install
npm run build                    # Incremental manifest-driven build -> dist/shell + bundles + native helpers
./dist/shell check --all         # System + TS + ESLint/Svelte 5 + svelte-check + GTK4 CSS + opaque/cycle lint + tests
./dist/shell install --no-build  # Symlinks ~/.local/bin/shell -> dist/shell + systemd unit + presets
```

### Unified `shell` Commands

```bash
# Runtime (dynamic manifest entries)
shell                                          # Launch desktop shell (default)
shell --config presets/minimal-bar.json        # Minimal bar only
shell --only notifications                     # Standalone notification daemon (0 unrelated modules)
shell <entry> [demo]                           # Run any manifest-declared isolated entry (e.g. lock, greeter)

# Native C IPC (~1 ms)
shell status [--json]                          # Live runtime status
shell ping                                     # Ping running shell daemon
shell list [--json]                            # List active IPC targets & methods
shell subscribe [topic...]                     # Stream real-time NDJSON host events
shell call <target> <method> [args...]         # Invoke any module IPC method

# Unified Checker (Health + Lint + Types + Tests)
shell check [--json]                           # Live or offline system, security, config & active binary health
shell check --all [--live]                     # Full quality & health gate
shell check --only ts,eslint,svelte,css,shell  # Run selected check stages
shell module check <id-or-path>                # Scoped lint & CSS check on any module (UI or headless)

# Modules & Service
shell module list                              # List active modules & provided capabilities
shell module enable|disable|reload <id>        # Hot-swap modules live via IPC
shell module build <path> [outfile]            # Compile a user module (+ any manifest native C helper)
shell module setup [id] [action] [args...]     # Run a module's self-contained setup hook (auto sudo/pkexec)
shell build [--dev] [--force] [--from-config]  # Incremental build
shell restart | shell logs [-f]                # Systemd user service helpers
```
