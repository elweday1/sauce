# Shell Module Audit Checklist

Use this checklist alongside `shell check --all` (or `shell module check <id>`) when creating or auditing any module.

## Architecture & Opaque Modularity
- [ ] Single domain concept: **modules** only (`src/modules/<id>/` or `src/modules/applets/<id>/`), with zero central module registry.
- [ ] Every module has a valid `manifest.json` (`schemas/module-manifest.schema.json`) declaring `id`, `meta`, `provides`/`priority`, structured `requires`/`optional` (`{ capabilities?, binaries?, dbus? }`), and `build` (`{ native?, entry?, setup?, assets? }`).
- [ ] `index.ts` / `index.svelte.ts` exports pure `ModuleBehavior` only — zero duplicated static manifest metadata.
- [ ] Shared backend capabilities consumed by >1 module are split into a headless peer module to guarantee an acyclic dependency graph (`architecture/no-circular-module-deps`).
- [ ] Cross-module TypeScript interfaces are imported strictly via erased `import type` from `#modules/<id>/types`.
- [ ] Zero module names or closed ID unions leaked into `core/`, `tools/`, `src/host/`, `src/gtk/`, `src/ui/`, or `src/main.ts`.

## GTK 4.22, GJS & Wayland
- [ ] Zero `Gtk.CssProvider` parse errors (`shell check --only css`).
- [ ] Zero blocking `call_sync()` or synchronous I/O on the GTK main thread.
- [ ] Zero `<box onclick=...>` (use `<button>` or GTK gesture controller); `GestureDrag` handles `cancel`.
- [ ] Every signal, timer, D-Bus subscription, and monitor registers cleanup with `ctx.scope` / `SignalScope`.
- [ ] Hot-reload (`shell module reload <id>`) leaves zero leaked windows, timers, or signals and 0 GLib/GTK warnings in `journalctl --user -u shell.service`.
- [ ] Hover/reveal animations never shift Wayland blur geometry or clip child edges.

## Svelte 5 & Async Safety
- [ ] Runes only (`$state`, `$derived`, `$effect`, `$props`); passes `eslint` and `svelte-check`.
- [ ] Every `{#each}` block has a stable unique key; zero `$derived` side effects or infinite `$effect` loops.
- [ ] Async fetches/D-Bus calls guard against stale responses and post-teardown updates.

## Security & Hardening
- [ ] Zero `sh -c`, `bash -c`, `eval`, or `new Function`; subprocesses always use argv arrays.
- [ ] Zero predictable `/tmp/shell-*` paths; temp/runtime files use `$XDG_RUNTIME_DIR` (`0700`/`0600`) or `mkdtempSync`.
- [ ] Untrusted strings escaped before Pango `markup=`.
- [ ] Privileged `setup.sh` scripts drop privileges when reading user files, avoid `cp -a`, and enforce `root:root` + `a+rX,go-w`.
- [ ] Security-critical surfaces call `ctx.setProtected(true)` while engaged.

## UX, Adwaita & Accessibility
- [ ] Uses theme tokens (`tokens.css` / `primitives.css`); verified in dark, light, and `.high-contrast`.
- [ ] Respects `.reduce-motion` and `.reduce-transparency`.
- [ ] All icon-only controls provide `aria-label` + `tooltip`; keyboard navigation + visible focus rings work cleanly.
- [ ] Overlays & popouts listen to `'surface:close-all'` and dismiss on Escape.
- [ ] Idle CPU stays `<= 3.5%` under `shell check --live`.
