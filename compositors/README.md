# Compositor Drop-In Configs

Optional compositor-specific rules, keybinds, and shader configs for `shell`.
`shell` works out of the box on any Wayland compositor via standard protocols (`ext-workspace-v1`, `zwlr_foreign_toplevel_manager_v1`, `ext-foreign-toplevel-list-v1`, `ext-background-effect-v1`, `wlr-layer-shell`, `ext-session-lock-v1`); drop-in files here add compositor-specific bindings, layer rules, and visual polish.

## Available Configs

- **`niri/shell.kdl`** — Layer rules, window rules, popup rules, and `Mod+...` shell keybinds for Niri. Include from `~/.config/niri/config.kdl`:
  ```kdl
  include "shell/shell.kdl"
  ```

Future compositor configs (e.g. `hyprland/`, `sway/`, `river/`) live alongside `niri/` under this directory.
