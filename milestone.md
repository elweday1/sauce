# Sauce Platform Migration Milestones

> **Temporary Resumability Tracker:** Delete this file once all milestones below are completed and permanent docs in `docs/` are finalized.

## Overview

Goal: Completely decouple `src/modules/*`, `src/settings/*`, `src/kit/*`, and `#host` from GTK4 / GDK / GLib / Gio / Pango / GI so modules are pure Svelte 5 + Web Standards + `#sys/*` + `#ui/*`, with strict compile-time TypeScript safety and real behavioral tests.

---

## Milestone 0 — Native `xdg_popup` Popovers & Niri Preset Support ✅

- [x] Fix native `GtkPopover` (`xdg_popup`) parenting via `resolveXdgTargetParent` so opening bar popovers never shifts trigger buttons (`src/kit/KitPopover.svelte`).
- [x] Remove flaky client-side CSS/alpha popover fade hangs; delegate popup animation cleanly to Wayland compositor.
- [x] Wire optional Niri fork `popup-open` / `popup-close` animation presets (`0ms`, `Fluid`, `Elastic`, `Unfold`, `Bloom`) via `~/.config/niri/shell/popup-animations.kdl`.

---

## Milestone 1 — W3C Renderer Events & Core `#sys/*` Platform Layer ✅

- [x] Add `#sys` and `#sys/*` path aliases in `tsconfig.json` and `src/gtk/build/esbuild-plugin.ts`.
- [x] Add W3C normalized events (`onpointer*`, `oncontextmenu`, `onkeydown/up`, `onwheel`, `onfocus/blur`, `onresize`, capture mode, `WidgetHandle`) in `src/gtk/renderer/w3c-events.ts` + `src/gtk/renderer/events.ts` + strict types in `src/gtk/types/gtk-elements.d.ts` (preserving legacy event fields during migration).
- [x] Implement `#sys/fs`, `#sys/process`, and `#sys/desktop` (`src/sys/*`) with GJS + Node-testable adapters and `AbortSignal` support.
- [x] Write initial platform reference docs (`docs/PLATFORM.md`).
- [x] Write real behavioral tests (`test/sys-platform.test.mjs`) covering `fs`, `process`, `desktop`, and `w3c-events` (plus live GJS adapter verification).

---

## Milestone 2 — Remaining `#sys/*`, `#ui/*`, & Migrate `#kit` ✅

- [x] Build `#sys/dbus` (schema-typed wrapper over `src/gtk/dbus`), `#sys/socket` (Unix sockets), `#sys/storage` (`JsonStore`, `secrets`), `#sys/dialog`, and `desktop.icons.exists`.
- [x] Build `#ui/image` (`ImageHandle`), `#ui/motion` (`onFrame`, `animatePopover`), `#ui/theme`, `#ui/gestures`, `#ui/a11y`, `#ui/surface`, and `CanvasDrawContext.drawText` / `measureText` / `drawImage` (hiding `GdkPixbuf`, `Pango`, `PangoCairo`).
- [x] Migrate `niri-popup-anim.ts`, `KitIcon.svelte`, `KitGauge.svelte`, `KitCanvas.svelte`, and `KitSwitch.svelte` to zero `getGI()` calls.
- [x] Migrate all remaining `src/kit/` files (`KitSlider.svelte`, `KitPopover.svelte`, `KitContextMenu.svelte`, `PopoverHost.svelte`, `anchoring.ts`, `LayerSurface.svelte`, `KitToast.svelte`, `KitTile.svelte`, `KitRow.svelte`, `KitButton.svelte`, `KitInput.svelte`, `KitSparkline.svelte`, `lab/LabWindow.svelte`, `lab/LabDisplayArranger.svelte`, `lab/LabWallpaper.svelte`, `lab/LabBar.svelte`, `lab/lab-state.svelte.ts`, `lab/theme-loader.ts`) to zero `getGI()` and zero `#gtk` (excluding standalone bootstrap `lab/main.ts`).
- [x] Expand `docs/PLATFORM.md` and `test/sys-platform.test.mjs` with `#sys/{dbus,socket,storage}`, `#ui/{image,motion,gestures,surface}`, and the `src/kit/` zero-GTK architecture invariant test.

---

## Milestone 3 — Perfect `#ui` Primitives, Promote `#kit`, Migrate `#host` ✅

### 3a — Polish `#kit`, Promote into `#ui`, Wire Bridge & Migrate `#host/state-store` ✅
- [x] Fix `LabWallpaper.svelte` `LinearGradient` typing and polish `KitTabs.svelte` / `KitSegmented.svelte` with `rovingTabIndex`, WAI-ARIA `tablist`/`radiogroup` roles, and W3C `onclick` events (`0` `svelte-check` errors across `src/kit/`).
- [x] Promote stabilized `#kit` primitives into `#ui` (`src/ui/index.ts`) under semantic names + `Kit*` aliases alongside existing module-compatible `#ui` exports.
- [x] Register `#kit` in `src/gtk/build/esbuild-plugin.ts` and expose `#sys/*`, `#ui/*`, and `#kit` on the host runtime bridge (`src/host/runtime-bridge.ts` + `src/host/boot.ts`).
- [x] Extend `#sys/storage` (`getConfigDir`, `getDataDir`, `getStateDir`, `getCacheDir`, `writeJsonAtomicAsync`) and migrate `src/host/state-store.ts` + `src/host/boot.ts` off `../gtk/storage/index.ts`.
- [x] Add behavioral runtime-bridge + `#host/state-store` tests (`test/sys-platform.test.mjs`) and document promoted primitives in `docs/PLATFORM.md`.

### 3b — Migrate `src/host/native.ts` & Tighten Intrinsic Element Types ✅
- [x] Extend `#sys/fs` (`listDirSync`, `atomic: false` direct-stream writes) and migrate core `src/host/native.ts` helpers (`listDirectoryNames`, `listDirNamesAsync`, `writeTextFileAsync`, `execWithStdin`, `spawnNdjsonDaemon`) onto `#sys/fs` + `#sys/process`, retaining `@deprecated` GI shims until M4 module migration.
- [x] Add explicit WAI-ARIA, `orientation`, `cursor`, `margin-x`/`margin-y`, and signal typings in `src/gtk/types/gtk-elements.d.ts` and strip raw GI-object props (`application`, `display`, `default-widget`, `focus-widget`, `transient-for`, `titlebar`, `gravity`) from `"window"` and `"adw-dialog"` (`[prop: string]: any` retained with `TODO(M4)` for legacy M4 callers).

---

## Milestone 4 — Migrate Modules One-by-One + Replace Legacy Tests 🔄

- [x] **4a**: Migrate `src/modules/keybinds-hud/`, `src/modules/night-light/`, and `src/modules/software-depot/` onto `#sys/*`, `#ui/*`, and Web Standards (`0` `#gtk`/`getGI`/`gi://`), and enforce via `test/modules-platform.test.mjs`.
- [x] **4b**: Migrate `src/modules/audio/` (all 4 files) and `src/modules/bluetooth/` (all 4 files) onto `#sys/{process,dbus,desktop}` + `#ui/*`, extend `#sys/dbus` (`hasDbusBus`, `subscribeDbusSignal`) & `#ui/a11y` (`focusTrap`, `focusOnMount`), and guard in `test/modules-platform.test.mjs`.
- [x] **4c**: Add W3C `fetch`/`Headers`/`Response`/`AbortSignal.any` polyfills (`src/gtk/runtime/polyfills.ts`) and `#sys/desktop` `udev.watch`; migrate `src/modules/geoclue/`, `src/modules/standard-linux/`, `src/modules/rog-z13/`, and `src/modules/hyprland/` onto `#sys/{dbus,fs,process,desktop,socket}` + Web `fetch`/`AbortController`; guard & test in `test/modules-platform.test.mjs`.
- [x] **4d+**: Migrated all remaining `src/modules/*` and `src/settings/*` files (`capture`, `notifications`, `launcher`, `media`, `xdg`, `control-center`, `dash`, `bar`, `lock`, `dock`, `greeter`, `wallpaper`, `window-switcher`, `calendar`, `battery`, `displays`, `niri`, `logind-idle`, `polkit`, `powermenu`, `wifi`, `auto-rotate`, `clipboard-daemon`, `applets/*`, `src/settings/*`) onto `#sys/*` + `#ui/*` + `#host/env` + Web Standards (`0` `#gtk`, `getGI(`, or `gi://` refs across all `.ts` / `.svelte` module and settings files).
- [ ] Cleanup follow-up: remove `@deprecated` GI shims in `src/host/native.ts`.
- [ ] Emit GIR interface props (e.g. `GtkOrientable`) in `tools/gen-types.mjs`, resolve `<label>`/`<button>` HTML attribute collisions, and drop `[prop: string]: any` from `src/gtk/types/gtk-elements.d.ts`.
- [ ] Replace weak structural grep tests with real behavioral unit/integration tests using Node `#sys/*` adapters.
- [x] Enforce CI architecture test (`test/modules-platform.test.mjs`) banning `#gtk`, `gi://*`, and `getGI(` across all `.ts` / `.svelte` files in `src/modules/` and `src/settings/` (extends earlier `src/kit/` guard in `test/sys-platform.test.mjs`).
- [ ] Finalize `docs/` for humans and agents and delete `milestone.md`.

---

## Standard Verification Suite

```bash
npm run typecheck
npm test
node tools/build-kit-lab.mjs
G_DEBUG=fatal-criticals LD_PRELOAD=/lib64/libgtk4-layer-shell.so:${PWD}/dist/native/libwayland_blur.so gjs -m dist/kit-lab.mjs -- --smoke
G_DEBUG=fatal-criticals LD_PRELOAD=/lib64/libgtk4-layer-shell.so:${PWD}/dist/native/libwayland_blur.so gjs -m dist/kit-lab.mjs -- --smoke --window-only
```
