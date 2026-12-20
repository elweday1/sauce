# Sauce Desktop Roadmap

This document captures the current release posture, product philosophy, distribution model, parked feature designs, and multi-phase engineering roadmap for **Sauce** (`sauce` — Modular Desktop Suite for Wayland).

See also [`INDEXER_HOOKS_AUTOMATION.md`](INDEXER_HOOKS_AUTOMATION.md) for the design direction covering ShowMe-backed semantic indexing, hooks improvements, automation workflows, and retirement of `nl-planner`, and [`MEMORY.md`](MEMORY.md) for the local-first desktop memory / work timeline design.

---

## Current Release: Sauce 0.3 (`0.3.0`) — Pre-1.0

**Sauce 0.3 is explicitly NOT 1.0 yet.** The `0.3.x` series establishes the architectural foundation and daily-driver feature set while keeping internal and public module APIs free to evolve before freezing a 1.0 semver contract:

- **Landed in 0.3**:
  - Zero-GTK module platform (`#sys/*`, `#ui/*`, `#kit`, normalized W3C intrinsic events, Cairo PNG compositing).
  - Four JSON-first flagship themes (`glass`, `paper`, `ink`, `slate`) with dynamic OKLCH wallpaper palettes, Theme Studio live previews, and automated WCAG AA verification.
  - Deep browser & PWA integration (`browser` + C11 `browser-bridge`) decoupled from `dock` and `tab-bar` via generic `window-decorators`.
  - Unified Capture overlay (Screenshot + OCR/Lens + Translate + QR + inline 2-toolbar Cairo annotations), Settings v2 (semantic search & unified `defineSettings`), modular 2D Dash grid, `screen-time`, `software-depot`, `oobe`, native Wayland `osk`, and `niri` / `hyprland` backends.
  - Hardened zero-toolchain drop-in HMR (`$SAUCE_MODULES_DIR`, transactional compiler, atomic `_bridge/` sync, two-phase `reloadModule` rollback, auto-disable on module removal, and `sauce module new|add|remove|doctor`).
  - 0-warning TypeScript / `svelte-check` gate, 0 Hz idle hygiene, and leak-free GTK4 controller/drawing-area teardown.
- **Still ahead before 1.0**:
  - Frozen semver-locked SDK (`#host`, `#kit`, `#ui`, `#sys/*`) with generated `.d.ts` packages and API compatibility gates.
  - Remote module store registry client (`sauce module install <name>` + `software-depot` catalog).
  - Multi-instance per-monitor modules & automatic hardware layout profiles (*Laptop* / *Docked* / *Tablet*).
  - HDR + ICC color management, lightweight i18n/RTL catalogs, `$version` config migrations, and automated 24-hour soak testing.

---

## Core Philosophy & Explicit Non-Goals

- **100% Standalone, Zero-Coupling Modules**: Every module (`bar`, `dock`, `lock`, `greeter`, `launcher`, `wifi`, `oobe`, etc.) runs independently without depending on sibling modules, and can be enabled, disabled, or replaced via capability contracts, opaque host events, and generic registries (`window-decorators`, `CalendarSource`).
- **No Monolithic Desktop Daemon Bloat**: Core layers (`src/host/`, `src/HostApp.svelte`, `src/kit/`, `src/ui/`, `src/sys/`) stay 100% domain-blind.
- **Explicit Non-Goal — No `xdg-desktop-portal-sauce` Backend**: Sauce deliberately remains a **portal consumer** rather than shipping its own portal implementation daemon. Standard desktop portals (`xdg-desktop-portal-gtk`, `xdg-desktop-portal-gnome`, `xdg-desktop-portal-wlr`) handle file choosing, screencasting, secrets, and inhibit requests without adding monolithic coupling into Sauce.
- **Explicit Non-Goal — App-Agnostic Shell, No Built-In App Suite**: Sauce does not ship terminals, file managers, editors, browsers, AI assistants, messaging/email clients, or other app layers. Users choose and install the apps they want; Sauce integrates through XDG defaults, portals, capabilities, and events and stays indifferent to which terminal/file manager/AI/messaging app is used. See [`PHILOSOPHY.md`](PHILOSOPHY.md#7-app-agnostic-shell--integration-not-applications).

---

## Distribution, Split Packaging & Module Store Architecture

Sauce splits distribution cleanly at the packaging boundary while keeping the host and store uniform:

| Package / Layer | Install Target | Contents | Purpose |
| :--- | :--- | :--- | :--- |
| **`sauce`** (Host Core) | `/usr/bin/sauce`, `/usr/lib/sauce/`, `/usr/bin/sauce-session`, `/usr/share/wayland-sessions/` | Native C11 CLI/launcher, `ShellHost`, `#sys`/`#ui`/`#kit` SDK, Settings v2, `systemd --user` units, compositor session wrappers | Minimalist module-free host runtime; users install only the modules they want. |
| **`sauce-modules`** (Official Pack) | `/usr/share/sauce/modules/`, `/usr/share/sauce/compositors/` | All official modules (`bar`, `launcher`, `lock`, `wifi`, `niri`, `hyprland`, etc.) + precompiled native helpers | Official standalone module pack. |
| **`sauce-desktop`** (Meta-Package) | Depends on `sauce` + `sauce-modules` | Complete batteries-included desktop suite | Single-command install solving the **Wi-Fi / offline first-boot bootstrap trap** (normal users immediately have `wifi`, `bar`, `launcher`, and `oobe` on first boot). |
| **Userspace / Store Modules** | `~/.local/share/sauce/modules/` | Individual official and third-party modules | Local path/git installs (`sauce module add`) today; remote registry (`sauce module install <id>` + `software-depot`) in Phase 3. |

### Resolution Order (Uniform Across Dev, User & System)

1. `$SAUCE_MODULES_DIR` / `$SHELL_MODULES_DIR` — colon-separated developer override roots (live HMR, including 1-level grouped dirs such as `applets/*`).
2. `~/.config/shell/modules/<id>` — local overrides & hand-dropped `.svelte` / `.ts` modules (always wins over installed packages).
3. `~/.local/share/sauce/modules/<id>` — `sauce module add` / store-installed modules and newer user updates.
4. `/usr/share/sauce/modules/<id>` — system-packaged defaults (`sauce-modules`).

### Native C Helpers in Store Modules

- Pure `.ts` / `.svelte` modules distribute directly as source and compile transactionally on load via `dist/svelte-compiler.js` with zero Node.js dependency.
- Store modules with optional `build.native` C helpers rely on `gcc` + `pkg-config` on the target machine and compile cleanly for the local architecture on install (`~/.local/share/sauce/modules/<id>/native/`), keeping store artifacts architecture-independent without shipping per-arch binary matrices.

---

## Parked Design: `window-tamer` Drop-In Module

A standalone, optional module (consuming only the `compositor` capability + emitting `toast` / `activity` events) designed so users never manually babysit junk transient windows across Niri or Hyprland:

### Three Automatic Classifiers (< 1 ms on `WindowOpenedOrChanged`)

1. **Normal Window**: Untouched, tiled normally.
2. **Ephemeral Utility / Status Popup** (Steam *"Launching…"*, *"Updating…"*, *"Preparing shaders…"*, browser *"X is sharing your screen"* mini-bars, launcher preloaders, small splash dialogs):
   - Never steals focus and never shifts tiled columns.
   - Immediately floated and parked on a scratch/hidden workspace using compositor IPC, while Sauce surfaces a compact live pill/toast (`Steam · Launching… [Show] [×]`).
   - WebRTC/screen-share bars absorb into the bar's live activity/privacy indicator with a 1-click **Pop out** / **Stop** action.
   - Automatically clears when the main app window maps or the popup closes.
3. **Quick Dialog / Tool Window** (file pickers, PiP video, compact auth/confirmation dialogs):
   - Auto-floated and centered over its parent (or corner-pinned for PiP) without disturbing workspace tiling.

### Adaptive Overrides ("Teach It Once")

- Structural heuristics (fixed/tiny footprint, thin horizontal share strip, secondary unfocused window sharing an active `app_id`, progress title keywords) handle ~90% automatically alongside a curated built-in rule table.
- Every absorbed pill includes a single **Keep as window** toggle (and floating dialogs include **Always absorb**) persisted to `~/.config/shell/window-tamer.json`. Disabling `window-tamer` restores stock compositor behavior immediately.

---

## Roadmap Phases

### Phase 1 — Daily-Driver Seamlessness (Zero Compositor Patches)
- [x] Frame-0 opaque backdrop commit + foreground unlock fade on `ext-session-lock-v1` (eliminating Niri's red uninitialized lock frame and unlock flash without patching Niri).
- [x] Silent `greetd` VT handoff (`10-sauce-silent-vt.conf`) and multi-compositor session launcher (`sauce-session`).
- [x] Native Wayland in-house OSK (`src/modules/osk/` using `zwp_input_method_v2` + `zwp_virtual_keyboard_v1`).
- [x] Zero-GTK `#sys/*` / `#ui/*` / `#kit` platform, 4 flagship JSON-first themes, Browser/PWA + `window-decorators`, Unified Capture Cairo annotations, Settings v2, and hardened `$SAUCE_MODULES_DIR` HMR *(Sauce 0.3)*.
- [ ] **Parked / Next**: `window-tamer` transient window & screen-share absorber module.
- [ ] Touch gestures & ergonomics: long-press-as-right-click across `Kit`, and touch edge/swipe window gestures.

### Phase 2 — One-Command Install, Packaging & Onboarding
- [x] Split `Makefile` targets (`install-core`, `install-modules`, `install-system`), `PKGBUILD` split packages (`sauce`, `sauce-modules`, `sauce-desktop`), RPM spec (`packaging/rpm/sauce.spec`), Debian packaging (`packaging/deb/`), and Nix `flake.nix`.
- [x] Compositor drop-ins for **Niri** and **Hyprland** plus universal `tools/install.sh` (`--core` / `--full`).
- [x] Standalone removable **60-second OOBE wizard** (`src/modules/oobe/`) for first-run layout preset, live theme style, and compositor config verification.
*(Note: external app palette generation is handled via optional `matugen` integration in `wallpaper`, keeping Sauce free of bespoke theme-sync daemons.)*

### Phase 3 — Ecosystem Tooling & Frozen 1.0 SDK (Zero Sandboxing Bloat)
- [x] Local drop-in module CLI (`sauce module new`, `add`, `remove`, `doctor`) and transactional zero-toolchain HMR.
- [ ] Semver-locked public 1.0 SDK (`#host`, `#kit`, `#ui`, `#sys/*`) with generated `.d.ts` declarations and API compatibility gates.
- [ ] Optional remote module registry client integrated into `software-depot` and `sauce module install <name>` with on-install `gcc` native C helper compilation for the local architecture (the user owns their modules — no runtime permission sandbox restrictions).

### Phase 4 — Multi-Instance Scale, Localization & Soak Reliability
- [ ] **Next High-Impact Refactor**: Multi-instance modules (per-monitor bars/docks/wallpapers) and automatic layout profile switching (*Laptop* / *Docked Dual-Monitor* / *Tablet*).
- [ ] HDR + ICC color management (`colord` / `wp-color-management-v1`) in `displays`.
- [ ] Lightweight i18n runtime (`t()`), per-module translation catalogs, and RTL layout mirroring across `Kit`.
- [ ] Automatic `$version` config schema migrations and automated 24-hour sleep/wake/hotplug/hot-reload soak tests.
