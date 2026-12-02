---
name: shell-audit
description: Deep multi-pillar engineering, GTK4/GJS/Adwaita, security, UX/UI, accessibility, and opaque-modularity audit for creating, reviewing, and maintaining shell modules.
---

# Shell Deep Audit Procedure

Use this skill whenever creating a new module, refactoring core architecture, or performing a release-grade audit of the desktop shell.

## 1. Automated Gate First (`shell check --all`)

Before inspecting code manually, run the unified checker:
```bash
shell check --all                 # Full repo: system + TS + ESLint/Svelte 5 + svelte-check + GTK4 CSS + shell rules + tests
shell module check <id-or-path>   # Scoped check while developing a single module
```
Fix every automated error before beginning the manual audit.

## 2. Six-Pillar Manual Deep Audit

Evaluate every file in scope against `docs/AUDIT_CHECKLIST.md`:

1. **Opaque Architecture & 1-Concept Acyclic Module Discipline**:
   - Only ONE domain concept exists: **modules** (`src/modules/<id>/` and `src/modules/applets/<id>/`). No `src/providers/`, no `src/contracts/`, no `src/modules/services/`.
   - Core (`core/`, `tools/`, `src/host/`, `src/gtk/`, `src/ui/`, `src/main.ts`) MUST contain ZERO module names, ZERO hardcoded desktop daemon/compositor names, and ZERO closed widget/module ID unions.
   - Single-consumer backends live inside their owning module; shared or swappable backends live as headless peer modules declaring `provides: '<capability>'` to prevent circular dependencies.
   - Zero runtime cross-module imports (only erased `import type` from another module's `types.ts`); zero circular module dependency graphs.
   - Isolated entries, setup scripts, assets, and module native C helpers are self-contained inside their module folder with a local `manifest.json`.
2. **GTK 4.22 / GJS / Wayland Runtime Discipline**:
   - Zero blocking main-thread calls (`call_sync`, sync disk reads in hot paths, sync subprocesses).
   - Zero `Gtk.Box` `onclick` (use `<button>` or gesture controllers); `GestureDrag` must handle `cancel` as well as `end`.
   - Zero GTK4 CSS parse errors (no `:where()`, `:has()`, `:is()`, `width`/`height`, `gap`, `display`, `backdrop-filter`, `position`).
   - Every signal, `GLib.timeout_add`, `FileMonitor`, D-Bus proxy, and subprocess attaches to `ctx.scope` / `SignalScope` for leak-free LIFO teardown on hot-reload.
   - Backdrop blur surfaces stay stationary during reveal/hover animations (use fixed viewport + `<revealer>` or `can-target={false}` inner visual child).
3. **Svelte 5 & Async Reactivity**:
   - Strictly runes mode (`$state`, `$derived`, `$effect`, `$props`).
   - No reactive state mutations inside `$derived`; no unbounded `$effect` feedback loops; every `{#each}` has a stable unique key.
   - Async operations guard against stale/unmounted completions via generation counters or `AbortController`/disposal flags.
4. **Security & Privilege Hygiene**:
   - Zero `sh -c` / `bash -c` / `eval` / `new Function` — always pass explicit argv arrays to `Gio.Subprocess`.
   - Zero `/tmp/shell-*` predictable paths — always `$XDG_RUNTIME_DIR` (`0700`) or `mkdtempSync`.
   - Escape all untrusted text before Pango `markup=`; keep IPC sockets `0600` + `SO_PEERCRED` + `Object.hasOwn` method dispatch.
   - Any `setup.sh` with `needsRoot: true` must drop privileges (`runuser`) when reading user paths, never use `cp -a` (prevents LPE), validate user/env inputs, and set `chown -R root:root` + `chmod -R a+rX,go-w`.
   - Security-sensitive modules call `ctx.setProtected(true)` while engaged so IPC/config cannot disable or reload them.
5. **UX, Visual Polish & Adwaita Ergonomics**:
   - Consistent design tokens (`tokens.css` / `primitives.css` / `glass.css`); never hardcode magic colors when a token exists.
   - Clear empty/loading/error states; responsive layout across dark, light, and high-contrast variants; respects `reduce-motion` and `reduce-transparency`.
   - Popouts/overlays listen to opaque `'surface:close-all'` and dismiss cleanly on Escape and outside click.
6. **Accessibility (WCAG 2.1 AA / AT-SPI2)**:
   - Every icon-only button has `aria-label` + `tooltip`; interactive groups use `rovingTabIndex` and preserve visible focus rings (never `outline: none`).
   - Minimum `>= 4.5:1` text contrast (AA) and `>= 7:1` in `.high-contrast` (AAA); state changes announce via `announce()` for Orca screen reader.
   - Touch & pointer targets >= 36px (ideally 40–44px in touch/tablet mode).

## 3. Output Format

Always deliver findings grouped by severity (**P0 Blocker**, **P1 High**, **P2 Medium**, **P3 Polish**) with exact clickable `file://` line links, concrete reproduction/impact, and minimal surgical fixes.
