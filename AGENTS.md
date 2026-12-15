# Sauce Shell — Agent Architecture & Coupling Guide

Think about **coupling** before writing or modifying any file. Every change should minimize direct dependencies across layers, modules, compositors, and themes.

## Core Rule: Minimize Coupling First

Before introducing an import, hardcoded name, path, or behavioral check, ask:
1. **Can this be driven by data/assets?** Visual style, colors, radii, blur, typography, motion feel, and compositor shaders belong in theme packs (`presets/style/themes/<id>/theme.json` + `assets/`) rather than hardcoded in code.
2. **Can this communicate via contracts or events?** Modules must talk through `ctx.use()` capabilities and retained/async `ctx.on()` / `ctx.emit()` event-bus topics (`service:*`, `compositor:*`, `wm:*`, `host:*`) instead of importing each other.
3. **Is this leaking platform or compositor assumptions?** UI components, Settings panes, and modules must never know whether the host runs GTK4, Niri, Hyprland, or Sway, or whether Liquid Glass vs Matte/Flat material is active.

## Strict 3-Layer Boundaries

- **Layer 0 (`src/sys/*`, `src/ui/*`, `src/kit/*`, `src/gtk/*`)**
  - Only `src/gtk/*`, `src/sys/*`, `src/ui/*`, and `src/host/env.ts` may touch GI / GTK (`#gtk`, `getGI(`, `gi://`).
  - `src/gtk/*` owns runtime polyfills, GTK/Gsk/LayerShell bindings, animations, and compositor blur (`libwayland_blur.so`).
  - `src/sys/*` exposes OS/FS/Process/D-Bus/Socket/Desktop primitives with swappable test adapters.
  - `src/ui/*` and `src/kit/*` expose reusable GTK-free (W3C event / semantic `--shell-*` token) UI components.

- **Layer 1 (`src/host/*`)**
  - Owns manifest-first module loading, `CapabilityRegistry`, `HostEventBus`, `HostThemeManager`, `theme-compiler.ts`, `SettingsRegistry`, and `HostIpcRouter`.
  - **Never** import anything from `src/modules/*` or `src/settings/*`.

- **Layer 2 (`src/modules/*`, `src/settings/*`)**
  - **Zero-GTK invariant:** Zero imports of `#gtk`, `getGI(`, or `gi://` in any `.ts` or `.svelte` file in `src/modules/` or `src/settings/` (enforced by `test/modules-platform.test.mjs`).
  - **Zero cross-module coupling:** Never import another module's internals (`src/modules/<a>/*` from `src/modules/<b>/*`). Depend only on shared capabilities (`ctx.use()`) or opaque bus events.

## Compositor Independence

- Zero direct Niri/Hyprland/Sway runtime calls (`niri`, `NIRI_SOCKET`, `hyprctl`, `.kdl` codecs) outside their owning `src/modules/<compositor>/` module (enforced by `test/audit-and-dashboard.test.mjs`).
- Settings pages, `bar`, `launcher`, `dock`, and `lock`/`greeter` consume strictly generic `compositor:*` and `wm:*` topics or `CompositorContract`.
- Compositor shader animations (`popup-open`, `popup-close`, etc.) must not hardcode theme/preset names or asset filenames in compositor modules; read asset paths from theme metadata (`assets['popup-open-shader']`, etc.) or dynamically discover shader packs on disk.

## Theme-as-Data & Surface Fidelity

- **No hardcoded aesthetics in surfaces:** Lockscreen, Greeter (`AuthScreen.svelte`), Settings (`SettingsWindow.svelte`), Bar, Dock, and Popovers must honor active compiled `--shell-*` tokens and `desktopStyle.getToken(...)` (`material.finish`, `material.blur.enabled`, `material.opacity`, `stroke.width`, `shape.radius`, `motion.feel`).
- Do **not** draw glass refraction or frosted backdrop effects when `material.finish !== 'glass'` or `material.blur.enabled === false`.
- Translucent surfaces (Settings windows, overlays, popovers) must derive alpha/sheen/blur cleanly from the active theme axes (`axes.material.opaque`, `axes.material.opacity`, `axes.material.blur.enabled`) so `glass` looks glass and opaque themes stay solid.
- All flagship themes (`presets/style/themes/<id>/theme.json`) must pass WCAG 2.1 AA (`>= 4.5:1`) in both dark and light modes (`test/wcag-contrast.test.mjs`), and never suppress focus outlines (`outline: none`).

## Required Verification After Edits

Run from repository root:
1. `rg -n "(from '#gtk['\"/]|getGI\(|gi://)" src/modules/ src/settings/ --glob '*.ts' --glob '*.svelte'` (must be 0 matches)
2. `npm run typecheck` (0 errors)
3. `./node_modules/.bin/svelte-check --tsconfig ./tsconfig.json --threshold error` (0 errors)
4. `./node_modules/.bin/eslint src/modules src/settings src/sys src/ui src/host src/gtk test` (0 errors)
5. `npm test` (all tests pass, 0 failures)
6. `npm run build`

## Companion Rules

- Themability invariants (no hardcoded glass/colors/radii): [.agents/rules/themability.md](.agents/rules/themability.md)
- Performance & resource lifecycle invariants: [.agents/rules/performance.md](.agents/rules/performance.md)
