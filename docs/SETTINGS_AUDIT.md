> **Status:** `ACTIVE` — Settings audit & rewrite plan · Part of the **2026-12 Polish & Dedupe Track** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Settings Audit & Rewrite Plan — `shell/` + `sauce-compositor`

**Generated:** 2026-12-23  
**Companions:**
- [ARCHITECTURE_V2.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ARCHITECTURE_V2.md) — North star architecture (everything is a module, 4 verbs, `style` owns blur/glass)
- [POLISH_PLAN.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/POLISH_PLAN.md) — Polish pass checklist
- [CONSISTENCY_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CONSISTENCY_AUDIT.md) — Hardcoded color/easing/duration/font drift

---

## 1. The Core Problem
The **visual design and section layout** of Settings are strong — keep them. What's broken is the **wiring underneath**:
- Some settings only toggle CSS classes that don't actually propagate.
- Some settings write to theme tokens, some to `ctx.config`, some to compositor IPC, and some touch **multiple places** that drift out of sync.
- Modules listen to inconsistent events, so changing a setting frequently appears to do nothing until a full restart.

---

## 2. Measured Evidence

### A. Fragmented Config Listening in `shell/src/`
- `src/host/settings.ts` — **`1,558 LOC`** (plus `settings-ops.ts`, `semantic-settings.ts`, and `src/ui/lib/module-config.svelte.ts` `138 LOC`)
- **`27`** manual `host:setting-changed` listeners across `src/modules/`
- **`19`** manual `host:config-applied` listeners across `src/modules/`
- Only **`4`** modules actually use the existing `useModuleConfig` helper:
  - `src/modules/applets/focus-mode/index.ts`
  - `src/modules/audio/input/index.ts`
  - `src/modules/dictation/index.ts`
  - `src/modules/screen-time/index.ts`

**Impact:** Modules react to one event and miss the other, or read `camelCase` while settings writes `kebab-case`, causing silent no-ops.

### B. `sauce-compositor` Config Coverage Gap
On disk (`/home/nasser/.config/sauce/wm/`), the compositor exposes **6 files / 14 top-level sections**:

| File | Sections | Current `config-patch.ts` (`150 LOC`) Coverage |
|---|---|---|
| `appearance.json` | `animations`, `shaders` | Partial (`buildAnimationsPatch` has only `off` + `slowdown`; `shaders` mostly via `buildThemeStatePatch`) |
| `keybinds.json` | `keybinds` | Helper exists (`buildBindSpec`) |
| `layout.json` | `input`, `layout`, `overview`, `gaming_mode` | Partial (`buildInputPatch` only; **`layout`, `overview`, `gaming_mode` missing**) |
| `outputs.json` | `outputs` | Covered (`applyOutputPatch`) |
| `rules.json` | `window_rules`, `layer_rules` | **Missing** |
| `session.json` | `workspaces`, `scratchpads`, `environment` | **Missing** |

### C. Why Theme / CSS Settings Fail Silently
With `4` competing styling paths (`31` `.css`, `17` `styles.ts`, `11` inline `style=`, `88` `desktopStyle.getToken`), `389` hardcoded CSS colors, and `154` hardcoded TS/Svelte colors, flipping a theme or appearance setting only updates the subset of surfaces that actually read the token.

---

## 3. Clean Target Model (Rewrite Direction)

Align settings completely with [ARCHITECTURE_V2.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ARCHITECTURE_V2.md):

1. **One write path, one live source of truth:**
   - Every setting has **one owner** (either a module's reactive `State` or a compositor config section).
   - No setting writes directly to ad-hoc CSS classes or mutates 3 stores at once.
   - `style` modules own visual appearance (including **blur, glass, rims, shaders**) — changing a visual setting updates the active `style` module's tokens, and *both* `shell/` and `sauce-compositor` react automatically.
2. **One reactive reader (`useModuleConfig`):**
   - Migrate all remaining modules off manual `host:setting-changed` / `host:config-applied` listeners so every setting applies **live with zero restart**.
3. **Full compositor settings parity:**
   - Extend `config-patch.ts` (or generate from the compositor's schema) so **all 14 sections** in `/home/nasser/.config/sauce/wm/` have clean typed read/write bindings: `animations` (full per-type springs), `shaders`, `layout`, `overview`, `gaming_mode`, `window_rules`, `layer_rules`, `workspaces`, `scratchpads`, `environment`, `outputs`, `input`, `keybinds`.
4. **Keep the good Settings UI, prune broken/redundant controls:**
   - Every control shown in Settings must pass a **live round-trip check**: change → persists to disk → live visual/behavioral effect without restart → survives `sauce.service` restart.
   - Remove or mark clearly any control whose backing setting is broken, unimplemented, or duplicated in two sections.
5. **Audit every Settings pane for completeness:**
   - Trim bloated/noisy sections and fill real gaps (especially compositor `layout`, `animations`, `window_rules`, `scratchpads`, `gaming_mode`, and per-module `style` vs `script` toggles).

---

## 4. Recommended Execution Order

1. **Audit & classify every existing control** (Working live · Needs restart · Broken/no-op · Duplicate) — delete/fix dead CSS-only toggles immediately.
2. **Standardize on `useModuleConfig`** across active modules (eliminates the `27`/`19` split-listener drift).
3. **Wire full `sauce-compositor` section coverage** (`layout`, `overview`, `gaming_mode`, `animations`, `shaders`, `window_rules`, `layer_rules`, `scratchpads`, `workspaces`, `environment`).
4. **Connect visual settings strictly to `style` module tokens** (single feed into both `shell/` and `sauce-compositor`).
5. **Add `sauce shell.doctor` check** verifying settings keys match live owners (zero orphaned controls).
