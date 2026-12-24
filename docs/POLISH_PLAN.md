> **Status:** `ACTIVE` — Next to execute · Part of the **2026-12 Polish & Dedupe Track** (see [ACTIVE.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/ACTIVE.md))

# Polish Pass Plan — `shell/` + `sauce-compositor`

**Generated:** 2026-12-23  
**Companions:**
- [DEDUPLICATION_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/DEDUPLICATION_AUDIT.md) — Structural & non-structural LOC reduction plan (`~34.5k–54.2k` structural + `~8k–15k` extra)
- [CONSISTENCY_AUDIT.md](file:///home/nasser/.gemini/antigravity/scratch/shell/docs/CONSISTENCY_AUDIT.md) — Colors, easing curves, durations, typography, styling/animation split

---

## 1. Crisp Rendering & Zero Blurry Halos *(High Priority)*
- [ ] **Physical-pixel snapping:** Snap settled transform translations and surface positions to physical pixels (`Math.round(v * scale) / scale`) to eliminate bilinear softness under fractional scaling.
- [ ] **Blur mask & rounded-clip parity:** Ensure `sauce-compositor` blur quads (`ext_background_effect_v1`) match the exact rounded corner radius and inset of the shell surface (no `1–2px` blurry halo bleeding past edges or lagging a frame during resize/reveal).
- [ ] **Stop nested double-blur / fake wallpaper blur:** Inside already-blurred top-level surfaces, remove static wallpaper texture sampling (`LiquidGlassBackdrop`) and use pure translucent tint + Fresnel rim (`1px` outer + `0.85px` inner).
- [ ] **Eliminate overlapping shadows:** Don't stack GTK `box-shadow` and compositor shadow/blur on the same edge.
- [ ] **Concentric corner radii:** Standardize `innerRadius = max(0, outerRadius - padding)`.

---

## 2. Compositor ↔ Shell Material & Motion Parity
- [ ] **One shared material & motion token source** consumed by both `sauce-compositor` and `shell/`:
  - Glass: `blurSigma`, `saturation`, `tintRgb`, `veilAlpha`, `rimAlpha`, `innerRimAlpha`, `cornerRadius`
  - Motion: `springResponse`, `springDamping`, `durationFast`, `durationBase`, `durationSlow`
- [ ] **Match analytical spring math:** Port the exact `response` / `damping` spring model from `sauce-compositor/src/animation/spring.rs` into `shell/`'s unified `Presence` controller.
- [ ] **Collapse easing & duration drift:** Replace the `8` distinct `cubic-bezier` curves → `3` tokens (`--ease-standard`, `--ease-enter`, `--ease-spring`) and `15+` ad-hoc ms values → `4` tokens (`0ms`, `120ms`, `180ms`, `260ms`).
- [ ] **Universal `reducedMotion` scaling:** Guarantee every CSS and JS animation routes through `scaleDuration` / `animationDurationFactor`.
- [ ] **GPU-thread hero morphs:**
  - [x] Dock minimize/restore wired through `sauce-compositor` `origin_rect` + `ipc_refresh_windows` + `WmBusClient` (live & verified 2026-12-23)
  - [ ] Tune minimize/restore curve (dedicated genie/scale-to-dock feel)
  - [ ] Wire **Launcher pill → panel** GPU morph via `origin_rect`

---

## 3. Token & Typography Cleanup
- [ ] **Replace hardcoded colors:** Clean top 5 offenders first (`tab-bar/style.css` `32`, `dock/styles.ts` `17`, `greeter/style.css` `13`, `media/styles.ts` `12`, `tablet-handle/style.css` `8`), then remaining CSS (`389` total) and TS/Svelte (`154` total).
- [ ] **Snap typography to 5-step scale:** Eliminate half-pixel `font-size` drift (`9.5px`, `10.5px`, `11.5px`, `12.5px`, `13.5px`).
- [ ] **Add invariant guard (`test/design-tokens.test.mjs`):** Block new raw `#hex`/`rgba()` outside theme files, unapproved `cubic-bezier` curves, half-pixel `font-size`, and `print()` calls in `src/modules/`.

---

## 4. Latency & Responsiveness *(Measured in Live `journalctl`)*
- [ ] **Launcher search spike:** Investigate & kill `[launcher] slow query "ant" (517ms)` (pre-normalized search index, zero per-keystroke allocations).
- [ ] **Startup/reload stall:** Trim `[shell] Event loop stall detected: 1356ms` observed during `sauce.service` restart.

---

## 5. Input, Focus & Dismissal Polish
- [ ] **Deterministic `Escape` layering:** Always dismiss *only* the topmost menu/popover/overlay — never close the parent window underneath.
- [ ] **Hover-grace reliability:** No orphaned tooltips, previews, or popovers on fast pointer exit across dock/bar.
- [ ] **Minimized window UX:** Add a clear visual indicator in the dock so minimized apps stand out at a glance.
- [ ] **Diagnose `Mod` key:** Check why `Mod` shortcuts (`Mod+Alt+M`, etc.) weren't firing in the user's session.

---

## 6. Light Mode, High Contrast, Multi-Monitor & RTL Readiness
- [ ] **Contrast & rim pass:** Verify legibility and Fresnel rim visibility across dark mode, light mode, and `high-contrast`.
- [ ] **Multi-monitor & fractional scale:** Verify popover clamping, anchor offsets, and blur alignment on secondary/vertical/HiDPI monitors.
- [ ] **RTL-safe foundations (full translations later):**
  - Do **not** translate strings yet (wait until after dedupe/consistency cleanup so we don't translate deleted code).
  - Use logical **`start` / `end`** edges in new `Surface` / `Placement` / panel primitives.
  - Avoid manual string concatenation for UI sentences.
  - Rely on GTK4 + Pango's built-in bidi shaping and mirroring.
