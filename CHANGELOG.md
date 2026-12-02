# Changelog

All notable changes to **`sauce`** are documented in this file.

## [Unreleased]

### Added
- Rebranded public CLI, systemd user services, and Linux packaging to **`sauce`** (Modular Desktop Suite for Wayland).
- Pure-C `sauce --version` / `-V` and zero-Node `sauce init [--preset ...]` first-run scaffolder.
- Canonical `Makefile` `PREFIX`/`DESTDIR` `install-system` and `uninstall-system` targets shared by `PKGBUILD` (`sauce-git`) and multi-distro installs.
- Automated `.github/workflows/release.yml` workflow publishing versioned release tarballs and `SHA256SUMS` on `v*` tags.
- `LICENSE` (MIT) and `THIRD_PARTY_LICENSES.md` (Apache-2.0 Material Symbols attribution).
- Decoupled per-module `deps.types.ts` contracts, shared `#host/native` & `#gtk` HTTP runtimes, and multi-compositor `compositors/` drop-in layout.

### Changed
- Removed redundant `shell-` prefix from private `dist/native/` helpers (`audio`, `clipboard`, `gamma`, `idle`, `pam`, `pw-privacy`, `tablet-switch`, `thumbs`, `wayland`).
- Removed hardcoded personal launcher extension defaults (`@nasser/web:search`) and made optional modules (`prayer`) opt-in in `presets/desktop.json`.

## [0.2.0] - 2026-12-02

### Added
- 100% opaque manifest-first modular architecture (63 peer modules, acyclic DAG resolution, zero central registry).
- Single compiled C11 core binary (`core/`) with ~1 ms Unix-socket IPC, dynamic `dist/manifest.json` entry discovery, and zero Node.js at runtime.
- Hardware `wp_alpha_modifier_v1` synchronized backdrop glass fading in `libwayland_blur.so` + VSync modal transitions.
- Automated real-GJS SpiderMonkey + GTK 4 smoke test suite (`test/gjs-smoke.test.mjs`) and Arch Linux CI pipeline.
- Expanded unified launcher workflows (unit/CSS/epoch conversions, workspace jumping, window actions, clipboard pin/delete, command palette).
- Full WCAG AA/AAA dark, light, high-contrast, reduced-motion, and tablet mode parity across all overlays and Settings.
