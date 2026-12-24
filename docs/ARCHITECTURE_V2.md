> **Status:** `ACTIVE` — North Star Architecture · Part of the **2026-12 Polish & Dedupe Track** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Architecture v2 — Composable Microkernel Design

**Generated:** 2026-12-23  
**Companions:**
- [POLISH_PLAN.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/POLISH_PLAN.md) — Immediate polish checklist (blur halos, material parity, latency, RTL prep)
- [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md) — Measured structural & non-structural LOC reduction blueprint
- [CONSISTENCY_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CONSISTENCY_AUDIT.md) — Measured drift in colors, curves, durations, typography & pipelines

---

## 1. Core Philosophy
1. **Everything is a module.** Features, background services, styles/themes/snippet packs, and lightweight hooks/scripts are all the same single primitive — one loader, one manifest, one lifecycle, one config store.
2. **Tiny desktop microkernel.** The host knows *nothing* about bars, docks, launchers, Wi-Fi, or themes. Run **1 module alone**, any subset, or the full desktop and it works cleanly.
3. **Zero path coupling.** Modules never import each other by path — they resolve capabilities through the kernel and degrade gracefully if an optional capability is absent.
4. **Trust by default.** No mandatory permission manifests for personal/local modules or scripts (optional opt-in isolation only if ever hosting untrusted third-party extensions).
5. **Mechanism in modules, opinions in `script` modules.** Keep `feature` and `service` modules neutral and reusable; express personal opinions and automations as small, replaceable `script` modules.
6. **Forking is a first-class workflow.** Users can tweak via settings, `style` modules, or `script` modules — and whenever they want full control, fork any module safely without breaking neighbors.

---

## 2. Three Orthogonal Axes per Module

Instead of conflating "kind", "worker", and "provider", every module declares 3 independent fields:

| Axis | Values | Meaning |
|---|---|---|
| **`role`** | `feature` · `service` · `style` · `script` | What it is for humans. `module.list` defaults to `feature` + `service`; `--role style`, `--role script`, or `--all` shows the rest. |
| **`runtime`** | `ui` · `worker` · `helper` | Where it executes: main GJS thread (`ui`), shared `sauce-core` (`worker`), or native C daemon (`helper`). |
| **`provides` / `uses`** | Capability IDs (e.g. `compositor@1`, `audio@1`, `ui.primitives@1`) | What it offers and optionally consumes. Swappable with zero consumer changes. |

---

## 3. Four Universal Verbs (Replaces Ad-Hoc Buses & RPC)

Every module — whether `ui`, `worker`, or `helper` — communicates through the exact same **4 primitives**:

1. **State** — Read-only reactive snapshot owned by a capability (single source of truth; no `$state` + `$effect` mirroring).
2. **Command** — Typed action declared once (`domain.action`). Automatically callable from **CLI, IPC socket, launcher, keybinds, and `script` modules**.
3. **Event** — Fire-and-forget facts (`window.minimized`, `battery.low`, `output.added`) that `script` modules and listeners react to.
4. **Slot (`{#snippet}`)** — Named Svelte slots rendered by any `Surface` (`bar.start`, `bar.center`, `bar.end`, `control-center.tiles`, `dock.items`, `ui.primitives`). One Svelte mechanism handles both **layout composition** and **global primitive skinning**.

### Dot-Separated Command / IPC Grammar
Clear separation between **command name** and **arguments** (same ID across CLI, IPC, launcher, keybinds, and scripts):

```text
sauce module.list [--role style|script|--all]
sauce module.fork <id>
sauce module.reload <id>
sauce window.minimize [id]
sauce window.unminimize <id>
sauce audio.setVolume <0..1>
sauce shell.doctor
```

---

## 4. UI Composition: `Surface` + Slots + `{#snippet}` Primitives

No bespoke `defineApplet()` and no separate "UI host" abstraction:
- **Every visible element is a `Surface`** that owns:
  - **`Presence`** — single `hidden → entering → open → exiting` state machine with velocity-preserving analytical spring reversal (no `reveal-child` + CSS + `setTimeout` split-brain).
  - **`Placement` (Anchoring)** — attach to a screen edge, cursor, or another element's rect, clamp on-screen, avoid reserved insets, and use logical **`start` / `end`** edges for RTL readiness.
  - **`DismissPolicy`** — `outsideClick`, `escape` (always topmost only), `hoverGraceMs`, `focusLoss`, and sibling mutual exclusion.
  - **Motion backend** — `'gsk-spring'` (local 120–180 Hz) | `'compositor-morph'` (GPU-thread `origin_rect` shader) | `'instant'` (`reducedMotion`).
- **Applets are just `Surface`s** whose `{#snippet}` mounts into a slot rendered by another `Surface` (e.g. `bar.end`).
- **Content snippets are chromeless; slots own the chrome:** Embedded panels (like Wi-Fi, Bluetooth, Audio, Media, Notes) must render **only their inner body** — no outer background fill, border, blur, shadow, outer padding, or fixed frame width. The enclosing slot/container (bar popover, Control Center tile/drawer, Settings page, standalone window) owns the chrome, padding, radius, and header for its context, so any widget embeds cleanly anywhere with zero double-borders or ugly nesting.
- **Global primitive skinning via `{#snippet}`:** Lock a small, stable set of **~8–12 primitives** (`Surface`, `Button`, `Toggle`, `Slider`, `MenuRow`, `ListItem`, `Progress`, `Input`, `Badge`, `Tooltip`). Primitives own only behavior, keyboard/pointer math, and accessibility; `style` modules override whichever snippets they want shell-wide and fall back to defaults for the rest.
- **Blur, glass & shaders live strictly in `style` modules (not core):** The core shell and base `Surface` have *zero* baked-in blur, glass, Fresnel rim, tint, or fake wallpaper-backdrop logic. A `style` module opts into backdrop blur (via the compositor's optional blur capability) and owns all optical details (`blurSigma`, `saturation`, `veilAlpha`, Fresnel rims, shadows, shaders). Solid, flat, matte, liquid-glass, and high-contrast styles are all equal peers.
- **Brain vs Dumb View split:** Non-trivial UI modules separate pure logic/state/commands (brain) from props-in/callbacks-out presentation (`View.svelte`). Default restyling happens via shared `{#snippet}` primitives; full view swaps use a `style` module overriding a named view slot (e.g. `view:media.player`) or `module.fork <id>` with live HMR.

---

## 5. Wayland-Native Compositor Base + Optional Extensions
- **Base `compositor` capability** talks directly to the **Wayland socket** using standard protocols (`wl_output`, `zwlr_layer_shell_v1`, `zwlr_foreign_toplevel_management_v1`, `ext_workspace_v1`, `zwlr_output_management_v1`, etc.) so the shell works out of the box on *any* Wayland compositor.
- **Compositor-specific extras** (`sauce-compositor` GPU morphs/blur/minimize-to-rect/gaming mode, `niri` scrolling columns, `hyprland` IPC) attach gracefully as optional capability extensions — if absent, the shell runs cleanly with zero errors.
- **Shared material & motion tokens:** `sauce-compositor` and `shell/` read the exact same glass/blur parameters and analytical spring math (`response`, `damping`) so compositor layers and shell sublayers never drift visually.

---

## 6. Lean Shared Workers (`sauce-core`) & Native Daemons (`sauce_daemon.h`)
- **Strictly one shared `sauce-core` process** across the entire desktop (never one worker per module or per service — dropping the duplicate under `sauce-lock.service` already saved `19.3 MB` PSS / `71.0 MB` RSS).
- **Lazy start & idle exit:** only spawn `sauce-core` when a `runtime: 'worker'` module needs it; tear down when idle.
- **Transparent marshaling:** authors set `runtime: 'worker'` in the manifest and keep calling the same 4 verbs (no manual RPC boilerplate).
- **Keep hot paths off the wire:** per-frame animation/hover ticks stay on UI/compositor threads; only batched semantic state updates cross IPC.
- **Native C helpers:** share one `sauce_daemon.h` header (socket framing, monotonic backoff sleep, signal shutdown, bounded LRU cache) across all 10 `.c` helpers (`12,941 LOC`).

---

## 7. True Hot Module Reloading (Zero Stale Caches)

Why reloads break today: state leaks into module globals, cached ES module graphs, orphaned timers, singleton caches, and global listeners — forcing full `sauce.service` restarts.

**Reload model:**
1. **Everything lives in `ctx.scope`:** state, timers, event subscriptions, caches, `Surface`s, and slot snippets register with the module's `DisposeScope`. Teardown disposes 100% of them in reverse order.
2. **Generation-scoped imports:** load each reload with a fresh revision (`?rev=<n>`) so stale ES module caches can never linger.
3. **Optional `preserveState()` / `restoreState()`:** carry pure serializable UI state (e.g. active tab, filter text) across reloads with zero stale closures or widget refs.
4. **Atomic swap with rollback:** instantiate & mount new generation → swap slot snippets → dispose old generation. If the new generation throws, keep the previous generation running and report the error clearly.

---

## 8. Malleability & First-Class Forking
Four clean layers so users only drop down as far as needed:
1. **Settings** — data/values (zero code)
2. **`style` modules** — tokens, shaders, and `{#snippet}` primitive overrides
3. **`script` modules** — opinions & reactive automations (e.g. fullscreen auto-hide, sunset theme switch, Gaming Mode DND, custom launcher workflows)
4. **`sauce module.fork <id>`** — copies any module into `~/.config/sauce/modules/<id>/` with `forkedFrom: { id, version }`. User forks automatically shadow built-in modules for the same capability; neighbors keep working untouched.

### Minimal Authoring Example (~15 lines)
```ts
// manifest: { id: "my-widget", role: "feature", runtime: "ui", uses: ["audio@1"] }
export function start(ctx) {
  const audio = ctx.use('audio@1');
  ctx.command('my-widget.mute', () => audio?.toggleMute());
  ctx.slot('bar.end', myWidgetSnippet);
}
```

---

## 9. Built-In Diagnostics (`sauce shell.doctor`)
One command returning instant live health instead of silent `?.` / `typeof` failures:
- Active modules grouped by `role` (`feature`, `service`, `style`, `script`) and `runtime`
- Resolved capabilities & active compositor extensions
- Unwired/missing commands (would catch bugs like missing `minimizeWindow` bus forwarding immediately)
- Per-process PSS (`shell.js`, `sauce-core`, `sauce-compositor`, `lock.js`) and recent event-loop stalls
- Reload/error history per module
