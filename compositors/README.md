# Compositor Drop-In Configs

Optional compositor-specific layer rules, privacy rules, backdrop blur presets, and keybinds for **`sauce`**.
`sauce` works on any Wayland compositor supporting standard Wayland protocols (`ext-workspace-v1`, `zwlr_foreign_toplevel_manager_v1`, `ext-foreign-toplevel-list-v1`, `ext-background-effect-v1`, `wlr-layer-shell`, `ext-session-lock-v1`), and also works with bespoke compositor providers such as `niri`, `hyprland`, and `strata`.

## Available Configs

- **`niri/sauce.kdl`** — Layer blur, window rules, screencast block-out, and `Mod+...` binds for Niri (`v26.04+`):
  ```kdl
  include "sauce/sauce.kdl"
  ```
- **`hyprland/sauce.conf`** — Layer blur, `ignorezero`, `noscreenshare`, and `sauce` CLI keybinds for Hyprland:
  ```ini
  source = ~/.config/hypr/sauce.conf
  ```
- **`strata/sauce.kdl`** — Layer backdrop effects, screencast rules, and `sauce` CLI binds for Strata:
  ```kdl
  include "sauce/sauce.kdl"
  ```

## Unified Session Wrapper

Use `sauce-session [niri|hyprland|strata|auto]` (installed to `/usr/bin/sauce-session` or `~/.local/bin/sauce-session`) or select **Sauce (Niri)** / **Sauce (Hyprland)** / **Sauce (Strata)** in your display manager (`greetd` / GDM / SDDM).
