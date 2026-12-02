# Shell Architecture & Design Philosophy

`shell` is a modular, native **GTK 4 + Wayland desktop suite** built on Svelte 5, GJS, and a small modular C core. Every technical decision in this repository flows from six core principles. If a proposed change conflicts with these principles, the change should be redesigned until it fits.

---

## 1. Strict Separation of Concerns

Each layer owns exactly one responsibility and stays out of the others:

| Concern | Owner | Never Put Here |
| --- | --- | --- |
| Window management, layouts, keybinds | The Wayland compositor (Niri, Sway, Hyprland, etc.) | Hardcoded compositor keybinds or tiling logic inside shell UI |
| Visual appearance & theme variants | CSS (`theme { styles-dir "..." }` in `config.kdl`, unified dark/light/HC stylesheet) | Hardcoded build-system CSS paths or duplicated per-variant theme files |
| Composition & runtime behavior | `config.kdl` (what modules run and how they are arranged) | Runtime UI mutations overwriting user config |
| Interactive user state | `$XDG_STATE_HOME/shell/` via `#host/state-store` (tile layouts, pins, DND, prefs) | Hardcoded defaults mixed with user edits |
| Reactive UI structure | Svelte 5 + native GTK 4 widgets | D-Bus polling loops or shell-out business logic inside views |

---

## 2. One Concept Only: Everything Is a Module (100% Opaque Core)

Only **one** domain concept exists in the shell — **modules** (`src/modules/`). There is no plugin SDK layer, no separate provider abstraction, and no separate contracts runtime layer:

- **Total opacity outside modules**: Core (`core/`, `tools/`, `src/host/`, `src/gtk/`, `src/ui/`, `src/main.ts`, `PKGBUILD`) MUST NOT know any module names, capability keys, widget IDs, daemon names, or implementation details. All module IDs, capability keys, event topics, and dependencies are **opaque strings** (`provides: 'compositor'`, `requires: ['compositor']`, `enhances: ['audio']`, `ctx.use<T>('compositor')`).
- **Single-consumer backends live inside their owning module**: If a backend is only used by one module (e.g., PAM/fprintd inside `lock`, UDisks2 inside `disk`, SNI inside `tray`, unified search inside `launcher`), it stays directly inside that module.
- **Shared backends split cleanly into headless peer modules**: If a capability is consumed by more than one module (or has swappable implementations like `niri` vs `wayland-generic`, `rog-z13` vs `standard-linux`, `pipewire`, `bluez`, `nm`, `upower`, `mpris`, `logind-idle`), it lives as a small UI-less peer module directly in `src/modules/<id>/` declaring `provides: '<capability>'`. This guarantees **strictly acyclic dependencies** (enforced both statically by `tools/lint-shell.mjs` and at runtime by `ShellHost`'s 3-color DAG topological sort).
- **Zero forced daemons**: Any module can run completely standalone (`shell --only notifications`, `shell lock`, `shell greeter`). Nothing is imported, probed, or started unless reachable from enabled root modules via `children(config)`, `requires`, or `enhances`.
- **Every module is a self-contained black box (`manifest.json` + behavior code)**:
  - `manifest.json` (`schemas/module-manifest.schema.json`) is the single source of truth for ALL static module data: `id`, `meta`, `provides`/`priority`, structured `requires`/`optional` (`{ capabilities?, binaries?, dbus? }`), and owned `build` artifacts (`{ native?, entry?, setup?, assets? }`).
  - `index.ts` / `index.svelte.ts` exports pure executable behavior (`ModuleBehavior`: `probe`, `start`, `check`, `children`, `ipc`, `surfaces`, `style`) with zero duplicated static metadata.
  - Zero central module registry: `tools/build.mjs` auto-discovers `src/modules/**/manifest.json` into a virtual `#modules/catalog` — adding a module means dropping a folder into `src/modules/` (or `~/.config/shell/modules/`).

---

## 3. Strict Layer Hierarchy (Zero Runtime Cross-Module Imports)

Dependency direction and acyclicity are strictly enforced by `shell check --only shell` (`tools/lint-shell.mjs`):

```text
core/                 Modular native C binary (`dist/shell`): entrypoint, GJS launcher, ~1ms IPC, setup runner
tools/                Incremental manifest-driven dev toolchain (`build`, `check`, `lint-shell`, `install`)
src/
├── gtk/              Layer 0 — Svelte 5 <-> GTK 4.22 / Wayland / GSK / motion / storage (+ `gtk/blur/wayland_blur.c`)
├── host/             Layer 1 — 100% opaque host runtime (`boot`, `config`, `registry`, `css-loader`, `ipc-router`, `checker`, `theme-manager`, `hooks`, `state-store`, `runtime-bridge`)
├── ui/               Shared generic GTK 4 UI kit (`components/` + `lib/`) — zero module knowledge
└── modules/          All modules flat as peers (`<id>/` & `applets/<id>/`): UI modules, containers, overlays, and headless capability modules
```

- **Zero runtime cross-module imports**: Modules never import another module's runtime code or internal store. Cross-module communication uses opaque capability keys (`ctx.provide` / `ctx.use` / `ctx.useOptional`) or opaque host bus events (`ctx.on` / `ctx.emit`), with optional erased `import type` from a module's `types.ts`.
- **Extensible capability APIs over hardcoded integrations**: Shared capabilities expose generic extension registries (for example, `CalendarSource` on `calendar`) so independent modules integrate without ever knowing each other exist.

---

## 4. One Native C Core Binary, Minimal Moving Parts

Operational surface is minimal, fast, and zero-Node at runtime:

- **Single compiled C binary (`core/` → `dist/shell`)**: Handles runtime GJS launching (`LD_PRELOAD` + atomic `0600` fontconfig), dynamic `dist/manifest.json` entry lookup, ~1 ms native Unix-socket IPC (`call`, `list`, `status`, `ping`, `subscribe`), unified `shell check`, zero-Node `module setup` elevation (`sudo`/`pkexec`), systemd shortcuts, and dev delegation to `tools/cli.mjs`.
- **Incremental, manifest-driven dev toolchain (`tools/`)**: Auto-discovers `src/modules/**/manifest.json`, caches `wayland-scanner` protocols and unchanged C objects, compiles both built-in and user module native helpers identically, and emits `dist/manifest.json`.
- **Unified Checker (`shell check`)**: Merges system/daemon/config/binary health (`shell check`) with TypeScript (`tsc`), ESLint 9 + Svelte 5 runes/async linting, `svelte-check`, real GTK 4.22 `Gtk.CssProvider` validation, custom GJS/Security/Opaque-Boundary/Cycle lint (`tools/lint-shell.mjs`), unit tests, and optional live verification (`--live`), plus our reusable Deep Audit skill (`.agents/skills/shell-audit/SKILL.md`).

---

## 5. Native Performance, Industry Standards & Security-by-Default

- **Use the right tool for the job**: Prefer standard Linux/Wayland protocols and tools (`ext-session-lock-v1`, `ext-background-effect-v1`, `ext-data-control-v1`, `ext-idle-notify-v1`, `ext-workspace-v1`, `ext-foreign-toplevel-list-v1`, `libpulse`, `UPower`, `NetworkManager`, `BlueZ`, `fprintd`, `greetd`, XDG Desktop Portal).
- **Zero idle tax**: Event-driven streams, VSync-locked `GdkFrameClock` animations that unregister when settled, and 0 Hz pause when surfaces are hidden or in DPMS sleep.
- **Fail-closed security boundaries**:
  - Protected modules call `ctx.setProtected(true)` to block IPC/config disable & reload while engaged, and isolated entries enforce strict `allowedIpcEndpoints` allowlists.
  - `SO_PEERCRED` peer checks, `Object.hasOwn` IPC lookup, `0700`/`0600` sockets and temp fontconfig, zero `/tmp` secret fallbacks, zero `bash -c` / `eval`, sanitized `LD_PRELOAD`/`FONTCONFIG_FILE`, and root-owned non-writable isolated setup staging with privilege dropping (`runuser`).

---

## 6. Visual Restraint, Progressive Disclosure & Built-In Accessibility

- **Small features shouldn't cast big shadows**: Primary pills, tiles, and popovers show high-signal status and immediate actions; secondary controls and deep telemetry tuck cleanly behind disclosures or subpages.
- **Fluid, honest motion**: Native GTK 4 transitions (`<revealer>`, VSync `add_tick_callback`, critically damped Material 3 curves) with stationary hitboxes so hover/focus states never jitter.
- **Accessible by construction**: Every shared primitive enforces `Gtk.Accessible` roles, keyboard operability, visible focus rings (never `outline: none`), WCAG 2.1 AA/AAA contrast, reduced-motion compliance, RTL awareness, and touch-friendly tablet sizing with gesture cancellation cleanup.
