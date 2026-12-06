# Sauce Themability Rule — Never Hardcode Glass

Sauce is a fully themeable desktop shell (`src/styles/tokens.css` + `src/styles/themes/*.css` + user themes in `~/.config/shell/themes/*.css`). Glass is **one theme**, never a hardcoded assumption in modules, UI primitives, or settings.

## Mandatory Rules for All Module, UI, and Settings CSS (`src/modules/**/*.css`, `src/ui/**/*.css`, `src/settings/**/*.css`)

1. **No hardcoded glass backgrounds or translucent slabs**:
   - Never write raw `rgba(18, 22, 30, ...)`, `rgba(20, 24, 34, ...)`, `rgba(0, 0, 0, 0.2..0.7)`, or hardcoded hex dark/light surfaces (`#111`, `#1c1c20`, `#222226`).
   - Always use semantic surface tokens:
     - `var(--shell-glass-bar)` / `var(--shell-surface)` for bars & primary shells
     - `var(--shell-surface-popover)` for popovers, menus, and floating panels
     - `var(--shell-glass-modal)` for dialogs & overlays
     - `var(--shell-card-bg)` / `var(--shell-card-hover)` for cards and list rows
     - `var(--shell-well-bg)` for inset wells, inputs, and code/shortcut boxes
     - `var(--shell-pill-bg)` / `var(--shell-pill-hover-bg)` / `var(--shell-pill-active-bg)` for pills & chips
     - `var(--shell-scrim)` for modal backdrops

2. **No hardcoded frosted white/black tints or borders**:
   - Never write raw `rgba(255, 255, 255, 0.0x..0.2x)` for borders, dividers, hovers, or subtle fills (they vanish in Light mode and break High-Contrast & Solid themes).
   - Always use `var(--shell-border)`, `var(--shell-border-strong)`, `var(--shell-tint-1)` through `var(--shell-tint-5)`, `var(--shell-trough-bg)`, or `color-mix(in srgb, var(--shell-fg) X%, transparent)`.

3. **No hardcoded specular glass sheens or rim shadows**:
   - Never write raw `linear-gradient(..., rgba(255, 255, 255, ...))` or `box-shadow: inset 0 1px 0 rgba(255, 255, 255, ...)` in module/UI/settings CSS.
   - Always use `var(--shell-glass-sheen)` / `var(--shell-modal-sheen)` and `var(--shell-shadow-bar)` / `var(--shell-shadow-popover)` / `var(--shell-shadow-modal)` so solid, flat, or minimal themes can set them to `none`.

4. **Use semantic radius & typography tokens**:
   - Prefer `var(--shell-radius-bar)`, `var(--shell-radius-popover)`, `var(--shell-radius-modal)`, `var(--shell-radius-card)`, `var(--shell-radius-control)`, `var(--shell-radius-pill)`, `var(--shell-radius-xs)`, `var(--shell-radius-chip)` so sharp/square or ultra-rounded themes propagate everywhere.

5. **Where glass-specific CSS DOES belong**:
   - Only inside `src/styles/themes/glass.css` (and `src/styles/tokens.css` for default token fallbacks).
