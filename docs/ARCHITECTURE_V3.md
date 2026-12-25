> **Status:** `PROPOSED` — Module forms, `*.mod.{ts,svelte}` discovery, static TS manifests, zero-codegen IPC typing, styles, shadowing, diagnostics, and host hardening. Extends [ARCHITECTURE_V2.md](ARCHITECTURE_V2.md). Parked Effect spike notes live in [EFFECT_SPIKE.md](EFFECT_SPIKE.md).

# Architecture v3 — Module Forms, Discovery, Manifests & Diagnostics

**Updated:** 2026-12-25
**Companions:**
- [ARCHITECTURE_V2.md](ARCHITECTURE_V2.md) — core philosophy, three axes, four verbs, hot reload
- [SURFACES.md](SURFACES.md) — glance, actions, strip, card, and view contracts
- [THEMING.md](THEMING.md) — theme tokens, skins, and layer stack
- [MODULES.md](MODULES.md) — current module catalogue
- [EFFECT_SPIKE.md](EFFECT_SPIKE.md) — parked Effect-in-host evaluation

---

## 1. Goal

1. **Two ergonomic module forms:** a **folder module** (`index.{ts,svelte.ts}`) or a **single-file module** (`*.mod.{ts,svelte}`).
2. **One manifest mechanism, zero codegen:** `export const manifest = { ... } as const satisfies ModuleManifest` — read statically from the AST (no code execution during discovery, no `manifest.json` duplication for code modules, and full TypeScript literal inference for IPC commands).
3. **Grouping folders carry no loader meaning:** organize modules however you want under any module root; loose `*.mod.{ts,svelte}` files can sit side by side with shared helpers.
4. **Preserve real trust boundaries:** flat *grouping* never erases the difference between `trustedRoots` and `userWritableRoots` in `src/host/module-loader.ts`.
5. **Clear separation for styles & themes:** Svelte `<style>` stays inside `.svelte` files, folder modules own `style.css` / `style()`, and themes remain pure data (`theme.json` + optional `theme.css`).
6. **Fail loudly and safely:** every module failure is contained, tagged with a stable diagnostic code, and reported by `shell.doctor` (human + `--json` output).

---

## 2. Module Forms

| Form | Marker | Manifest location | Typical use |
|---|---|---|---|
| **Folder module** | Directory containing `index.{ts,svelte.ts}` **with** `export const manifest` | `index.{ts,svelte.ts}` | Multi-file modules, native helpers, `setup.sh`, `README.md` |
| **Single-file module** | `*.mod.{ts,svelte}` | `export const manifest` (or `<script module lang="ts">` in `.svelte`) | Applets, pills, toggles, hooks/scripts |
| **Grouping folder** | Directory **without** a module `index.*` | None — loader descends | Human organization (e.g. `my-applets/` holding 5–10 loose `*.mod.svelte` files + helpers) |
| **Helper** | Any other `.ts` / `.svelte` file (including a barrel `utils/index.ts` without `manifest`) | None — skipped by discovery | Shared code, sub-components, types |

### 2.1 Single-file `.svelte` applet example

```svelte
<script module lang="ts">
	import type { ModuleManifest } from '#host';

	export const manifest = {
		meta: { label: 'Battery', icon: 'battery_full' },
		optional: { capabilities: ['battery'] }
	} as const satisfies ModuleManifest;
</script>

<script lang="ts">
	// logic + template
</script>

<style>
	/* compiled directly to per-module GTK CSS by runtime-compiler.ts */
</style>
```

The default `id` strips `.mod.{ts,svelte}` (`battery.mod.svelte` → `battery`).

### 2.2 Rules

- **One manifest per module.** Duplicate `export const manifest` declarations in a file (or both `manifest.json` and `export const manifest` during transition) raise `duplicate-manifest`.
- **Modules do not contain modules.** Once a folder has an `index.{ts,svelte.ts}` with `export const manifest`, discovery stops descending; everything else inside is private to that module.
- **No filename collisions with existing conventions:** `src/` currently has zero `*.mod.*` files. The suffix preserves alphabetical sorting and autocomplete (unlike a `sauce_*` prefix).
- **Non-code assets keep JSON:** themes remain `theme.json` + optional `theme.css`.

### 2.3 Transition from `manifest.json`

Today there are **62** folder modules under `src/modules/` validated against [schemas/module-manifest.schema.json](file:///home/nasser/.gemini/antigravity/scratch/shell/schemas/module-manifest.schema.json) by `tools/manifest.mjs`. Existing `manifest.json` files continue to work during migration — Phase A adds `export const manifest` and `*.mod.{ts,svelte}` support alongside them before any folder modules are converted.

---

## 3. Manifest & Static Reading

### 3.1 Existing schema alignment

Keep the current field layout so migration stays non-breaking unless a separate schema v2 rename is intentionally approved:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes in folder form; defaults to filename (minus `.mod.{ts,svelte}`) in single-file form | `[a-z][a-z0-9-]*` |
| `role` | no (default `feature`) | `feature` · `service` · `style` · `script` |
| `runtime` | no (default `ui`) | `ui` · `worker` · `helper` |
| `apiVersion` | no (default `1`) | Host contract version (`src/host/types.ts`) |
| `meta.label` / `meta.icon` / `meta.description` | `meta.label` when present | Display metadata (Settings, fallback tile) |
| `meta.defaultSpan` / `meta.defaultSection` | no | Layout hints |
| `meta.mountPriority` | no (default `'deferred'`) | `'immediate' \| 'deferred'` (matches `src/host/types.ts:96` & schema) |
| `provides` | no | Capability ids provided |
| `requires` / `optional` | no | `{ capabilities?, binaries?, dbus? }` |
| `process` | no | `{ isolation?: 'shared' \| 'isolated', onFault?: 'quarantine' \| 'protect' }` |
| `setup` / `build` | no | Provisioning script & native helper build specs |
| `commands` | no (proposed) | Static IPC command metadata (§7) |
| `forkedFrom` | no | `{ id, version }` written by `module.fork` for update notices |

Unknown keys remain errors (`additionalProperties: false` in `schemas/module-manifest.schema.json`).

### 3.2 Static AST reading (no execution, no codegen)

- **Plain-literal rule:** `export const manifest` may contain only strings, numbers, booleans, `null`, arrays, and plain objects. Imports, calls, `new`, computed keys, template substitutions, and spreads are rejected with `manifest-not-literal` (type-only `as const` and `satisfies` are stripped).
- **Reader:** Shared AST reader built on the TypeScript/esbuild parser (plus Svelte `parse()` to extract `<script module>` from `.svelte` files). No regex scraping and no runtime execution during discovery.
- **No runtime-computed escape hatch:** Dynamic behaviour belongs in `start()`, `ipc()`, or `surfaces`, never in `manifest`.
- **Build output:** Keep `dist/manifest.json` focused on its current role (`{ version, entries, setups, native }` consumed by the native C CLI and `checker.ts`), and emit a dedicated static catalog (e.g. `dist/commands.json` / `dist/modules.json`) for module metadata and IPC commands so the C CLI, launcher, and `shell.doctor` never have to spawn GJS or start modules.
- **Caching:** Cache parsed manifests by source content hash; the watcher re-parses only the changed file.

---

## 4. Discovery & Roots

### 4.1 Real module roots (matching `src/host/module-loader.ts`)

1. `envRoots` (when explicitly provided via environment, outside explicit `moduleRoots` / `userConfigRoot` options)
2. `~/.config/sauce/modules` (`userWritableRoots`)
3. `$XDG_DATA_HOME/sauce/modules` (`userWritableRoots`)
4. `/usr/share/sauce/modules` (`trustedRoots`)

During development, `src/modules/**` is compiled/staged into `dist/modules/`.

**Trust stays explicit:** folder *grouping* carries no loader meaning, but **root trust** (`trustedRoots` vs. `userWritableRoots`) remains enforced by the host.

### 4.2 Walk algorithm

For each directory in sorted order under a root:

1. Skip tests, `*.d.ts`, `node_modules`, and entries prefixed with `_`.
2. If the directory contains `index.ts` or `index.svelte.ts` **with** `export const manifest` (or a legacy `manifest.json` during transition):
   - Register it as a **folder module** and do **not** descend.
3. Otherwise treat it as a **grouping folder** and inspect every entry:
   - Subdirectories recurse using step 2.
   - Files matching `*.mod.{ts,svelte}` are parsed statically for `export const manifest`; missing/non-literal manifests emit `missing-manifest` / `manifest-not-literal`.
   - All other files (including helper barrel `index.ts` files without `manifest`) are skipped as helpers.
   - In `shell.doctor`, warn (`missing-manifest`) if a non-`*.mod.*` loose file calls `defineModule(...)` or exports `start()`.

---

## 5. Identity, Shadowing & Clashes

- **Identity:** lowercase kebab-case `id` (`[a-z][a-z0-9-]*`). Default for `*.mod.{ts,svelte}` strips the suffix.
- **Cross-root shadowing:** a module in a user-writable root with the same `id` as a module in a lower-precedence/trusted root shadows it cleanly (not an error). The shadowed copy remains listed in `module.list` and `shell.doctor`. If the active copy fails, report the fault rather than silently falling back.
- **Same-root duplicates (`id-clash`):**
  1. If the user recorded an explicit choice for `id`, load that one.
  2. Otherwise, **do not silently pick the first path alphabetically** (prevents an unrelated file from hijacking an existing module): quarantine both conflicting entries and report every claiming path in `shell.doctor` and Settings.
  3. On hot reload, if a new/edited file introduces a clash, **keep the previously running generation active** and report the clash.
- **Fork provenance (`forkedFrom`):** written by `module.fork <id>`. When the source copy's version changes later, surface `fork-behind` in Settings and `shell.doctor` (not on every file save).

---

## 6. Styles & Themes

Instead of forcing every module and theme through synthetic JS `import './x.css'` transforms, keep the three real cases distinct:

| Case | How CSS is authored | Layer priority (`src/host/css-loader.ts`) |
|---|---|---|
| **Single-file `.svelte` module** | `<style>` block inside the `.svelte` file (already compiled & cleaned up by `runtime-compiler.ts:991`) | Module layer (`550`) |
| **Folder module** | Explicit `style.css` / `style()` returning CSS text (works even for modules with no Svelte UI) | Module layer (`550`) |
| **Theme (`role: 'style'`)** | `theme.json` + optional `theme.css` (pure data, not a JS module) | Theme manifest (`THEME - 6` / `THEME - 5`) and `theme:skin` (`620`, with `SHELL_CONTRACT_CSS` appended) |

Full cascade (lowest → highest, matching `src/host/css-loader.ts`):
`500` base (`tokens.css`, `primitives.css`) → `520` dynamic wallpaper palette → `550` per-module layers (`module:<id>`) → `THEME - 6` / `THEME - 5` theme manifest → `620` `theme:skin` + `SHELL_CONTRACT_CSS` → `640` KDL `theme { ... }` overrides → `660` a11y runtime → `800` user override CSS.

---

## 7. Commands (IPC) — Zero Codegen

### 7.1 Today
- **40** modules define `ipc()`, routed by `src/host/ipc-router.ts` (`IpcHandler = (...args: string[]) => unknown`).
- Metadata (`label`, `phrases`, `argsHint`, `bindable`) is passed separately to `registerIpc`, so handlers and metadata can drift and the CLI cannot list commands without starting modules.
- Several modules register multiple/child targets (`audio` registers `mic` and `audio-input`; `capture` registers `color-picker`; `osk` registers dynamically).

### 7.2 Typing & static discovery via `defineModule(manifest, ...)`

```ts
export const manifest = {
	id: 'audio',
	commands: {
		setVolume: { label: 'Set volume', bindable: true },
		toggleMute: { label: 'Mute / Unmute', bindable: true }
	}
} as const satisfies ModuleManifest;

export default defineModule(manifest, {
	ipc(ctx) {
		return {
			setVolume: (level) => { /* ... */ },
			toggleMute: () => { /* ... */ }
		};
	}
});
```

- **Zero codegen:** TypeScript infers the required `ipc(ctx)` handler keys directly from `typeof manifest.commands` — missing or extra keys are compile errors.
- **Static catalog:** the AST reader copies declared `commands` into the static build catalog so the C CLI, launcher, and `shell.doctor` can list commands without starting modules.
- **Multi-target modules:** declare extra targets explicitly in `manifest` (or split child modules into sibling `*.mod.ts` files inside a grouping folder).
- **Wire format stays `(...args: string[])` first.** Typed argument coercion/validation is a separate later phase.

---

## 8. Lifecycle & Real Host Gaps

What **already exists** in `src/host/`:
- `start()` and `style()` are bounded by `withTimeout(..., this.moduleStartTimeoutMs)` in `src/host/module-start-ops.ts`.
- Failed `start()` cleanup already runs `modScope.dispose()`, `awaitCleanupsBounded()`, `unregisterModuleCss()`, `unregisterModuleComponentCss()`, and `unregisterTarget()` (`src/host/module-start-ops.ts:572-579`).
- `ModuleDef` already enforces `apiVersion: 1` (`src/host/module-loader.ts:187`).

Real gaps to fix directly (no framework rewrite required):
1. **`probe()` has no timeout:** `src/host/registry.ts:418` calls `await loaded.def.probe()` unbounded. Wrap it in `withTimeout(...)` and report `probe-timeout`.
2. **Silent catches & unbounded awaits:** audit bare `catch {}` blocks (20 across `module-start-ops.ts`, `registry.ts`, and `boot.ts`) and any remaining unbounded async hook/cleanup paths.
3. **Optional `ModuleContext` methods:** audit `register?`, `every?`, `watch?`, `hasCapability?` and make always-provided methods required so modules drop defensive guards.
4. **Surface fallback chain:** pair with [SURFACES.md](SURFACES.md) — `requested surface → glance → manifest tile (meta.icon + meta.label)` so any module can sit in a host without blank boxes.

---

## 9. Diagnostics & `shell.doctor`

Every module error is isolated to that module and reported with a stable code:

| Code | Condition | Module result |
|---|---|---|
| `duplicate-manifest` | Multiple manifests in one module | Not loaded |
| `manifest-not-literal` | Non-literal expression in `export const manifest` | Not loaded |
| `missing-manifest` | Loose `*.mod.*` missing manifest, or file using `defineModule`/`start` without manifest | Not loaded / warning |
| `invalid-id` | `id` fails `[a-z][a-z0-9-]*` | Not loaded |
| `id-clash` | Duplicate `id` in same root with no user selection | Both quarantined (or previous gen kept on reload) |
| `command-clash` | Same command id claimed by two active modules | Both disabled & reported |
| `missing-capability` | Required capability unavailable | Not started |
| `probe-timeout` | `probe()` exceeded timeout | Not started |
| `start-fault` / `render-fault` | Uncaught error in `start()` or surface | Cleaned up / quarantined |
| `fork-behind` | User fork's `forkedFrom.version` differs from source | Keeps running; notice |

`sauce shell.doctor` should support both human output and **`--json`**, returning `{ code, severity, moduleId, path, message, hint }` plus live state (active IPC targets, unwired commands, loaded CSS layers, shadowed modules, recent stalls/faults) so both humans and agents can diagnose issues without guessing.

---

## 10. Suggested Order of Work

1. **Host hardening sweep:** add `probe()` timeout in `src/host/registry.ts` and audit bare `catch {}` / unbounded awaits in `src/host/`.
2. **`shell.doctor` upgrade:** stable diagnostic codes + `--json` structured output with remediation hints.
3. **Static AST manifest reader + `*.mod.{ts,svelte}` discovery:** add alongside existing `manifest.json` support (zero breaking changes), preserving `trustedRoots` vs. `userWritableRoots` and safe `id-clash` handling.
4. **`defineModule(manifest, ...)` + `commands` catalog:** zero-codegen TS handler checking + static catalog for the C CLI & launcher.
5. **Optional cleanup:** migrate tiny applet folders into `*.mod.svelte` files and add the Glance fallback chain once the paused [SURFACES.md](SURFACES.md) design resumes.

---

## 11. Open Decisions

- **Exact `probe()` timeout value** (e.g. 2s vs. `moduleStartTimeoutMs`).
- **Multi-target IPC shape** inside `manifest.commands` (nested targets map vs. splitting siblings).
- **Whether to migrate existing `manifest.json` folder modules** to `export const manifest` incrementally or keep both permanently.
- **Whether `surfaces` presence belongs in `manifest`** (lets hosts run the fallback chain without importing modules).
- **Flattening `meta.*` / `requires.capabilities` in a future schema v2** (currently deferred to avoid breaking 62 manifests).
