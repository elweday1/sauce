# Sauce Desktop Roadmap

This document captures the product philosophy, distribution model, parked feature designs, and multi-phase engineering roadmap for **Sauce** (`sauce` — Modular Desktop Suite for Wayland).

---

## Core Philosophy & Explicit Non-Goals

- **100% Standalone, Zero-Coupling Modules**: Every module (`bar`, `dock`, `lock`, `greeter`, `launcher`, `wifi`, `oobe`, etc.) runs independently without depending on sibling modules, and can be enabled, disabled, or replaced via capability contracts and opaque host events.
- **No Monolithic Desktop Daemon Bloat**: Core layers (`src/host/`, `src/HostApp.svelte`, `src/kit/`) stay 100% domain-blind.
- **Explicit Non-Goal — No `xdg-desktop-portal-sauce` Backend**: Sauce deliberately remains a **portal consumer** rather than shipping its own portal implementation daemon. Standard desktop portals (`xdg-desktop-portal-gtk`, `xdg-desktop-portal-gnome`, `xdg-desktop-portal-wlr`) handle file choosing, screencasting, secrets, and inhibit requests without adding monolithic coupling into Sauce.

---

## Distribution, Split Packaging & Module Store Architecture

Sauce splits distribution cleanly at the packaging boundary while keeping the host and store uniform:

| Package / Layer | Install Target | Contents | Purpose |
| :--- | :--- | :--- | :--- |
| **`sauce`** (Host Core) | `/usr/bin/sauce`, `/usr/lib/sauce/`, `/usr/bin/sauce-session`, `/usr/share/wayland-sessions/` | Native C11 CLI/launcher, `ShellHost`, `Kit`, `Settings`, `systemd --user` units, compositor session wrappers | Minimalist module-free host runtime; users install only the modules they want. |
| **`sauce-modules`** (Official Pack) | `/usr/share/sauce/modules/`, `/usr/share/sauce/compositors/` | All built-in official modules (`bar`, `launcher`, `lock`, `wifi`, `niri`, etc.) + precompiled native helpers | Official standalone module pack. |
| **`sauce-desktop`** (Meta-Package) | Depends on `sauce` + `sauce-modules` | Complete batteries-included desktop suite | Single-command install solving the **Wi-Fi / offline first-boot bootstrap trap** (normal users immediately have `wifi`, `bar`, `launcher`, and `oobe` on first boot). |
| **Module Store Registry** | `~/.local/share/sauce/modules/` | Individual official and third-party modules | `sauce module install <id>` + `software-depot` UI. |

### Resolution Order (Uniform Across Core & Store)
1. `~/.config/shell/modules/<id>` — local overrides & hand-dropped `.svelte` / `.ts` modules (always wins).
2. `~/.local/share/sauce/modules/<id>` — store-installed modules and newer user updates.
3. `/usr/share/sauce/modules/<id>` — system-packaged defaults (`sauce-modules`).

### Native C Helpers in Store Modules
- Pure `.ts` / `.svelte` modules distribute directly from the registry as source (compiled lazily on load by `dist/svelte-compiler.js`).
- Store modules with optional `build.native` C helpers rely on `gcc` + `pkg-config` on the target machine and compile cleanly for the local architecture on install (`~/.local/share/sauce/modules/<id>/native/`), keeping store artifacts architecture-independent without shipping per-arch binary matrices.

---

## Parked Design: `window-tamer` Drop-In Module

A standalone, optional module (consuming only the `compositor` capability + emitting `toast` / `activity` events) designed so users never manually babysit junk transient windows across Niri, Hyprland, or Strata:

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
- [ ] **Parked / Next**: `window-tamer` transient window & screen-share absorber module.
- [ ] Touch gestures & ergonomics: long-press-as-right-click across `Kit`, and touch edge/swipe window gestures.

### Phase 2 — One-Command Install, Packaging & Onboarding
- [x] Split `Makefile` targets (`install-core`, `install-modules`, `install-system`), `PKGBUILD` split packages (`sauce`, `sauce-modules`, `sauce-desktop`), RPM spec (`packaging/rpm/sauce.spec`), Debian packaging (`packaging/deb/`), and Nix `flake.nix`.
- [x] Compositor drop-ins for **Niri**, **Hyprland**, and **Strata** plus universal `tools/install.sh` (`--core` / `--full`).
- [x] Standalone removable **60-second OOBE wizard** (`src/modules/oobe/`) for first-run layout preset, live theme style, and compositor config verification.
*(Note: external app palette generation is handled via optional `matugen` integration in `wallpaper`, keeping Sauce free of bespoke theme-sync daemons.)*

### Phase 3 — Ecosystem Tooling & Frozen SDK (Zero Sandboxing Bloat)
- [ ] Semver-locked public SDK (`#host`, `#kit`, `#ui`, `#sys/*`) with generated `.d.ts` declarations and API compatibility gates.
- [ ] Optional remote module registry client integrated into `software-depot` and `sauce module install <name>` with on-install `gcc` native C helper compilation for the local architecture (the user owns their modules — no runtime permission sandbox restrictions).

### Phase 4 — Multi-Instance Scale, Localization & Soak Reliability
- [ ] **Next High-Impact Refactor**: Multi-instance modules (per-monitor bars/docks/wallpapers) and automatic layout profile switching (*Laptop* / *Docked Dual-Monitor* / *Tablet*).
- [ ] HDR + ICC color management (`colord` / `wp-color-management-v1`) in `displays`.
- [ ] Lightweight i18n runtime (`t()`), per-module translation catalogs, and RTL layout mirroring across `Kit`.
- [ ] Automatic `$version` config schema migrations and automated 24-hour sleep/wake/hotplug/hot-reload soak tests.
