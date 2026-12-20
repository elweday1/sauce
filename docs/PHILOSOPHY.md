# Architecture & Design Philosophy

`sauce` is a modular, native **GTK 4 + Wayland desktop suite** built on Svelte 5, GJS, and a small modular C11 core. Every technical decision in this repository flows from six core principles. If a proposed change conflicts with these principles, the change should be redesigned until it fits.

---

## 1. Strict Separation of Concerns

Each layer owns exactly one responsibility and stays out of the others:

| Concern | Owner | Never Put Here |
| --- | --- | --- |
| Window management, layouts, keybinds | The Wayland compositor (Niri, Hyprland, etc.) | Hardcoded compositor keybinds or tiling logic inside UI views |
| Visual appearance & theme variants | JSON-first themes (`presets/style/themes/{glass,paper,ink,slate}/theme.json` + `~/.config/shell/themes/`) compiled into CSS tokens | Hardcoded theme names or duplicated per-variant stylesheets inside modules |
| Composition & runtime behavior | `settings.json` (what modules run and how they are arranged) | Runtime UI mutations corrupting user config |
| Interactive user state | `$XDG_STATE_HOME/shell/` via `#host/state-store` (tile layouts, pins, DND, prefs) | Hardcoded defaults mixed with user edits |
| Reactive UI structure | Zero-GTK Svelte 5 components over `#ui/*`, `#kit`, and `#sys/*` | Direct `gi://`, `getGI()`, D-Bus polling loops, or shell-out business logic inside views |

---

## 2. One Concept Only: Everything Is a Module (100% Opaque Core)

Only **one** domain concept exists in `sauce` — **modules** (`src/modules/`). There is no separate plugin runtime or central registry:

- **Total opacity outside modules**: Core (`core/`, `tools/`, `src/host/`, `src/gtk/`, `src/sys/`, `src/ui/`, `src/kit/`, `src/settings/`, `src/main.ts`, `PKGBUILD`) MUST NOT hardcode module names, capability keys, widget IDs, daemon names, or implementation details. All module IDs, capability keys, event topics, and dependencies are **opaque strings** (`provides: 'compositor'`, `requires: ['compositor']`, `enhances: ['audio']`, `ctx.use<T>('compositor')`).
- **Single-consumer backends live inside their owning module**: If a backend is only used by one module (e.g., PAM/fprintd inside `lock`, UDisks2 inside `disk`, SNI inside `tray`, unified search inside `launcher`), it stays directly inside that module.
- **Shared backends expose capabilities cleanly**: Capabilities consumed by multiple modules — or with swappable implementations like `niri` / `hyprland`, `rog-z13` / `standard-linux`, `audio`, `bluetooth`, `wifi`, `battery`, `media`, `browser`, `logind-idle` — live as peer modules directly in `src/modules/<id>/` declaring `provides: '<capability>'`. This guarantees **strictly acyclic dependencies** (enforced both statically by `tools/lint-shell.mjs` and at runtime by `ShellHost`'s 3-color DAG topological sort).
- **Zero forced daemons**: Any module can run completely standalone (`sauce --only notifications`, `sauce lock`, `sauce greeter`). Nothing is imported, probed, or started unless reachable from enabled root modules via `children(config)`, `requires`, or `enhances`.
- **Every module is a self-contained black box (`manifest.json` + behavior code)**:
  - `manifest.json` (`schemas/module-manifest.schema.json`) is the single source of truth for ALL static module data: `id`, `meta`, `provides`/`priority`, structured `requires`/`optional` (`{ capabilities?, binaries?, dbus? }`), and owned `build` artifacts (`{ native?, entry?, setup?, assets? }`).
  - `index.ts` / `index.svelte.ts` exports pure executable behavior (`ModuleBehavior`: `probe`, `start`, `check`, `children`, `ipc`, `surfaces`, `settings`, `style`) with zero duplicated static metadata.
  - Zero central module registry: `tools/build.mjs` auto-discovers `src/modules/**/manifest.json` into a virtual `#modules/catalog`, and the runtime HMR watcher discovers drop-in modules from `$SAUCE_MODULES_DIR` and `~/.config/shell/modules/` (including 1-level grouped subdirectories like `applets/*`) with zero build toolchain required.

---

## 3. Strict Layer Hierarchy (Zero-GTK Modules & Zero Runtime Cross-Module Imports)

Dependency direction, zero-GTK module boundaries, and acyclicity are strictly enforced by `sauce check --only shell` (`tools/lint-shell.mjs`):

```text
core/                 Modular native C11 binary (`dist/sauce`): entrypoint, GJS launcher, ~1ms IPC, setup runner
tools/                Incremental manifest-driven dev toolchain (`build`, `check`, `lint-shell`, `module-cli`, `install`)
src/
├── gtk/              Layer 0 — Private Svelte 5 <-> GTK 4 / Wayland / GSK / motion / blur backend (`wayland_blur.c`)
├── sys/              Layer 0.5 — Stateless OS capabilities (`#sys/*`: fs, process, desktop, dbus, socket, storage, dialog)
├── kit/              Layer 0.5 — Zero-GTK UI primitives (`#kit`) promoted onto `#ui`
├── ui/               Shared generic UI layer (`#ui/*`: components, W3C events, `window-decorators`, motion, image, gestures, a11y)
├── host/             Layer 1 — 100% opaque host runtime (`boot`, `config`, `registry`, `ipc-router`, `theme-compiler`, `runtime-compiler`, `module-watcher`, `runtime-bridge`)
├── settings/         Domain-blind Settings v2 window, semantic search, dependency graph & Theme Studio
└── modules/          All 60 modules flat as peers (`<id>/` & `applets/<id>/`): zero GTK/GI imports
```

- **Zero GTK/GI imports in modules & settings**: `src/modules/*` and `src/settings/*` consume only standard Web/Svelte 5 APIs, `#sys/*`, `#ui/*`, `#kit`, and `#host/*`. See [docs/PLATFORM.md](PLATFORM.md) for the complete platform contract.
- **Zero runtime cross-module imports**: Modules never import another module's runtime code or internal store. Cross-module communication uses opaque capability keys (`ctx.provide` / `ctx.use` / `ctx.useOptional`), opaque host bus events (`ctx.on` / `ctx.emit`), and erased `import type` contracts (`deps.types.ts` / `types.ts`).
- **Extensible registries over hardcoded integrations**: Shared surfaces and capabilities expose generic extension points — for example, `CalendarSource` on `calendar`, `defineSettings` on `#host`, and `window-decorators` on `#ui` (decoupling `dock` and `tab-bar` from `browser`) — so independent modules integrate without ever knowing each other exist.

---

## 4. One Native C Core Binary, Minimal Moving Parts

Operational surface is minimal, fast, and zero-Node at runtime:

- **Single compiled C11 binary (`core/` → `dist/sauce`)**: Handles runtime GJS launching (`LD_PRELOAD` + atomic `0600` fontconfig), dynamic `dist/manifest.json` entry lookup, ~1 ms native Unix-socket IPC (`call`, `list`, `describe`, `status`, `ping`, `subscribe`, `do`, `get`/`set`/`reset`, `ask`), pure-C `sauce --version` and `sauce init`, unified `sauce check`, zero-Node `module setup` elevation (`sudo`/`pkexec`), systemd shortcuts, and dev delegation to `tools/cli.mjs`.
- **Incremental, manifest-driven dev toolchain (`tools/`)**: Auto-discovers `src/modules/**/manifest.json`, caches `wayland-scanner` protocols and unchanged C objects, compiles both built-in and user module native helpers identically, and emits `dist/manifest.json`.
- **Zero-toolchain drop-in HMR**: Userspace modules under `$SAUCE_MODULES_DIR` or `~/.config/shell/modules/` compile transactionally at runtime with atomic `_bridge/` sync, sub-module cache-busting, two-phase atomic `reloadModule` rollback, and automatic disable/fallback on directory deletion.
- **Unified Checker (`sauce check`)**: Merges system/daemon/config/binary health (`sauce check`) with TypeScript (`tsc`), ESLint 9 + Svelte 5 runes/async linting, `svelte-check` (0-warning gate), real GTK 4 `Gtk.CssProvider` validation, custom GJS/Security/Zero-GTK/Opaque-Boundary/Cycle lint (`tools/lint-shell.mjs`), unit tests, and optional live verification (`--live`).

---

## 5. Native Performance, Industry Standards & Security-by-Default

- **Use the right tool for the job**: Prefer standard Linux/Wayland protocols and tools (`ext-session-lock-v1`, `ext-background-effect-v1`, `ext-data-control-v1`, `ext-idle-notify-v1`, `zwp_input_method_v2`, `zwp_virtual_keyboard_v1`, `libpulse`, `UPower`, `NetworkManager`, `BlueZ`, `fprintd`, `greetd`, XDG Desktop Portal).
- **Zero idle tax**: Event-driven streams, VSync-locked `GdkFrameClock` animations that unregister when settled, 0 Hz pause when surfaces are hidden or in DPMS sleep, and leak-free signal teardown on `unmap`/disposal.
- **Fail-closed security boundaries**:
  - Protected modules call `ctx.setProtected(true)` to block IPC/config disable & reload while engaged, and isolated entries enforce strict `allowedIpcEndpoints` allowlists.
  - `SO_PEERCRED` peer checks, `Object.hasOwn` IPC lookup, `0700`/`0600` sockets and temp fontconfig, zero `/tmp` secret fallbacks, zero `bash -c` / `eval`, sanitized `LD_PRELOAD`/`FONTCONFIG_FILE`, and root-owned non-writable isolated setup staging with privilege dropping (`runuser`).

---

## 6. Visual Restraint, Progressive Disclosure & Built-In Accessibility

- **Small features shouldn't cast big shadows**: Primary pills, tiles, and popovers show high-signal status and immediate actions; secondary controls and deep telemetry tuck cleanly behind disclosures or subpages.
- **Fluid, honest motion**: Native GTK 4 transitions (`<revealer>`, VSync `add_tick_callback`, critically damped Material 3 curves) with stationary hitboxes so hover/focus states never jitter.
- **Accessible by construction**: Every shared primitive enforces `Gtk.Accessible` roles, keyboard operability, visible focus rings (never `outline: none`), WCAG 2.1 AA contrast across all four flagship themes (`glass`, `paper`, `ink`, `slate`), high-contrast and reduced-motion compliance, RTL awareness, and touch-friendly tablet sizing with gesture cancellation cleanup.

---

## 7. App-Agnostic Shell — Integration, Not Applications

Sauce is a **desktop shell and system integration layer**, not an application suite. It is deliberately indifferent to which terminal, file manager, editor, browser, AI assistant, messaging/email client, media player, or other app the user chooses.

- **No built-in app layers**: Sauce does not ship app-like replacements or bundled apps — no terminal emulator, file manager, text editor, browser, AI assistant, messaging/chat client, email client, or similar content/account-driven applications.
- **The user pulls what they want**: Applications are installed and chosen by the user independently. Sauce discovers and launches them through standard XDG desktop entries/default applications and integrates via standard protocols, portals, capabilities, and events.
- **Integrate, don't own**: Shell modules expose and consume generic capabilities — notifications, clipboard, media transport (MPRIS), launcher commands, window/compositor state, portals, capture, themes, and app integration bridges. A module may integrate with an app the user already runs (e.g., a browser bridge or a media transport provider), but it must not require Sauce to own or recreate that app.
- **App-specific behavior belongs to app layers**: AI, messaging, email, file management, terminal emulation, and similar application categories are external apps or opt-in third-party modules. They are not official Sauce modules, not core responsibilities, and not part of the shell roadmap.
- **No preferred-app coupling**: Do not hardcode defaults for terminals, file managers, browsers, editors, or messaging/AI clients in core or official modules. Respect user/XDG defaults and let the user choose. Integration points must remain implementation-agnostic and replaceable.
- **Roadmap filter**: Before adding a module, ask: *"Is this a desktop-shell/system capability or integration layer, or is it an application?"* If it needs accounts, content libraries, document editing, chat/AI UX, or an app suite, it belongs outside Sauce's official modules.
