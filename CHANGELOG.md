# Changelog

All notable changes to **`sauce`** are documented in this file.

## [0.3.0] - 2026-12-17

Sauce 0.3 is a major architectural and feature milestone — introducing a zero-GTK module platform (`#sys/*`, `#ui/*`, `#kit`), four JSON-first flagship themes, deep browser/PWA integration, unified capture with inline Cairo annotations, Settings v2, and hardened zero-toolchain module HMR — while keeping the SDK pre-1.0 as ecosystem APIs settle.

### Added

- **Zero-GTK Platform Layer (`#sys/*`, `#ui/*`, `#kit`)**:
  - Added stateless OS capability adapters under `#sys/*` (`fs`, `process`, `desktop`, `dbus`, `socket`, `storage`, `dialog`, `types`) with `AbortSignal` support and native Node.js test parity.
  - Added `#ui/*` (`image`, `motion`, `canvas-text`, `theme`, `gestures`, `a11y`, `surface`) and promoted `#kit` primitives with normalized W3C intrinsic events (`onclick`, `oncontextmenu`, `onpointer*`, `onkeydown`, capture phase) and Cairo PNG compositing.
  - Migrated all built-in modules and Settings off direct GTK/GJS/GI imports (`0` GTK imports in modules) and added the `KitLab` interactive component workbench (`npm run lab:kit`).
- **Four Flagship JSON-First Themes & Theme Studio**:
  - Introduced a JSON-first theme compiler shipping four distinct flagship themes (`glass`, `paper`, `ink`, `slate`) with full dark and light mode parity.
  - Added dynamic OKLCH wallpaper palette extraction, manifest-driven live preview cards in Theme Studio, and automated WCAG AA contrast verification across all flagship themes.
- **Browser & PWA Integration + Generic Window Decorators**:
  - Added the `browser` module with a native C11 `browser-bridge` helper and companion WebExtension for live per-tab media, downloads, privacy origins, tab chrome, omnibox search, and PWA/web-app bridges (web app manifest, share-target, protocol handlers, wake-lock, and web notifications).
  - Introduced the generic reactive `window-decorators` registry (`#ui`) decoupling `dock` and `tab-bar` from browser internals so any module can enrich compositor windows with icons, theme tints, badges, audio indicators, and context menu actions.
- **Unified Capture Overlay**:
  - Combined Screenshot, Screen Recorder, and Scan (OCR/Lens toggle, Translate language picker, QR decoding, and entity actions) into a single overlay with inline 2-toolbar Cairo annotations and direct PNG export.
- **Settings v2**:
  - Rebuilt Settings with fuzzy and semantic search, synonym expansion, related-page suggestions, live module/dependency graph updates, and unified per-module/applet settings registration (`defineSettings`).
- **Hardened Zero-Toolchain HMR & Drop-In Module CLI**:
  - Hardened the zero-toolchain runtime Svelte/TypeScript compiler with transactional compilation, atomic `_bridge/` runtime cache sync and auto-invalidation, and sub-module cache-busting (`?v=...`) across multi-file hot reloads.
  - Added colon-separated `$SAUCE_MODULES_DIR` (and `$SHELL_MODULES_DIR`) override roots, 1-level grouped module discovery (such as `applets/*`), deferred root watching, two-phase atomic `reloadModule` with rollback, and automatic module disable/fallback when a watched module directory is removed.
  - Added `sauce module new`, `add`, `remove`, and `doctor` CLI commands for scaffolding, installing, removing, and diagnosing userspace drop-in modules.
- **New Modules, Compositors & Desktop Features**:
  - Added `tab-bar` (window-hugging column tab bars with drag-and-drop), `screen-time` (local per-app and per-website digital wellbeing), `software-depot` (DNF5, Flatpak, and fwupd updates + Flathub discovery), `oobe` (60-second removable first-run wizard), `osk` (native Wayland `zwp_input_method_v2` + virtual keyboard), `hyprland` and `strata` compositor providers, `nl-planner`, and `notes`.
  - Upgraded `dash` with a free integer 2D modular grid, world clocks, weather, and simplified Today/subview header.
  - Added PipeWire/MPRIS 1-to-1 browser audio stream correlation and separated audio output/input controls with an on-demand microphone level meter.
- **Branding, Packaging & Release Automation**:
  - Rebranded the public CLI (`sauce`), systemd user services (`sauce.service`, `sauce-lock.service`), compositor drop-ins (`compositors/{niri,hyprland,strata}/`), and Linux packaging (`PKGBUILD` split packages `sauce`, `sauce-modules`, `sauce-desktop`, RPM/Deb/Nix, and `Makefile` `install-core` / `install-modules` / `install-system`) to **`sauce`**.
  - Added pure-C `sauce --version` / `-V`, zero-Node `sauce init [--preset ...]`, `.github/workflows/release.yml`, `LICENSE` (MIT), and `THIRD_PARTY_LICENSES.md`.

### Changed

- Consolidated split daemon/applet pairs (`audio`, `auto-rotate`, `battery`, `bluetooth`, `displays`, `media`, `night-light`, `notifications`, `wifi`, `xdg`) into 60 self-contained peer modules with decoupled `deps.types.ts` contracts.
- Stripped unused `libastal` integration, legacy widget aliases, and redundant `shell-` prefixes from private `dist/native/` helpers (`audio`, `clipboard`, `gamma`, `idle`, `pam`, `pw-privacy`, `tablet-switch`, `thumbs`).
- Removed hardcoded personal launcher extension defaults (`@nasser/web:search`) and made optional modules (`prayer`) opt-in in `presets/desktop.json`.
- Cleaned up built-in host/events/settings IPC action metadata, CLI help parity, and decoupled brittle unit tests across platform, WCAG AA, 2D DnD/resize, capture annotations, browser bridge, and drop-in HMR suites.

### Fixed

- Fixed GTK4 crossing-controller use-after-free SIGSEGV (`gtk_widget_mnemonic_activate`) by deferring controller removal via `safeRemoveController()` (`GLib.idle_add`).
- Fixed `GtkDrawingArea` GC-sweep `notify` signal leaks by disconnecting palette/ancestor listeners on `unmap` and widget disposal instead of relying on non-window GTK3 `destroy` signals.
- Eliminated idle timer churn across panels and modules to maintain 0 Hz idle behavior when surfaces are closed or inactive.
- Kept Niri `colors.kdl` and `sauce.kdl` compatible with stock upstream Niri and isolated the `lock` daemon from Notifications D-Bus with safe `demo` preview mode.
- Cleared all TypeScript and `svelte-check` warnings across `src/` for a 0-warning verification gate.

## [0.2.0] - 2026-12-02

### Added
- 100% opaque manifest-first modular architecture (63 peer modules, acyclic DAG resolution, zero central registry).
- Single compiled C11 core binary (`core/`) with ~1 ms Unix-socket IPC, dynamic `dist/manifest.json` entry discovery, and zero Node.js at runtime.
- Hardware `wp_alpha_modifier_v1` synchronized backdrop glass fading in `libwayland_blur.so` + VSync modal transitions.
- Automated real-GJS SpiderMonkey + GTK 4 smoke test suite (`test/gjs-smoke.test.mjs`) and Arch Linux CI pipeline.
- Expanded unified launcher workflows (unit/CSS/epoch conversions, workspace jumping, window actions, clipboard pin/delete, command palette).
- Full WCAG AA/AAA dark, light, high-contrast, reduced-motion, and tablet mode parity across all overlays and Settings.
