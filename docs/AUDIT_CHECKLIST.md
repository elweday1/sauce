# Sauce Module Audit Checklist

Use this checklist alongside `sauce check --all` (or `sauce module check <id>` / `sauce module doctor <id>`) when creating or auditing any module.

## Architecture & Opaque Modularity
- [ ] Single domain concept: **modules** only (`src/modules/<id>/`, `src/modules/applets/<id>/`, or drop-in `$SAUCE_MODULES_DIR` / `~/.config/shell/modules/<id>/`), with zero central module registry.
- [ ] Every module has a valid `manifest.json` (`schemas/module-manifest.schema.json`) declaring `id`, `meta`, `provides`/`priority`, structured `requires`/`optional` (`{ capabilities?, binaries?, dbus? }`), and `build` (`{ native?, entry?, setup?, assets? }`).
- [ ] `index.ts` / `index.svelte.ts` exports pure `ModuleBehavior` only — zero duplicated static manifest metadata.
- [ ] Shared backend capabilities consumed by >1 module expose a capability contract to guarantee an acyclic dependency graph (`architecture/no-circular-module-deps`).
- [ ] Cross-module TypeScript interfaces are imported strictly via erased `import type` from `deps.types.ts` / `#modules/<id>/types`.
- [ ] Zero module names, theme IDs, or closed unions leaked into `core/`, `tools/`, `src/host/`, `src/gtk/`, `src/sys/`, `src/ui/`, `src/kit/`, `src/settings/`, or `src/main.ts`.
- [ ] Cross-surface enrichments use generic extension registries (e.g., `window-decorators` on `#ui`, `CalendarSource` on `calendar`, `defineSettings` on `#host`) rather than peer coupling.

## Zero-GTK Platform, GJS & Wayland Hygiene
- [ ] Zero `#gtk`, `gi://`, `getGI()`, or `Gdk.KEY_*` imports in `src/modules/` or `src/settings/` (use Web/Svelte 5 APIs, `#sys/*`, `#ui/*`, `#kit`, and W3C intrinsic events).
- [ ] Zero `Gtk.CssProvider` parse errors (`sauce check --only css`).
- [ ] Zero blocking `call_sync()` or synchronous I/O on the GTK main thread.
- [ ] Interactive elements are keyboard-accessible (`<button>` or proper ARIA/keyboard handlers); `dragGesture` handles cancel paths cleanly.
- [ ] Every signal, timer, D-Bus subscription, and monitor registers cleanup with `ctx.scope` / `SignalScope` / `$effect` teardown; never rely on GTK3 `destroy` signals on non-window widgets (disconnect on `unmap` + widget disposer), and in Layer-0 GTK code remove controllers via `safeRemoveController()`.
- [ ] Timers stop cleanly when panels/surfaces are closed or inactive (0 Hz idle hygiene).
- [ ] Hot-reload (`sauce module reload <id>`) and module removal leave zero leaked windows, timers, IPC routes, or signals and 0 GLib/GTK warnings in `journalctl --user -u sauce.service`.
- [ ] Hover/reveal animations never shift Wayland blur geometry or clip child edges.

## Svelte 5, TypeScript & Async Safety
- [ ] Runes only (`$state`, `$derived`, `$effect`, `$props`); passes `tsc`, `eslint`, and `svelte-check` with **0 errors and 0 warnings**.
- [ ] Every `{#each}` block has a stable unique key; zero `$derived` side effects or infinite `$effect` loops.
- [ ] Async fetches/D-Bus calls pass `AbortSignal` where applicable and guard against stale responses and post-teardown updates.

## Security & Hardening
- [ ] Zero `sh -c`, `bash -c`, `eval`, or `new Function`; subprocesses always use argv arrays via `#sys/process`.
- [ ] Zero predictable `/tmp/shell-*` paths; temp/runtime files use `$XDG_RUNTIME_DIR` (`0700`/`0600`) or `mkdtempSync`.
- [ ] Untrusted strings escaped before Pango `markup=`.
- [ ] Privileged `setup.sh` scripts drop privileges when reading user files, avoid `cp -a`, and enforce `root:root` + `a+rX,go-w`.
- [ ] Security-critical surfaces call `ctx.setProtected(true)` while engaged.

## UX, Theming & Accessibility
- [ ] Uses compiled theme tokens (`tokens.css` / `primitives.css`); verified across all four flagship themes (`glass`, `paper`, `ink`, `slate`) in dark, light, and `.high-contrast` modes (WCAG AA).
- [ ] Respects `.reduce-motion` and `.reduce-transparency`.
- [ ] All icon-only controls provide explicit `aria-label` + `tooltip`; keyboard navigation + visible focus rings work cleanly.
- [ ] Overlays & popouts listen to `'surface:close-all'` and dismiss on Escape.
- [ ] Idle CPU stays `<= 3.5%` under `sauce check --live`.
