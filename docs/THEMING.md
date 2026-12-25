# Sauce Theming & Surface Architecture

> Module ↔ host contract (glance, actions, strip, card, view) lives in [SURFACES.md](SURFACES.md).

> **Core Rule:** Themes style **generic shell contracts & tokens** — never module internals.
> All 5 built-in themes currently have **0** module-specific selectors (`.media-*`, `.cdeck-*`, `.lnch-*`, `.notif-*`, `.dock-*`, `.bar-*`, `.cc-*`).

---

## 1. Layered Surface Abstraction

```
theme.json (tokens: material.*, stroke.*, shape.*, emphasis.*, palette.*)
   │
   ├──► src/host/theme-compiler.ts
   │      Compiles tokens → @define-color + :root --shell-* + generic contract CSS
   │
   ├──► src/ui/lib/surface-material.ts   (pure, zero-GTK token resolver)
   │      resolveSurfaceMaterial() → { finish, corner, radius, strokeWidth, rim, innerGlow }
   │
   ├──► src/ui/lib/gsk.ts                (pure GTK/GSK geometry helpers)
   │      gskStrokeOpposingGradient() — zero knowledge of themes or materials
   │
   ├──► src/ui/components/GlassRimOverlay.svelte
   │      Default `ui.surfaceOverlay` renderer (registered by HostApp.svelte at priority -100)
   │
   └──► src/ui/components/SurfaceFrame.svelte
          Generic `<overlay>` host reading `resolveLayerStack('ui.surfaceUnderlay')`
          and `resolveLayerStack('ui.surfaceOverlay')`
          Used by ControlTile, StatusPill, PanelShell, PopoverHeader, CC header buttons
```

Both `ui.surfaceUnderlay` (drawn **behind** content: paper grain, tint wash, drafting grid) and `ui.surfaceOverlay` (drawn **above** content: Fresnel rim, inner glow, foil sheen, noise) are **composable stacks** via `resolveLayerStack()`:

- If any entry has `priority >= 0`, **all** entries with `priority >= 0` render in ascending `order` — cleanly replacing the host fallback (`priority: -100`) while allowing multiple layers to stack together.
- If no style module registers a layer, fallback entries (`priority < 0`) render in ascending `order`.

```ts
import { registerSlot } from '#ui';

// Stack multiple independent style layers with zero widget edits:
const d1 = registerSlot('ui.surfaceUnderlay', grainSnippet, { id: 'my-style:grain', order: 0, priority: 0 });
const d2 = registerSlot('ui.surfaceOverlay', rimSnippet, { id: 'my-style:rim', order: 10, priority: 0 });
const d3 = registerSlot('ui.surfaceOverlay', sheenSnippet, { id: 'my-style:sheen', order: 20, priority: 0 });
```

---

## 2. `theme.json` Token Reference

### `palette` (dark / light)
Every semantic palette key is **always** emitted by `theme-compiler.ts` as both `@define-color` and `--shell-*` — even when a theme provides its own custom `theme.css` (guarded by `test/theme-semantic-tokens.test.mjs`).

| Token | CSS Variable | GTK `@define-color` | Notes |
|---|---|---|---|
| `bg`, `surface`, `card` | `--shell-bg`, `--shell-surface`, `--shell-card-bg` | — | Perceptual OKLCH elevation steps |
| `fg`, `muted` | `--shell-fg`, `--shell-fg-muted` | — | Primary & secondary text |
| `primary` | `--shell-primary` | `shell_primary` | Active fill / primary button |
| `onPrimary` | `--shell-on-primary` | — | Contrast-solved foreground on `primary` |
| `primaryContainer` | `--shell-primary-container` | `shell_primary_container` | Subtle tinted container |
| `secondary` | `--shell-secondary` | `shell_secondary` | Secondary accent |
| `info` | `--shell-info`, `--shell-info-bg` | — | Info semantic role (e.g. Wi-Fi, Dark Mode) |
| `success` | `--shell-success`, `--shell-good`, `--shell-success-bg` | `shell_success`, `success_color` | Success role (e.g. Battery, VPN) |
| `warning` | `--shell-warning`, `--shell-warn`, `--shell-warn-bg` | — | Warning role (e.g. Keep Awake, Night Light, Brightness) |
| `error` | `--shell-error`, `--shell-danger`, `--shell-danger-bg` | — | Danger role (e.g. DND, Focus Mode, critical Disk) |

### `material`, `shape`, `stroke`
Consumed by `resolveSurfaceMaterial()` (`src/ui/lib/surface-material.ts`) and shared across `GlassRimOverlay`, `Slider`, and `TileFillMeter`.

| Token | Type / Default | Purpose |
|---|---|---|
| `material.finish` | `'glass' \| 'matte' \| ...` | Enables glass rim & inner glow rendering when `'glass'` |
| `material.sheen` | `0..1` (`0`) | Scales opposing top/bottom Fresnel rim opacity |
| `material.glow` | `0..1` (`0`) | Scales soft white inset shadow / cushion |
| `material.rimAlpha` | `0..1` *(optional)* | Explicit override for top rim alpha (Stage 5.2 parity) |
| `material.innerRimAlpha` | `0..1` *(optional)* | Explicit override for inner glow alpha (Stage 5.2 parity) |
| `material.lightAngle` | `number` (`0`) | Studio light angle in degrees (`0` = vertical, e.g. `18` = diagonal specular catch) |
| `material.innerGlowMode` | `'light' \| 'dark'` (`'light'`) | Inset cushion polarity (white highlight vs subtle shadow for light/carved themes) |
| `shape.corner` | `'sharp' \| 'crisp' \| 'rounded' \| 'stadium'` | Corner geometry mode |
| `shape.radius` | `number` (`12`) | Base corner radius in px |
| `stroke.width` | `number` (`1`) | Hairline rim width (clamped `0.75–1.5px`) |

### `emphasis`
| Token | Values | Purpose |
|---|---|---|
| `emphasis.active` | `'fill' \| 'tonal' \| 'underline' \| 'left-bar' \| 'border' \| 'invert'` | How active controls stand out |
| `emphasis.contentTint` | `boolean` | Tints content surfaces subtly |
| `emphasis.chromaticBadges` | `boolean` | Enables colorful category badges in Settings |
| `emphasis.singleColorFamily` | `boolean` | Keeps theme monochromatic |
| `emphasis.semanticIcons` | `'active' \| 'always'` | `'active'`: semantic `tone-*` colors show only when active. `'always'`: resting tiles also keep their semantic icon color (labels stay crisp `--shell-fg`). |

---

## 3. Generic CSS Class Contract

Modules emit these role-based classes; themes style **only** these (plus standard GTK widgets like `button`, `entry`, `label`, `popover`, `searchbar`).

| Class | Role |
|---|---|
| `.shell-surface-compositor` | Compositor-backed outer surface (bar, dock stage, corner deck) — kept transparent so backdrop shaders show through |
| `.shell-surface-popover` | Floating popover / deck media / folder body |
| `.shell-card` | Elevated or inset card surface (notifications, panels, settings groups) |
| `.shell-panel-shell` | Root container of `PanelShell` (`.embedded-chromeless` strips outer border/bg/padding inside host containers) |
| `.shell-pill` / `.shell-pill-slot` | Bar & deck status pills and their slot wrappers |
| `.shell-page-dot` | Pagination dots |
| `.shell-dock-item` | Dock icon/stack/folder/trash button |
| `.shell-btn` / `.shell-btn-primary` / `.shell-icon-btn` | Standard, primary-accent, and circular icon buttons |
| `.shell-input-bare` | Embedded borderless text entry inside an already-styled search bar |
| `.shell-slider` | Seekbars & sliders |
| `.shell-num` | Tabular-numeral labels (`font-feature-settings: "tnum"`) |
| `.tone-info` · `.tone-secondary` · `.tone-success` · `.tone-warning` · `.tone-danger` | Semantic color role attached to controls/tiles |

---

## 4. Reusable Surface Primitives

Prefer these `#ui` primitives over hand-wrapping `<overlay>` / `<SurfaceFrame>` / `.shell-card` / `.tone-*`:

| Primitive | Purpose |
|---|---|
| `<SurfaceFrame>` | Composable `<overlay>` host mounting `ui.surfaceUnderlay` + `ui.surfaceOverlay` stacks |
| `<SurfaceButton>` | Accessible icon / pill / primary / standard button wrapped in `<SurfaceFrame>` (supports `tone`, `active`, `danger`) |
| `<SurfaceCard>` | `.shell-card` container wrapped in `<SurfaceFrame>` (supports `compact`, `active`, `tone`) |
| `<ToneBadge>` | Circular semantic icon badge driven strictly by `--shell-<tone>` and `emphasis.semanticIcons` |

## 5. Embedded Chromeless Panels

Hosts that already own outer card chrome and a header (e.g. Control Center's inline drawer) wrap content in:

```svelte
<PresentationScope mode="subpage" chromeless={true} headerSink={(h) => (inlineView = h)}>
	{@render renderDetailSurface(...)}
</PresentationScope>
```

Nested `PanelShell` components read `useEmbeddedChrome()` and `useViewHeaderSink()` (`src/ui/lib/presentation.ts`), suppress the duplicate `<PopoverHeader>`, add `.embedded-chromeless`, and publish a `ViewHeader` (`title`, `subtitle`, `icon`, `toggle`, `actions`) straight to the host's `<PopoverHeader>` (zero second row, zero opaque snippet hoisting). Legacy panels that still pass `headerActions` fall back to a compact toolbar.

---

## 5. Verification Checklist

- **Zero module-specific selectors:**
  ```bash
  grep -cE "\.(media|cdeck|lnch|notif|dock|bar|cc-)" ~/.config/sauce/style/themes/*/theme.css
  ```
- **Semantic token parity test:**
  ```bash
  node --test test/theme-semantic-tokens.test.mjs
  ```
- **Typecheck & build:**
  ```bash
  npm run typecheck && npm run build
  ```
