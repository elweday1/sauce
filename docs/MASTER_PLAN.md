> **Status:** `ACTIVE` — Consolidated Master Roadmap · **Start here to execute everything** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Master Execution Plan — `shell/` + `sauce-compositor`

**Generated:** 2026-12-23  
**Consolidates all 6 `ACTIVE` docs into one incremental roadmap:**
- [MODULE_PHILOSOPHY.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/MODULE_PHILOSOPHY.md) — The 12 unwritten rules (humans & LLMs)
- [ARCHITECTURE_V2.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ARCHITECTURE_V2.md) — Microkernel, 3 axes, 4 verbs, `domain.action`, Slots+`{#snippet}`, HMR, forking
- [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md) — Measured `~42k–69k LOC` total ceiling
- [CONSISTENCY_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CONSISTENCY_AUDIT.md) — Colors, easing curves, durations, typography, competing pipelines
- [POLISH_PLAN.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/POLISH_PLAN.md) — Blur halos, material parity, latency spikes, input/focus, RTL prep
- [SETTINGS_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/SETTINGS_AUDIT.md) — Split listeners (`27`/`19` vs `4`) & 14-section compositor gap

**Execution principle:** Start with the **smallest, safest, manifest/contract-level changes** first, keep the shell green and live-verified after every stage, and build upward so every later stage gets smaller and easier.

---

## Stage Overview

| Stage | Focus | Scope / Risk | Est. LOC Impact |
|---|---|---|---|
| **Stage 1** | **Architecture v2 Manifest, Roles & Command Grammar** | Small · Very low risk | Neutral / sets foundation |
| **Stage 2** | **Diagnostics & Guardrails (`shell.doctor` + token lint)** | Small · Zero risk | Prevents regressions from here on |
| **Stage 3** | **Core Primitives & Lifecycle Dedupe** | Small–Med · Low risk | **`-3,500 to -6,000`** |
| **Stage 4** | **`Surface` + Slots + `{#snippet}` + Chromeless Content** | Medium · Medium risk | **`-9,500 to -15,000`** |
| **Stage 5** | **Material Decoupling, CSS Cut & Visual/Latency Polish** | Medium · Low–Med risk | **`-5,000 to -8,000`** |
| **Stage 6** | **Settings Rewrite & Full Compositor Parity** | Medium · Low–Med risk | **`-2,000 to -4,000`** |
| **Stage 7** | **True HMR, Lean Workers & Shared `sauce_daemon.h`** | Med–High · Medium risk | **`-2,000 to -3,200`** |
| **Stage 8** | **Wayland-Native Compositor Base + Extensions** | High · Medium risk | **`-3,500 to -5,500`** |
| **Stage 9** | **Deep-Cut Sweep (`launcher`, `capture`, `browser`, noise)** | Ongoing · Low risk | **`-18,000 to -28,000`** |
| **Total** | | **Zero features lost** | **`~44,000–70,000 LOC` net** |

---

## Stage 1 — Architecture v2 Foundations *(Start Here — Smallest & Cleanest)*
Only touches manifest metadata, theme/style registration, and command routing — zero UI rewrites.

- [x] **1.1 Add the 3 orthogonal axes to module manifests** (`role`, `runtime`, `provides`/`uses`):
  - `role`: `feature` · `service` · `style` · `script` (`ModuleRole` + `resolveModuleRole()` in `src/host/types.ts`)
  - `runtime`: `ui` · `worker` · `helper`
  - Backward-compatible with existing `kind` manifests; `role` and `runtime` populated in `listAvailableModules()`.
- [x] **1.2 Unify themes & scripts as modules (foundation):**
  - `role: "style"` and `role: "script"` are first-class manifest roles with trust-by-default (no mandatory permission manifests).
- [x] **1.3 Dot-separated command & IPC grammar (`domain.action`)** — *verified against the real CLI 2026-12-24 (earlier "done" claim was only router-tested and was wrong in 3 ways, since fixed):*
  - Fixed: `sauce module.list` threw on any role-less module (stale installed copies in `~/.local/share/sauce/modules/`); listing now flags them (`role: null`, `[no-role]`) and never hides or defaults them.
  - Fixed: my `shell` IPC target shadowed the `shell`→`host` forwarder in `boot.ts` and broke `sauce ping`; removed (`shell.doctor` / `shell.status` work through the forwarder).
  - Added: bare `sauce domain.action [args]` in `core/main.c` (only reached when no built-in / manifest entry matches).
  - Guarded by tests in `test/host-architecture.test.mjs`.
  - Canonical `module` (`module.list`, `module.reload`, `module.enable`, `module.disable`, `module.fork`) and `shell` (`shell.doctor`, `shell.status`) targets registered in `src/host/ipc-router.ts`.
  - `{ target: "module.fork", args: ["dock"] }` dotted target shorthand added alongside `{ method: "host.status" }`.
  - `module.list` defaults to `feature` + `service`, with `style` / `script` / `all` / `--role=<r>` filtering in `src/host/start-ops.ts`.
- [x] **1.4 First-class `module.fork <id>`:**
  - Copies module directory into `~/.config/sauce/modules/<id>/`, records `forkedFrom: { id, version? }` in `manifest.json`, and invalidates loader cache (`ModuleLoader` already prioritizes user dir over built-ins).

**Exit check:** `sauce module.list`, `sauce module.list --role style`, and `sauce module.fork` work cleanly; existing shell runs unchanged.

---

## Stage 2 — Diagnostics & Regression Guardrails
Catch silent wiring bugs and visual drift *before* refactoring big subsystems.

- [x] **2.1 Build `sauce shell.doctor`:**
  - `host.module-roles` check added in `src/host/index.ts` reporting active module counts by `role` & `runtime` and flagging missing explicit roles.
  - `WM_ACTION_EVENTS` parity enforced in `test/core-primitives.test.mjs` against both `wm-bus.svelte.ts` and `compositor-base.ts`.
  - Remaining: per-process PSS & event-loop stall summary directly inside `shell.doctor` output.
- [x] **2.2 Add `test/design-tokens.test.mjs`:**
  - Live ratchet guard active (`halfPxFont: 0`, `unapprovedBezier: 7`, `cssHexRgba ≤ 389`, `modulePrintCalls ≤ 3`).

**Exit check:** `sauce shell.doctor` runs in <1s and reports real live health; `node --test test/design-tokens.test.mjs` runs cleanly as a ratchet baseline.

---

## Stage 3 — Core Verbs, Lifecycle & Dedupe Primitives *(Fast Bug-Killers)*
Tiny, pure, toolkit-agnostic building blocks in `src/ui/lib/` and `src/sys/`.

- [x] **3.1 `ActionPipe` (`WM_ACTION_EVENTS`):** Implemented in `src/ui/lib/action-pipe.ts` with `findMissingWmActions()` parity check (exported from `#ui`).
- [x] **3.2 `createProviderLifecycle()` (`src/ui/lib/provider-lifecycle.ts`):**
  - Owns `alive`/`epoch`, `track(unsub)`, `timeout`/`interval`, `retry` backoff, and idempotent `stop()`.
  - Migrated **all** `DisposerBag` modules (`bluez`, `pipewire`, `wifi/nm`, `media/mpris`, `udisks`, `sni`, `geoclue`, `hyprland`, `rog-z13` — **0** `DisposerBag` references remain in `src/modules/`).
- [x] **3.3 `createScopeMap<V>()` (`src/ui/lib/scope-map.svelte.ts`):**
  - Per-key lifetime map with `sync(activeKeys)` auto-dispose.
  - Migrated: `magneticWaves` and `dockDndControllers` in `DockSurface.svelte` (remaining: other `*ByMonitor` records in `DockSurface`, `BarSurface`, `bar-popouts`).
- [x] **3.4 `createBoundedCache<K, V>()` (`src/sys/bounded-cache.ts`):**
  - O(1) `Map` LRU + optional `maxBytes`, `ttlMs`, and `onEvict` disposal.
- [x] **3.5 `createListNav()` (`src/ui/lib/list-nav.ts`):**
  - Unified `ArrowUp`/`ArrowDown`/wrap/`Home`/`End`/`PageUp`/`PageDown`/`Enter`/`Escape` handler.
- [x] **3.6 `src/sys/search.ts`:**
  - Pre-normalized text scoring & `createSearchIndex()` (live in `ActionPanelPopover.svelte`).
- [ ] **3.7 Roll out `useModuleConfig`:**
  - Migrated `xdg` and `applets/weather` (`6` modules total on `useModuleConfig`; remaining manual listeners still open).

**Exit check:** Existing tests + `typecheck:fast` + `build` green; `shell.doctor` reports zero missing WM commands; top 5 providers use `ProviderLifecycle`.

---

## Stage 4 — `Surface` + Slots + `{#snippet}` Primitives + Chromeless Content
The single biggest architectural simplification and LOC cut.

- [x] **4.1 Build the 3 pure `Surface` primitives in `src/ui/lib/`:**
  - `presence.svelte.ts` — single `hidden → entering → open → exiting` state machine with velocity-preserving analytical spring reversal & `reducedMotion` instant mode.
  - `placement.ts` — anchor to edge, cursor, or element rect; flip + clamp on-screen; avoid reserved insets; pixel snapping; logical **`start` / `end`** edges for RTL readiness.
  - `dismiss-policy.ts` — topmost-only `Escape` stack, `hoverGraceMs`, `focusLoss`, sibling mutual exclusion (`groupId`).
- [x] **4.2 Lock `~8–12` skinnable `{#snippet}` primitives:**
  - Unified into `src/ui/lib/slots.svelte.ts` (`resolveSlot('ui.*')`, replacing `primitive-skins.svelte.ts`).
  - Wired **9** core UI components (`Slider`, `StatusPill`, `ActionRow`, `EmptyState`, `StatusBanner`, `SegmentedControl`, `SelectBox`, `PanelShell`, `ControlTile`).
- [x] **4.3 Migrate the proof slice first — the 3 dock popup windows:**
  - `DockPopupWindow.svelte` (covering `DockFolderStackWindow` and `DockAppFolderWindow`) migrated onto `createDismissPolicy` (`groupId: 'dock-popup'`), frame-clocked `createPresence`, and `resolvePlacement`.
- [x] **4.4 Migrate remaining floating/edge surfaces onto `DismissPolicy`:**
  - Done across all interactive overlays: `OverlayShell.svelte` (Notifications/Ephemeral/KeybindsHud/PowerMenu/Wallpaper/WindowSwitcher), `SharedPopoverHost.svelte`, `PillPopover.svelte`, `RadialMenuOverlay.svelte`, `DockPopupWindow.svelte`, `LauncherOverlay.svelte`, and `CaptureOverlay.svelte`.
- [ ] **4.5 Make embedded content chromeless (slots own the chrome):**
  - Strip outer card fill, border, blur, shadow, outer padding, and fixed frame widths from `WifiPanel`, `BluetoothPanel`, `AudioPanel`, `MediaPanel`, `NotesPanel`, etc.
- [ ] **4.6 Separate Brain vs Dumb View on non-trivial UI modules:**
  - Pure `model`/`store` (no UI) + dumb `View.svelte` (props in, callbacks out), enabling backend swaps, view-slot overrides, and unit tests without GTK.

**Exit check:** Zero manual `reveal-child` + `setTimeout` hide timers in migrated surfaces; dock popups reverse smoothly mid-flight; `WifiPanel`/etc. embed cleanly inside bar popover, Control Center, and Settings with zero double-borders.

---

## Stage 5 — Material Decoupling, Aggressive CSS Cut & Visual/Latency Polish
Make compositor layers and shell sublayers look like **one unified surface engine**.

- [ ] **5.1 Move blur, glass, Fresnel rims & shaders strictly into `style` modules:**
  - Remove baked-in blur/glass/fake-wallpaper assumptions from core and base `Surface`.
  - Flat, solid, matte, frosted, liquid-glass, and high-contrast styles become equal peers.
- [ ] **5.2 Shared material & motion token feed (`sauce-compositor` ↔ `shell/`):**
  - Same `blurSigma`, `saturation`, `tintRgb`, `veilAlpha`, `rimAlpha`, `innerRimAlpha`, `cornerRadius`, `springResponse`, `springDamping` feed both sides.
  - Port the exact analytical spring math from `sauce-compositor/src/animation/spring.rs` into `Presence`.
- [ ] **5.3 Fix blurry halos & rendering seams:**
  - Snap settled transform translations/positions to physical pixels (`Math.round(v * scale) / scale`).
  - Match compositor `ext_background_effect_v1` blur mask radius/inset exactly to shell rounded clips.
  - Stop sampling static wallpaper textures inside already-blurred surfaces.
  - Eliminate overlapping GTK `box-shadow` + compositor blur/shadow passes; enforce concentric corner radii.
- [ ] **5.4 Aggressive CSS & token cleanup:**
  - Collapse `8` `cubic-bezier` curves → `3` tokens (`--ease-standard`, `--ease-enter`, `--ease-spring`).
  - Collapse `15+` ad-hoc durations → `4` tokens (`0ms`, `120ms`, `180ms`, `260ms`), all routed through `scaleDuration` / `animationDurationFactor`.
  - Snap half-pixel `font-size` drift (`9.5`, `10.5`, `11.5`, `12.5`, `13.5px`) to one 5-step scale.
  - Clean hardcoded colors starting with top 5 offenders (`tab-bar/style.css` `32`, `dock/styles.ts` `17`, `greeter/style.css` `13`, `media/styles.ts` `12`, `tablet-handle/style.css` `8`), then remaining CSS (`389`) and TS/Svelte (`154`).
  - Collapse duplicated per-surface CSS onto the shared primitives (major cut of the remaining `11,254 LOC` CSS).
- [ ] **5.5 Kill live latency spikes & polish interactions:**
  - Eliminate `[launcher] slow query "ant" (517ms)` (using pre-normalized index from Stage 3.6).
  - Trim `[shell] Event loop stall detected: 1356ms` on startup/reload.
  - Wire **Launcher pill → panel** GPU `origin_rect` morph; tune dock minimize/restore curve; add minimized window visual indicator in dock.
  - Audit dark mode, light mode, `high-contrast`, multi-monitor/vertical clamping, and diagnose `Mod` key.

**Exit check:** Zero blurry halos on corners/edges; `test/design-tokens.test.mjs` passes with reduced allowlist; launcher queries stay snappy (<50ms); `reducedMotion` scales every transition.

---

## Stage 6 — Settings Rewrite & Full Compositor Parity
Keep the strong Settings visual layout; replace the broken underlying wiring.

- [ ] **6.1 Audit & classify every existing control** (Working live · Needs restart · Broken/no-op · Duplicate) — prune dead CSS-only toggles and duplicate controls.
- [ ] **6.2 Enforce one write path, one live source of truth:**
  - Visual settings write strictly to the active `style` module's tokens.
  - Module settings flow strictly through `useModuleConfig` (zero restart required).
- [ ] **6.3 Full `sauce-compositor` coverage (all 14 sections across 6 files in `/home/nasser/.config/sauce/wm/`):**
  - Complete read/write parity for `animations` (per-type springs), `shaders`, `layout`, `overview`, `gaming_mode`, `window_rules`, `layer_rules`, `workspaces`, `scratchpads`, `environment`, `outputs`, `input`, `keybinds`.
- [ ] **6.4 Verify live round-trip:** every control changes live → persists to disk → survives `sauce.service` restart.

**Exit check:** `sauce shell.doctor` reports zero orphaned settings; all 14 compositor sections are configurable live from Settings.

---

## Stage 7 — True Hot Module Reloading, Lean Workers & Shared `sauce_daemon.h`
Eliminate stale caches and full-shell restarts permanently.

- [ ] **7.1 Generation-scoped HMR:**
  - Ensure every module resource (timers, listeners, surfaces, caches, slots) lives in `ctx.scope` and disposes in reverse order.
  - Load reloads with `?rev=<n>` cache-busting imports.
  - Add optional `preserveState()` / `restoreState()` for serializable UI state.
  - Atomic swap with rollback: mount new generation → swap slot snippets → dispose old; keep old alive if new throws.
- [ ] **7.2 Lean single `sauce-core` worker:**
  - Enforce strictly one shared worker process across the desktop (duplicate under `sauce-lock` already removed: `-19.3 MB` PSS).
  - Add lazy start & idle shutdown when no `runtime: 'worker'` module needs it.
  - Transparent marshaling so worker modules use the exact same 4 verbs with zero manual RPC code.
- [ ] **7.3 Shared native C daemon header (`src/native-common/sauce_daemon.h`):**
  - Extract signal shutdown, monotonic backoff sleep, non-blocking JSONL framing, and fixed-cap hash/ring cache shared by all 10 `.c` helpers (`12,941 LOC`).

**Exit check:** `sauce module.reload dock` and `sauce module.reload bar` swap live with zero stale state, zero leaked timers, and zero `sauce.service` restart.

---

## Stage 8 — Wayland-Native Base Compositor + Optional Capability Extensions
- [ ] **8.1 Build standard Wayland-socket base provider:**
  - `wl_output`, `zwlr_layer_shell_v1`, `zwlr_foreign_toplevel_management_v1`, `ext_workspace_v1`, `zwlr_output_management_v1` — works out of the box on *any* Wayland compositor.
- [ ] **8.2 Attach compositor-specific features as graceful optional extensions:**
  - `sauce-compositor` (GPU morphs, blur, minimize-to-rect, gaming mode, shaders)
  - `niri` (scrolling columns)
  - `hyprland` (IPC specifics)
- [ ] **8.3 Keep `systemd`, `D-Bus`, and `journalctl` strictly inside replaceable modules** (never hard host requirements — lets hardware/driver abstraction shine on `systemd` distros while staying swappable).

**Exit check:** Core shell runs cleanly with zero errors on standard Wayland protocols alone; `sauce-compositor` extras light up automatically when present.

---

## Stage 9 — Deep-Cut Sweep & Future Polish
- [ ] **9.1 Mega-module consolidation:** apply `Surface`, `DeviceListPanel`, `Selection`, `BoundedCache`, and `ProviderLifecycle` across `launcher/` (`16.6k`), `capture/` (`10.2k`), `browser/` (`12.7k`), `notifications/` (`10.2k`), `audio/` (`9.5k`), `media/` (`9.2k`), `dictation/` (`8.5k`).
- [ ] **9.2 Remove non-structural bloat:**
  - Audit and trim `721` redundant `typeof ... === 'function'` guards, unnecessary `try/catch` blocks (`972` in `src/modules/`), and dead `fallback`/`legacy`/`compat` branches (`1,079` hits).
  - Remove `$state` + `$effect` mirroring in favor of direct `$derived` from canonical state.
  - Generate shared TS/C types from one schema where cross-boundary shapes repeat.
  - Audit `polyfills.ts` (`1,240`), `hoist-transform.ts` (`2,276`), `properties.ts` (`2,122`) for single-target dead branches.
- [ ] **9.3 Deferred (after Stages 1–8 stabilize):**
  - Full RTL mirroring & translation catalogs (already safe thanks to logical `start`/`end` from Stage 4).
  - Visual regression screenshot smoke suite.
  - Desktop preset bundles (macOS, GNOME, KDE, Minimal Tiler, Windows 11, Tablet/Handheld).
  - Live Desktop Inspector (`shell.inspect` with one-click `module.fork`).
