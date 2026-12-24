> **Status:** `ACTIVE` — Blueprint · Part of the **2026-12 Polish & Dedupe Track** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Structural Deduplication Audit — `shell/`

**Generated:** 2026-12-23  
**Scope:** `/home/nasser/.gemini/antigravity/scratch/shell/src/` (TS/Svelte/JS/MJS + native C helpers)  
**Companion doc:** [CORE_ABSTRACTIONS.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CORE_ABSTRACTIONS.md)

This audit focuses on **structural / semantic duplication** — places where modules look different on the surface because they evolved separately, yet solve the **exact same underlying problem** with different timers, flags, math, and edge-case bugs.

---

## 1. Baseline Measurements

| Layer | LOC | Notes |
|---|---|---|
| `src/modules/` | `163,202` | ~410 TS/Svelte files + `12,941` LOC native C helpers (10 `.c` files) |
| `src/gtk/` | `30,305` | GTK4/Gsk rendering, motion (`1,569` LOC in `gtk/motion/index.ts`), widgets |
| `src/host/` | `25,340` | Module loader, settings, worker host, IPC |
| `src/ui/` | `24,118` | Shared contracts & primitives (`edge-reveal`, `modal-transition`, `surface`, `wm-bus`) |
| `src/sys/` | `6,868` | Pure system utilities |
| **Total (`src/`)** | **`~249,833`** | Small helpers (`clamp`, `debounce`, `formatTime`) are already well-deduped |

> **Key takeaway:** Low-level helper duplication is low. Almost all real bloat and subtle interaction bugs live in **10 repeated architectural patterns**.

---

## 2. Executive Summary & Estimates

| # | Structural Cluster | Est. Net LOC Saved | Effort | Risk | Primary Bug Class Fixed |
|---|---|---|---|---|---|
| 1 | **`Presence` + `Placement` + `DismissPolicy` (`SurfaceHost`)** | `2,800–4,500` | High | Medium | Mid-flight animation jumps, leaked unmount timers, wrong popup clamp/position |
| 2 | **Native C Daemon Boilerplate (`src/modules/*/native/*.c`)** | `1,800–3,000` | Medium | Medium | Reconnect loops, fd/buffer leaks, inconsistent framing & error handling |
| 3 | **`ScopeMap<K, V>` (Per-Monitor & Per-Item Lifetimes)** | `900–1,500` | Low–Med | Low | Stale monitor entries, leaked hover timers after unplug/reload |
| 4 | **`ProviderLifecycle` (`#started` / start / stop / reconnect)** | `1,400–2,400` | Medium | Low–Med | Post-stop async writes, duplicate subscriptions, uncancelled retries |
| 5 | **`ContextMenu` Trigger & Anchor Wiring** | `800–1,400` | Low | Low | Stuck menus, inconsistent outside-click / Escape dismissal, duplicate IDs |
| 6 | **`ActionPipe` (`WM_ACTIONS` Single-Source Bus)** | `400–700` | Low | Low | Silent missing-method no-ops (e.g. today's `minimizeWindow` bug) |
| 7 | **`Selection` (Keyboard Cursor / Roving Focus Nav)** | `500–900` | Low | Low | Broken wrap-around, stale `selectedIndex`, inconsistent `Escape` handling |
| 8 | **`BoundedCache` / TTL / LRU Eviction** | `400–800` | Low | Low | Unbounded growth, cliff wipes, stale cached entries |
| 9 | **`useModuleConfig` Adoption + `types.ts` Cleanup** | `800–1,400` | Med | Low | Config key drift (`camelCase` vs `kebab-case`), redundant contract types |
| 10 | **Search / Score / Filter Pipeline** | `300–600` | Low | Low | Inconsistent ranking, duplicated normalization/diacritic handling |
| | **Core Structural Subtotal (Clusters 1–10)** | **`~10,100–17,200 LOC`** | | | **Eliminates whole classes of timing, lifecycle, and contract bugs** |
| | **Deep-Cut Path (Section 6 below)** | **`~35,000–52,000 LOC`** | | | **Collapses full module shells, compositor overlap & core layers** |

*(Estimates are realistic net reductions after adding the shared primitives, not gross deletions.)*

---

## 3. Detailed Audit by Structural Cluster

### Cluster 1: `Presence` + `Placement` + `DismissPolicy` (`SurfaceHost`)
**What it means:** "A transient surface is absent, entering, settled, or exiting (reversible mid-flight with velocity), positioned relative to an edge or anchor rect inside screen bounds, and stays alive only while the user intends to interact with it."

**Evidence in codebase:**
- **26 `<window>` layer-shell sites across 17 files:**
  - `src/modules/dock/DockSurface.svelte` (2, `2,165` LOC), `DockPopupWindow.svelte` (`232` LOC), `DockFolderStackWindow.svelte` (`653` LOC), `DockAppFolderWindow.svelte` (`617` LOC)
  - `src/modules/bar/BarSurface.svelte` (3, `1,058` LOC), `SharedPopoverHost.svelte` (`949` LOC), `bar-popouts.svelte.ts` (`406` LOC)
  - `src/modules/notifications/EphemeralSurfaces.svelte` (3, `1,315` LOC), `NotificationsOverlay.svelte` (`901` LOC)
  - `src/modules/corner-deck/CornerDeckSurface.svelte` (3, `548` LOC)
  - `src/modules/launcher/LauncherOverlay.svelte` (2, `2,542` LOC)
  - `src/modules/radial-menu/RadialMenuOverlay.svelte` (`647` LOC), `src/modules/osk/OskOverlay.svelte` (`709` LOC)
  - `src/modules/capture/CaptureOverlay.svelte` (`2,962` LOC), `CaptureRecordingPill.svelte`, `CapturePinWindow.svelte`, `CaptureCountdownPill.svelte`
  - `src/modules/wallpaper/WallpaperBackdrop.svelte`, `OverviewBackdrop.svelte`
- **4+ overlapping animation/reveal layers (~4,106 LOC in shared libs alone):**
  - [gtk/motion/index.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/gtk/motion/index.ts) — `1,569` LOC (`animatePopover`, springs, Gsk transforms)
  - [ui/lib/surface.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/surface.ts) — `754` LOC
  - [ui/lib/edge-reveal.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/edge-reveal.svelte.ts) — `717` LOC
  - [ui/lib/modal-transition.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/modal-transition.ts) — `636` LOC
  - [ui/lib/motion.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/motion.ts) (`225` LOC) + [ui/lib/surface-hooks.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/surface-hooks.svelte.ts) (`205` LOC)
- **Manual glue repeated per surface:**
  - `44` `reveal-child` bindings, `57` `edgeReveal` references, `20` `animatePopover` calls, `5` `createModalTransition` calls
  - Hide/unmount `setTimeout` timers: `DockSurface.svelte` (9), `NotificationsOverlay.svelte` (4), `ControlCenterPanel.svelte` (4), `RadialMenuOverlay.svelte` (3), `SharedPopoverHost.svelte` (3)
  - Separate `margin-top/bottom/left/right` math: `OskOverlay.svelte` (12), `LauncherOverlay.svelte` (9), `DockSurface.svelte` (8), `CornerDeckSurface.svelte` (6), `BarSurface.svelte` (5), `DockPopupWindow.svelte` (4), `WindowSwitcherOverlay.svelte` (4), `NotificationsOverlay.svelte` (4)

**How to dedupe cleanly:**
1. Split into 3 tiny pure modules under `src/ui/lib/`:
   - `presence.svelte.ts`: single `phase: 'hidden' | 'entering' | 'open' | 'exiting'` state machine with velocity-preserving spring reversal and automatic unmount gating (replaces `isOpen` + `isClosing` + `setTimeout` + `reveal-child`).
   - `placement.ts`: pure rect solver `{ edge | anchorRect, viewport, avoidInsets, clampMargin } -> { anchor, margins, originRect }` (uses [platform-ui.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/platform-ui.ts) `measureBounds`).
   - `dismiss-policy.ts`: `{ outsideClick, escape, hoverGraceMs, focusLoss, groupId }` (handles mutual exclusion between sibling popovers automatically).
2. Optional pluggable motion backend: `'gsk-spring' | 'compositor-morph' | 'instant'`.
3. **First proof slice:** migrate the 3 dock popup windows (`DockPopupWindow`, `DockFolderStackWindow`, `DockAppFolderWindow`) first, then `SharedPopoverHost`, `CornerDeckSurface`, `NotificationsOverlay`, `LauncherOverlay`.

**Est. LOC saved:** `2,800–4,500`  
**Bugs fixed:** Popover in↔out jumps, stuck/orphaned popovers after pointer leave, leaked `setTimeout` callbacks firing after unmount, off-screen popup clipping on secondary/vertical monitors.

---

### Cluster 2: Native C Daemon Boilerplate (`src/modules/*/native/*.c`)
**What it means:** "Stay connected to a system socket/API, retry with backoff on disconnect, frame messages cleanly over a Unix socket or stdout JSONL, and shut down on signal."

**Evidence in codebase (`12,941` LOC across 10 files):**
- `audio/native/shell_pw_privacy.c` (`3,515` LOC) — 19 retry/backoff hits, 8 cache/TTL hits
- `window-switcher/native/shell_thumbs.c` (`2,139` LOC) — 28 cache/TTL hits, 11 cleanup hits
- `clipboard-daemon/native/shell_clipboard.c` (`1,690` LOC) — 37 cache/TTL hits
- `dictation/native/shell_dictation.c` (`1,530` LOC) — 5 retry/backoff hits
- `browser/native/shell_browser_bridge.c` (`1,353` LOC) — 25 cache/TTL hits
- `night-light/native/shell_gamma.c` (`786` LOC) — 20 retry/backoff hits, 18 cache/TTL hits
- `osk/native/shell_osk.c` (`700` LOC)
- `lock/native/shell_pam.c` (`415` LOC)
- `auto-rotate/native/shell_tablet_switch.c` (`407` LOC)
- `logind-idle/native/shell_idle.c` (`406` LOC)

**How to dedupe cleanly:**
Extract a single header-only/tiny shared C helper (e.g. `src/native-common/sauce_daemon.h`):
- Signal handling (`SIGINT`/`SIGTERM` clean exit flag)
- Monotonic clock + exponential backoff sleep helper
- Non-blocking JSONL / length-prefixed write + bounded read loop
- Simple fixed-cap hash/ring cache helpers

**Est. LOC saved:** `1,800–3,000`  
**Bugs fixed:** Busy-loop reconnect storms, partial-write truncation, inconsistent shutdown cleanup across daemons.

---

### Cluster 3: `ScopeMap<K, V>` (Per-Monitor & Per-Item Lifetimes)
**What it means:** "State, timers, widget refs, and listeners exist strictly while key `K` (e.g., monitor name, window id, app key) exists — and dispose automatically when `K` disappears."

**Evidence in codebase (`~326` `ByMonitor`/`monitorKey` hits alone):**
- `src/modules/dock/DockSurface.svelte` — `143` hits
- `src/modules/bar/BarSurface.svelte` — `90` hits
- `src/modules/bar/bar-popouts.svelte.ts` — `56` hits
- `src/modules/bar/index.ts` — `21` hits
- `src/modules/bar/SharedPopoverHost.svelte` — `8` hits
- `src/modules/dock/dock-store.svelte.ts` — `4` hits
- `src/modules/applets/hardware/HardwarePill.svelte` — `3` hits

**How to dedupe cleanly:**
Create `src/ui/lib/scope-map.svelte.ts`:
- `createScopeMap<V>(factory: (key: string, scope: DisposeScope) => V)`
- `.sync(activeKeys: readonly string[])` automatically creates missing entries and disposes removed ones (timers, event listeners, cached rects).

**Est. LOC saved:** `900–1,500`  
**Bugs fixed:** Memory leaks and stale timers on monitor hot-plug/unplug, `undefined` lookups after output changes.

---

### Cluster 4: `ProviderLifecycle` (`#started` / Start / Stop / Reconnect / Disposal)
**What it means:** "An async system provider starts idempotently, tracks owned subscriptions/timers, cancels in-flight work on `stop()`, ignores late async completions after stop, and retries with backoff."

**Evidence in codebase:**
- Heavy `#started` guard repetition:
  - `logind-idle/index.svelte.ts` (`46` hits), `displays/brightness-provider.svelte.ts` (`35`), `geoclue/index.svelte.ts` (`27`), `auto-rotate/sensors-provider.svelte.ts` (`27`), `media/mpris-provider.svelte.ts` (`26`), `browser/provider.svelte.ts` (`26`), `battery/upower-provider.svelte.ts` (`26`), `wifi/nm-provider.svelte.ts` (`25`), `applets/tray/sni.svelte.ts` (`22`), `bluetooth/bluez-provider.svelte.ts` (`21`), `notifications/daemon-provider.svelte.ts` (`20`), `lock/pam-fprint.svelte.ts` (`18`), `clipboard-daemon/index.svelte.ts` (`18`), `calendar/index.svelte.ts` (`17`), `screen-time/provider.svelte.ts` (`16`).
- Heavy manual `unsubs` / `disposers` / `cleanup` arrays:
  - `lock/controller.svelte.ts` (`24`), `launcher/runtime/extension-host.mjs` (`16`), `clipboard-daemon/index.svelte.ts` (`14`), `xdg/portal-provider.svelte.ts` (`11`), `wifi/nm-provider.svelte.ts` (`11`), `notifications/daemon-provider.svelte.ts` (`11`), `night-light/index.svelte.ts` (`11`), `launcher/controller.svelte.ts` (`10`), `bluetooth/bluez-provider.svelte.ts` (`10`), `audio/pipewire-provider.svelte.ts` (`10`).
- Retry/backoff logic repeated in:
  - `lock/controller.svelte.ts` (`21`), `polkit/polkit-agent.svelte.ts` (`13`), `sauce-compositor/ipc.ts` (`8`), `lock/pam-fprint.svelte.ts` (`8`), `browser/provider.svelte.ts` (`6`).

**How to dedupe cleanly:**
Create `src/ui/lib/provider-lifecycle.ts`:
- `const life = createProviderLifecycle()` with:
  - `life.alive` / `life.epoch` (automatically invalidates stale `await` continuations after `stop()` or restart)
  - `life.track(unsub)` / `life.timeout(fn, ms)` / `life.interval(fn, ms)`
  - `life.retry(fn, { baseMs, maxMs, factor })` (single backoff engine, cancelled automatically on `stop()`)
  - `life.stop()` (idempotent full teardown in reverse order)

**Est. LOC saved:** `1,400–2,400`  
**Bugs fixed:** Race conditions during module hot-reload / suspend-resume, duplicate D-Bus listeners after reconnect, zombie retry timers.

---

### Cluster 5: `ContextMenu` Trigger & Anchor Wiring
**What it means:** "Right-clicking (or pressing menu key on) an item opens a single shared menu anchored to that item with outside-click / Escape dismissal."

**Evidence in codebase:**
- `WindowSwitcherOverlay.svelte` (`13` hits), `WifiPanel.svelte` (`12`), `DockSurface.svelte` (`11`), `ClockPill.svelte` (`11`), `LauncherBtnPill.svelte` (`10`), `WifiPill.svelte` (`9`), `MediaPill.svelte` (`9`), `WorkspacesPill.svelte` (`9`), `BarSurface.svelte` (`8`), `EmojiPanel.svelte` (`8`), `NotificationsPanel.svelte` (`7`).

**How to dedupe cleanly:**
Provide one `useContextMenu(getItems, opts?)` helper (backed by Cluster 1's `DismissPolicy` + `Placement`) and optionally a single shared menu host per monitor. Each pill/row drops its own `menuOpen`, `menuAnchor`, `menuItems`, and outside-click cleanup.

**Est. LOC saved:** `800–1,400`  
**Bugs fixed:** Two menus open at once, menus stuck open when parent widget re-renders/unmounts, duplicate item IDs.

---

### Cluster 6: `ActionPipe` (`WM_ACTIONS` Single-Source Bus)
**What it means:** "Declare a compositor action once; the caller proxy, `wm:*` event bus emitter, bridge listener, and TypeScript contract all derive from that single declaration."

**Evidence in codebase:**
- Compositor providers total `3,210` LOC across:
  - [sauce-compositor/index.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/modules/sauce-compositor/index.svelte.ts) (`1,202` LOC)
  - [hyprland/index.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/modules/hyprland/index.svelte.ts) (`1,433` LOC)
  - [niri/index.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/modules/niri/index.svelte.ts) (`575` LOC)
- **Real bug already hit today (2026-12-23):** Adding `minimizeWindow` / `unminimizeWindow` required editing **4 separate places**:
  1. `WmBusClient` interface in [wm-bus.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/wm-bus.svelte.ts)
  2. `createWmBusClient()` emitter in [wm-bus.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/wm-bus.svelte.ts)
  3. `WmEventBusBridgeOptions` + `installWmEventBusBridge()` in [compositor-base.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/ui/lib/compositor-base.ts)
  4. Provider call site in [sauce-compositor/index.svelte.ts](file:///home/nasser/.gemini/antigravity/scratch/shell/src/modules/sauce-compositor/index.svelte.ts)
  Because #1–#3 were missing, both **minimizing and restoring from the dock silently failed** (`hasMin=undefined hasUnmin=undefined`).

**How to dedupe cleanly:**
Define a single typed `WM_ACTION_EVENTS` map (e.g. `{ minimizeWindow: 'wm:minimize-window', ... }`), generate the bus emitter and bridge listener loops from it, and let TypeScript enforce completeness at compile time.

**Est. LOC saved:** `400–700`  
**Bugs fixed:** Silent missing-method no-ops across WM backends (`sauce-compositor`, `niri`, `hyprland`).

---

### Cluster 7: `Selection` (Keyboard Cursor / Roving Focus Nav)
**What it means:** "An ordered list with an active index that responds to `ArrowUp`/`ArrowDown` (or Left/Right), wraps or clamps, commits on `Enter`, and cancels on `Escape`."

**Evidence in codebase:**
- `LauncherOverlay.svelte` (`9` hits), `DockSurface.svelte` (`8`), `FormView.svelte` (`6`), `WindowSwitcherOverlay.svelte` (`5`), `ActionPanelPopover.svelte` (`5`), `dock-folder-ops.ts` (`5`), `SysmonPanel.svelte` (`5`), `WifiPanel.svelte` (`4`), `BluetoothPanel.svelte` (`4`), `BarSurface.svelte` (`4`), `RadialMenuOverlay.svelte` (`3`), `LockOverlay.svelte` (`3`).

**How to dedupe cleanly:**
Tiny pure helper `src/ui/lib/list-nav.ts`: `createListNav({ getCount, getIndex, setIndex, wrap, onCommit, onCancel })` returning a single `handleKey(ev): boolean` handler.

**Est. LOC saved:** `500–900`  
**Bugs fixed:** Out-of-bounds `selectedIndex` when filtered list shrinks, inconsistent `Escape` bubbling (closing parent window instead of just menu/popover).

---

### Cluster 8: `BoundedCache` / TTL / LRU Eviction
**What it means:** "Store up to `N` items (or `M` bytes) with optional TTL expiration and LRU eviction — never grow unbounded, never cliff-wipe the whole cache."

**Evidence in codebase:**
- Repeated `MAX_*` / `CACHE_*` / `TTL_*` / `evict` patterns:
  - `clipboard-daemon/native/shell_clipboard.c` (`37`), `notifications/daemon-provider.svelte.ts` (`31`), `window-switcher/native/shell_thumbs.c` (`28`), `browser/native/shell_browser_bridge.c` (`25`), `clipboard-daemon/index.svelte.ts` (`24`), `browser/asset-core.ts` (`19`), `night-light/native/shell_gamma.c` (`18`), `bar/SharedPopoverHost.svelte` (`13`), `calendar/index.svelte.ts` (`12`), `media/mpris-provider.svelte.ts` (`10`), `browser/provider.svelte.ts` (`10`).

**How to dedupe cleanly:**
One `createBoundedCache<K, V>({ maxEntries, maxBytes?, ttlMs?, sizeOf?, onEvict? })` in `src/sys/bounded-cache.ts` with `Map` insertion-order LRU and optional `onEvict` disposal callback (for textures/object URLs).

**Est. LOC saved:** `400–800`  
**Bugs fixed:** Memory creep during long sessions, cliff-eviction flicker, leaked disposed values.

---

### Cluster 9: `useModuleConfig` Adoption + Targeted `deps.types.ts` Codegen
**What it means:** "Read module config with reactive updates once; share consumer contract types without coupling unrelated modules."

**Evidence in codebase (verified directly on disk):**
- `useModuleConfig(ctx, defaults, onChange?)` (`src/ui/lib/module-config.svelte.ts`) **already exists**, but is adopted in only **3 modules** (`screen-time`, `applets/audio-input`, `applets/focus-mode`).
- Note: [CORE_ABSTRACTIONS.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CORE_ABSTRACTIONS.md) cited `48 deps.types.ts (~8.7k LOC)`, but a live scan (`find src -name 'deps.types.ts'`) now measures **`254 LOC`** total — that duplication has already been mostly eliminated. Module `types.ts` files total **`2,186 LOC`** across `src/modules/`.

**How to dedupe cleanly:**
- Incrementally migrate modules doing manual `ctx.config` + `host:setting-changed` plumbing onto `useModuleConfig`.
- Keep consumer contracts narrow; only auto-generate shared subsets where `types.ts` actually repeats identical shapes.

**Est. LOC saved:** `800–1,400`  
**Bugs fixed:** `camelCase` vs `kebab-case` config key mismatches, silent type drift between provider and consumer.

---

### Cluster 10: Search / Score / Filter Pipeline
**What it means:** "Normalize query + candidate text once, score prefix/word-boundary/substring matches consistently, return sorted results."

**Evidence in codebase:**
- `launcher/unified.svelte.ts` (`59` hits), `media/player-identity.ts` (`43`), `browser/launcher-provider.ts` (`34`), `NotificationsPanel.svelte` (`18`), `WindowSwitcherOverlay.svelte` (`15`), `screen-time/index.ts` (`11`), `launcher/providers/extensions.ts` (`10`), `applets/sysmon/SysmonPanel.svelte` (`10`), `launcher/worker.ts` (`8`).

**How to dedupe cleanly:**
Reuse one pure `scoreTextMatch(query, text)` + `filterAndRank(items, query, getFields)` helper in `src/sys/search.ts` (avoid re-lowercasing/splitting candidate arrays on every keystroke — also helps eliminate `[launcher] slow query "ant" (517ms)` observed in `journalctl`).

**Est. LOC saved:** `300–600`  
**Bugs fixed:** Inconsistent ranking across launcher/switcher/panels, wasted allocations per keystroke.

---

## 4. Recommended Phased Rollout

Do **not** refactor all 10 at once. Each phase should be small, testable, and immediately delete duplicated code:

1. **Phase 1 — Quick Bug-Killers (1–2 sessions):**
   - `WM_ACTION_EVENTS` (`ActionPipe`, Cluster 6)
   - `createListNav` (`Selection`, Cluster 7)
   - `createBoundedCache` (Cluster 8)
2. **Phase 2 — Lifecycle & Multi-Monitor Stability (2–3 sessions):**
   - `createProviderLifecycle` (Cluster 4) — adopt in top 5 largest providers first (`logind-idle`, `mpris`, `nm`, `bluez`, `notifications`).
   - `createScopeMap` (Cluster 3) — adopt in `DockSurface` and `BarSurface`.
3. **Phase 3 — The Big Visual/Motion Win (`SurfaceHost`, Cluster 1 + 5):**
   - Build pure `presence.svelte.ts`, `placement.ts`, `dismiss-policy.ts`.
   - Migrate the **3 dock popup windows** first (`DockPopupWindow`, `DockFolderStackWindow`, `DockAppFolderWindow`).
   - Then migrate `SharedPopoverHost`, `CornerDeckSurface`, `NotificationsOverlay`, `LauncherOverlay`.
   - Fold `useContextMenu` onto `DismissPolicy` + `Placement`.
4. **Phase 4 — Steady Cleanup (ongoing):**
   - Adopt `useModuleConfig` opportunistically + codegen top 10 `deps.types.ts` (Cluster 9).
   - Extract `sauce_daemon.h` for C helpers (Cluster 2).
   - Unify search/scoring with pre-normalized index (Cluster 10).

---

## 5. Mega-File Hotspots (Symptoms of Clusters 1–10)

These files are the biggest beneficiaries once the primitives above exist:
- `src/modules/capture/CaptureOverlay.svelte` (`2,962` LOC)
- `src/modules/capture/capture-engine.svelte.ts` (`2,772` LOC)
- `src/modules/launcher/LauncherOverlay.svelte` (`2,542` LOC)
- `src/modules/launcher/unified.svelte.ts` (`2,355` LOC)
- `src/modules/calendar/index.svelte.ts` (`2,311` LOC)
- `src/modules/dock/DockSurface.svelte` (`2,165` LOC)
- `src/modules/notifications/daemon-provider.svelte.ts` (`2,049` LOC)
- `src/modules/browser/provider.svelte.ts` (`1,998` LOC)
- `src/modules/media/mpris-provider.svelte.ts` (`1,991` LOC)
- `src/modules/wifi/WifiPanel.svelte` (`1,867` LOC)

---

## 7. Other Dimensions of Duplication (Non-Structural)

Beyond repeated architectural shells, scanning `shell/src/` from **5 different angles** reveals another **`~8,000–15,000 LOC`** of bloat — and arguably even more **silent bugs**:

| Dimension | Measured Evidence | Est. Net Cut | Why It Matters (Bugs Fixed) |
|---|---|---|---|
| **1. Defensive & Speculative Noise** | `721` `typeof ... === 'function'` guards, `972` `try {` blocks in `src/modules/`, `1,079` `fallback`/`legacy`/`compat`/`deprecated` hits | **`3,000–6,000`** | **Hides real bugs.** Today's silent `minimizeWindow` failure only stayed invisible because of `?.` / `typeof comp.unminimizeWindow === 'function'` guards on your own APIs. Trust internal contracts; guard only true external I/O boundaries. |
| **2. State Mirroring (`$state` + `$effect` Sync Loops)** | `1,032` `$state`, `1,437` `$derived`, `269` `$effect` in `src/modules/` | **`1,500–3,000`** | Same truth copied into 3–4 layers (compositor Rust state → `event_stream_state` → `wm-bus` store → module `$state`). Deriving straight from one source deletes stale-sync bugs (like `minimized` never updating in the dock). |
| **3. Cross-Boundary Contract Duplication** | Rust (`sauce-compositor`) ↔ TS (`sauce-compositor/`, `wm-bus`) ↔ C (`10` `.c` JSONL daemons) ↔ `86` `manifest.json` refs | **`1,500–2,500`** | Same enum/payload/schema hand-written in 2–3 languages. Generating TS/C headers from one schema eliminates drift and runtime parse failures. |
| **4. Runtime Polyfills & Single-Target Dead Branches** | `polyfills.ts` (`1,240`), `hoist-transform.ts` (`2,276`), `properties.ts` (`2,122`) | **`1,500–2,500`** | You control the exact GJS/GTK4 version on the target machine — version-compat branches and unused polyfills can be deleted safely once audited. |
| **5. Knowledge / Token / Literal Duplication** | `154` hardcoded `#hex`/`rgba()` literals in `src/modules/`, duplicate icon/app-id alias tables, repeated duration/radius magic numbers | **`500–1,000`** | Single theme token source prevents visual drift across light/dark/high-contrast modes. |
| **Extra Total (Non-Structural)** | | **`~8,000–15,000 LOC`** | **Combined with Section 6: potentially `~42k–69k LOC` total** |

---

## 6. Deep-Cut Path to `40,000–52,000 LOC` Reduction (Zero Feature Loss)

To reach ~**50k LOC** (roughly **20%** of the `249,833 LOC` codebase), you have to look beyond individual helper extractions and collapse **entire repeated module skeletons** and **overlapping core layers**.

### Where the LOC Actually Lives (Measured)
Top 9 modules account for **`105,432 LOC` (65% of `src/modules/`)**:
- `applets/` — **`19,710 LOC`** (18 applets: `sysmon` `2,748`, `weather` `2,207`, `tray` `1,856`, `disk` `1,844`, `workspaces` `1,789`, `privacy` `1,727`, `notes` `1,018`, `clock` `964`, `a11y` `757`, `hardware` `740`, `focus-mode` `740`, `vpn` `675`, `keep-awake` `604`, `emoji` `576`, `bg-apps` `512`, `keyboard` `481`, `launcher-btn` `276`, `dark-mode` `196`)
- `launcher/` — **`16,647 LOC`** (`extension-host.mjs` `2,961`, `LauncherOverlay.svelte` `2,542`, `unified.svelte.ts` `2,355`, `extensions.ts` `1,155`, `vicinae-compat.ts` `556`)
- `browser/` — **`12,656 LOC`** (`provider.svelte.ts` `1,998`, `page-hook.js` `1,812`, `background.js` `1,766`, `shell_browser_bridge.c` `1,353`, `match.ts` `1,071`)
- `notifications/` — **`10,221 LOC`**
- `capture/` — **`10,169 LOC`**
- `audio/` — **`9,453 LOC`**
- `media/` — **`9,209 LOC`**
- `dock/` — **`8,880 LOC`**
- `dictation/` — **`8,478 LOC`**

Core layers total **`86,631 LOC`**:
- Largest files: `src/gtk/renderer/hoist-transform.ts` (`2,276`), `src/ui/lib/compositor-base.ts` (`2,228`), `src/gtk/dnd/sortable-grid.ts` (`2,153`), `src/gtk/renderer/properties.ts` (`2,122`), `src/host/theme-manager.ts` (`1,963`), `src/gtk/motion/index.ts` (`1,569`), `src/host/settings.ts` (`1,558`), `src/ui/components/AuthScreen.svelte` (`1,552`), `src/sys/fs.ts` (`1,419`), `src/sys/desktop.ts` (`1,369`), `src/host/boot.ts` (`1,355`), `src/host/ipc-router.ts` (`1,303`), `src/host/theme-compiler.ts` (`1,252`), `src/gtk/gestures/index.ts` (`1,243`), `src/gtk/runtime/polyfills.ts` (`1,240`).
- Remaining `.css` files: **`11,254 LOC`**.

### Realistic Deep-Cut Budget

| Lever | Target Area | Est. Net LOC Saved | How (No Features Removed) |
|---|---|---|---|
| **A. One `Surface` + `UI Host` + `Anchoring` Model** *(replaces `defineApplet()`)* | `applets/` (`19,710 LOC`) + 26 `<window>` sites + `4,106 LOC` reveal/motion libs | **`9,500–15,000`** | No special applet framework: an applet is just a `Surface` hosted in a UI host (bar, dock, control center). Anchoring (to pill, dock icon, cursor, or screen edge + clamping + avoid-insets), `Presence`, and `DismissPolicy` live once in the `Surface` / layer system. |
| **B. Single `SettingsPanel` / `DeviceListPanel` Primitive** | `wifi`, `bluetooth`, `displays`, `audio`, `control-center`, `screen-time`, `applets/*` | **`4,000–6,500`** | Settings/status panels repeat the exact same Header + ToggleRow + SliderRow + ExpandableList + EmptyState + ActionBar patterns (~25k+ LOC of panel UI). |
| **C. Wayland-Native Base Compositor + Capability Extensions** | `compositor-base.ts` (`2,228`) + `sauce-compositor` (`3,696`) + `niri` (`2,846`) + `hyprland` (`1,433`) | **`3,500–5,500`** | One base provider talks directly to the Wayland socket (standard `wl_output`, `zwlr_foreign_toplevel_management_v1`, `ext_workspace_v1`, `zwlr_layer_shell_v1`, `zwlr_output_management_v1`, etc.) so the shell works out of the box on *any* Wayland compositor. Compositor-specific extras (e.g. `sauce-compositor` morphs/blur/gaming mode, `niri` scrolling columns, `hyprland` IPC) attach gracefully as optional capability extensions via `ActionPipe`. |
| **D. `ProviderLifecycle` + `ScopeMap` + `BoundedCache` + `ActionPipe`** | `logind-idle`, `mpris`, `nm`, `bluez`, `notifications`, `browser`, `dock`, `bar` | **`3,500–5,500`** | Deletes `#started` guards, manual `unsubs` arrays, retry loops, `*ByMonitor` maps, and hand-rolled LRU/TTL caches across providers. |
| **E. Consolidate `launcher/` Runtime & Views** | `launcher/` (`16,647 LOC`) | **`3,500–5,500`** | Unify `ListView`/`GridView`/`DetailView`/`FormView` IR rendering, `Selection` nav, pre-normalized search index, and trim redundant compat layers (`vicinae-compat.ts` `556` LOC if unused). |
| **F. Native C Daemon Shared Header (`sauce_daemon.h`)** | 10 `.c` helpers (`12,941 LOC`) | **`2,000–3,200`** | Shared socket read/write framing, monotonic backoff sleep, signal shutdown, and bounded cache helpers used by every native daemon (`shell_pw_privacy.c`, `shell_thumbs.c`, `shell_clipboard.c`, `shell_dictation.c`, `shell_browser_bridge.c`, `shell_gamma.c`, etc.). |
| **G. Aggressive CSS Reduction & Core Layer Slimming** | `11,254 LOC` CSS + `src/gtk/` (`30,305`) + `src/host/` (`25,340`) | **`5,000–8,000`** | Collapse duplicated per-surface/per-panel CSS onto shared `Surface` + token-driven base styles (huge cut potential), unify `theme-manager`/`theme-compiler`, trim dead/superseded branches in `hoist-transform`/`properties`/`polyfills`. |
| **H. Capture & Browser Deduplication** | `capture/` (`10,169`) + `browser/` (`12,656`) | **`3,500–5,000`** | Reuse `Surface`, `ScopeMap`, `BoundedCache`, and a shared IPC/messaging layer between `extension/`, `provider.svelte.ts`, and `shell_browser_bridge.c`. |
| **Total Realistic Deep-Cut** | | **`~34,500–54,200 LOC`** | **~14–22% of entire codebase, fewer bugs across every layer** |

### Core Design Principles (Agreed Direction)
1. **Everything is a `Surface` in a UI host — no special `defineApplet()`.** Anchoring to a bar pill, dock icon, cursor, or screen edge is a single concern owned by `Surface` / `Placement`, never re-implemented per module.
2. **Wayland socket first, compositor IPC as optional extensions.**
   - Base capability works on *any* Wayland compositor directly via standard Wayland protocols (`wl_output`, toplevel/workspace management, layer-shell, output management).
   - Compositor-specific features (`sauce-compositor` GPU morphs/blur/gaming mode/minimize-to-rect, `niri` columns, `hyprland` specifics) register as graceful optional extensions — if absent, the shell still runs cleanly with zero errors.
3. **One shared C daemon foundation (`sauce_daemon.h`).** Stop repeating signal handling, socket framing, backoff, and bounded caches across 10 separate `.c` helpers.
4. **Cut CSS hard.** Once surfaces share `Surface` primitives and design tokens, most of the remaining `11,254 LOC` of CSS collapses away.

> **Reality check:** Getting to **~50k LOC** is genuinely achievable — *not* by deleting small helpers, but by collapsing **repeated architectural shells** (`Surface` + anchoring, `DeviceListPanel`, Wayland-first compositor + extensions, `sauce_daemon.h`, and aggressive CSS consolidation).

