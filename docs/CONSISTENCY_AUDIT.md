> **Status:** `ACTIVE` — Measured drift · Part of the **2026-12 Polish & Dedupe Track** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Consistency & Tokenization Audit — `shell/`

**Generated:** 2026-12-23  
**Scope:** `/home/nasser/.gemini/antigravity/scratch/shell/src/`  
**Companion doc:** [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md)

This audit captures **divergence** — places where the shell does the **same thing in different ways**, hardcodes its own colors/sizes/borders/animations instead of using tokens, or splits one behavior across incompatible systems. These inconsistencies aren't always textual duplicates, but they are the **#1 source of visual drift and subtle UX bugs**.

---

## 1. What's Already Working Well (Credit Where Due)
- CSS custom properties (`var(--...)`) are used **`2,927`** times across `src/`.
- Raw `border-radius: Npx` literals in CSS are almost gone (only **`3`** left: `2× 0px`, `1× 12px`).
- `console.log(` count in `src/modules/` is **`0`**.
- `GLib.timeout_add` is down to **`1`** in `src/modules/`.

---

## 2. Executive Summary

| Category | Measured Drift | Target Token / Standard | Primary Bug / UX Impact |
|---|---|---|---|
| **Colors** | `389` hardcoded `#hex`/`rgba()` in CSS (`142` distinct) + `154` in `src/modules/` TS/Svelte | Semantic tokens (`--surface-*`, `--fg-*`, `--accent-*`, `--border-*`) | Broken light/dark, high-contrast & theme-pack overrides |
| **Motion Curves** | `8` distinct `cubic-bezier(...)` curves | 3 curves: `--ease-standard`, `--ease-enter`, `--ease-spring` (or Gsk springs) | Surfaces feel like they belong to different OSes |
| **Motion Durations** | `184` `transition:` rules; `15+` ad-hoc ms values (`90`, `95`, `110`, `120`, `130`, `150`, `160`, `175`, `185`, `190`, `220`, `420`, `650`, `850ms`) | 4 tokens: `--dur-instant` (`0ms`), `--dur-fast` (`120ms`), `--dur-base` (`180ms`), `--dur-slow` (`260ms`) | Inconsistent feel + `reducedMotion` misses hardcoded CSS rules |
| **Typography (`font-size`)** | `12+` values with half-pixel drift (`9.5`, `10`, `10.5`, `11`, `11.5`, `12`, `12.5`, `13`, `13.5`, `14`, `15`, `28px`) | 5-step scale (`--text-xs`..`--text-display`) | Uneven optical rhythm between bar, dock, panels & popovers |
| **Styling Pipelines** | `31` `.css` files + `17` `styles.ts` files + `11` inline `style=` + `88` `desktopStyle.getToken` | One token source feeding one stylesheet pipeline | Theme switches take 4 paths; styles drift silently |
| **Animation Pipelines** | CSS `transition` (`184`) + `reveal-child` (`44`) + `animatePopover` (`20`) + `createModalTransition` (`5`) + `edgeReveal` (`57`) | One `Presence` spring driver + compositor-driven `origin_rect` morphs | Mid-flight reversal jumps & split-brain timing |
| **Timers** | `198` `setTimeout` + `10` `setInterval` + `1` `timeout_add` | Scope-owned timers via `ProviderLifecycle` / `Presence` | Post-unmount callbacks & leaked timers |
| **Logging** | `37` `console.warn` + `8` `console.error` + `3` `print()` | Structured prefixed logger with module tag | Harder diagnostics & stray stdout noise |

---

## 3. Detailed Findings

### A. Hardcoded Colors (`389` in CSS + `154` in TS/Svelte)
`142` distinct raw color literals exist in `.css` files alone. Top offenders:
- `src/modules/tab-bar/style.css` — **`32`**
- `src/modules/dock/styles.ts` — **`17`**
- `src/modules/greeter/style.css` — **`13`**
- `src/modules/media/styles.ts` — **`12`**
- `src/modules/tablet-handle/style.css` — **`8`**
- `src/modules/wallpaper/style.css` — **`3`**
- `src/modules/radial-menu/style.css` — **`3`**
- `src/modules/audio/style.css` — **`1`**

**Fix:** Replace every raw `#hex`/`rgba()` outside theme definitions with semantic surface/ink/rim/accent tokens (or `color-mix(in srgb, var(--token) N%, transparent)`). Add a lint/test invariant failing on raw colors in `src/modules/`.

---

### B. Easing Curves & Animation Durations (The "Feels Off" Problem)
**8 distinct `cubic-bezier` curves** currently ship:
- `cubic-bezier(0.2, 0, 0, 1)` — **`68`** uses *(already the dominant standard — keep as `--ease-standard`)*
- `cubic-bezier(0.22, 1, 0.36, 1)` — **`10`** uses *(merge into `--ease-enter`)*
- `cubic-bezier(0.16, 1, 0.3, 1)` — **`7`** uses *(merge into `--ease-enter`)*
- `cubic-bezier(0.4, 0, 1, 1)` — **`4`** uses *(exit curve)*
- `cubic-bezier(0.22, 1.35, 0.36, 1)` — **`2`** uses *(overshoot)*
- `cubic-bezier(0.2, 0.9, 0.3, 1)` — **`2`** uses
- `cubic-bezier(0.4, 0, 0.2, 1)` — **`1`** use
- `cubic-bezier(0.34, 1.45, 0.64, 1)` — **`1`** use

**Ad-hoc durations in CSS:**
- `0ms` (`16`), `120ms` (`8`), `220ms` (`4`), `190ms` (`4`), `160ms` (`4`), `95ms` (`3`), `175ms` (`3`), `650ms` (`2`), `185ms` (`2`), `150ms` (`2`), `130ms` (`2`), `110ms` (`2`), `90ms` (`1`), `850ms` (`1`), `420ms` (`1`).

**Fix:**
1. Collapse to **4 duration tokens** + **3 easing tokens** (or analytical springs for interactive surfaces).
2. Route all durations through `scaleDuration` / `animationDurationFactor` so `reducedMotion` and animation speed scaling work **everywhere** with zero exceptions.

---

### C. Half-Pixel Typography Drift (`font-size`)
Current CSS `font-size` distribution:
- `12px` (`20`), `11px` (`13`), `13px` (`11`), `10px` (`10`), `14px` (`4`), `11.5px` (`4`), `9.5px` (`3`), `15px` (`3`), `13.5px` (`3`), `12.5px` (`3`), `10.5px` (`3`), `28px` (`2`).

**Fix:** Snap everything to a **5-step token scale** (`--text-2xs: 10px`, `--text-xs: 11px`, `--text-sm: 12px`, `--text-md: 13px`, `--text-lg: 15px`, plus `--text-display: 28px`). Eliminates subtle fuzziness and mismatched baselines between pills, badges, and menus.

---

### D. Four Competing Styling Paths
Currently modules style themselves through **4 different mechanisms**:
- **`31` `.css` files** (legacy modules)
- **`17` `styles.ts` files** (control sample: `control-center`, `media`, `dock`, `applets/*`)
- **`11` inline `style=` attributes** in `.svelte` files
- **`88` `desktopStyle.getToken(...)` calls** in TS

**Impact:** Every theme change or contrast tweak has to stay consistent across 4 representations.
**Fix:** Pick one canonical path (finish migrating remaining `.css` → `styles.ts` *or* stay pure CSS with strict tokens) and ban inline `style=` except for truly dynamic runtime geometry/values.

---

### E. Five Competing Animation Systems (Biggest Bug Source)
The same kind of UI element animates via completely different mechanisms:
- CSS `transition:` (`184` rules)
- `Gtk.Revealer` / `reveal-child` (`44` bindings)
- `animatePopover` (`20` calls)
- `createModalTransition` (`5` calls)
- `edgeReveal` (`57` refs)

**Impact:** Reversing an animation mid-flight jumps whenever CSS + `reveal-child` + `setTimeout` disagree.
**Fix:** Standardize on one **`Presence`** state machine (`hidden → entering → open → exiting`) backed by either `'gsk-spring'` (local 120–180 Hz) or `'compositor-morph'` (GPU-thread `origin_rect` shader, like the minimize/restore morph).

---

### F. Timers & Error Handling
- **`198` raw `setTimeout`**, **`10` `setInterval`**, **`1` `timeout_add`** in `src/modules/`.
- Most aren't tied to an automatic abort/dispose scope.
- **`972` `try {` blocks** and **`721` `typeof ... === 'function'` guards** (see [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md) Section 7) hide genuine contract mismatches.

**Fix:**
- Route module timers through `ProviderLifecycle` / `Presence` so teardown is guaranteed.
- Add a CI/test check prohibiting raw `setTimeout` for UI hide/unmount logic.

---

## 4. Suggested Quick Wins (Enforceable Invariants)

1. **Add a single `test/design-tokens.test.mjs` guard** that flags:
   - New raw `#hex`/`rgba()` outside theme files
   - New `cubic-bezier(...)` outside the 3 approved curves
   - New half-pixel `font-size` values (`9.5px`, `10.5px`, `11.5px`, `12.5px`, `13.5px`)
   - New `print(` calls in `src/modules/`
2. **Clean the top 5 color offenders first:** `tab-bar/style.css`, `dock/styles.ts`, `greeter/style.css`, `media/styles.ts`, `tablet-handle/style.css` (82 of the hardcoded hits in just 5 files).
3. **Collapse the 8 `cubic-bezier` curves down to 3 tokens** in one mechanical pass — instant visual consistency across the entire desktop.
