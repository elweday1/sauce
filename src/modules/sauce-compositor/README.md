# `sauce-compositor` Module

Tier-1 Wayland compositor capability provider (`provides: ["compositor"]`, `priority: 110`) for **`sauce-compositor`**, communicating strictly over `#sys/socket` JSON-RPC + NDJSON `EventStream`.

## Key Features

- **Zero KDL rewriting**: All configuration reads and mutations flow through atomic JSON-RPC calls (`GetState`, `PatchState` with `ephemeral: true` for 60fps interactive preview, `ApplyState`, `SaveState`, `RevertState`, `AddBind`, `RemoveBind`, `AddWindowRule`, `AddLayerRule`).
- **Full `CompositorContract` parity**: Implements reactive `outputs`, `workspaces`, `windows`, `columns`, `focusedOutput`, `focusedWindow`, `isFullscreen`, `overview`, `keyboardLayouts`, `outputConfig`, `screencast`, `colorPicker`, `windowCapture`, `keybinds`, `launchOrigins`, and `session`.
- **Phase 2 Hybrid WM APIs**: `setWindowSticky`, `toggleWindowSticky`, `toggleWindowAboveFullscreen`, `setWorkspaceLayout` (`scroll-horizontal` | `scroll-vertical` | `split-tree` | `floating`), `cycleWorkspaceLayout`, `toggleScratchpad`, `moveWindowToScratchpad`, `listScratchpads`, `minimizeWindow` (with optional `targetRect`), `unminimizeWindow`, `toggleDwt`, `setDwt`, `setGamingMode`, `getGamingMode`, plus reactive `gamingModeActive`, `dwtEnabled`, `minimizedWindowIds`, and per-workspace `layoutMode`.
- **Phase 3 Programmable GLSL Shader Pipeline & Luminance Probes**: `setShader(slot, spec)`, `clearShader(slot)`, `listShaders()`, `registerLuminanceProbe(id, rect)`, `unregisterLuminanceProbe(id)`.
- **Event-driven shell hooks**:
  - `HotkeyOverlayRequested` → `keybinds-hud:open`
  - `ExitRequested` → `powermenu:open`
  - `ScreenshotRequested` → `capture:open`
  - `CustomBindTriggered` → `ctx.emit(topic)`
  - `GamingModeChanged` → `compositor:gaming-mode`
  - `StateChanged` → `compositor:state-changed`
  - `WorkspaceLayoutChanged` → `compositor:workspace-layout`
  - `ScratchpadToggled` → `compositor:scratchpad`
  - `DwtToggled` → `compositor:dwt`
  - `MinimizedWindowsChanged` → `compositor:minimized`
  - `ShaderUpdated` → `compositor:shader-updated`
  - `BackdropLuminanceChanged` → `compositor:backdrop-luminance`
- **Clean dormancy**: `probe()` returns `false` whenever `$SAUCE_COMPOSITOR_SOCKET` is absent, ensuring stock `niri` and `hyprland` fallback providers remain 100% untouched.

## Running & Testing

### 1. Nested inside your current Wayland session (safe, zero disruption to `niri.service`)

```bash
# Launch sauce-compositor nested inside your existing Niri/Hyprland session:
/home/nasser/.gemini/antigravity/scratch/sauce-compositor/target/release/sauce-compositor

# In another terminal, inspect or hot-configure live over IPC:
sauce-compositor get-state
sauce-compositor bind "Super+Space" --emit "launcher:toggle" && sauce-compositor save
sauce-compositor ctl set-workspace-layout split-tree
sauce-compositor ctl shader set backdrop --file /home/nasser/.gemini/antigravity/scratch/sauce-compositor/shaders/liquid-glass.frag
```

### 2. Standalone Wayland session alongside `sauce.service`

1. Install the `sauce-compositor` binary into `$PATH` (e.g. `~/.local/bin/sauce-compositor`).
2. Start a dedicated session from a TTY or display manager (`sauce-compositor --session`).
3. `sauce-compositor` exports `SAUCE_COMPOSITOR_SOCKET=$XDG_RUNTIME_DIR/sauce-compositor.sock` into the session environment; when `sauce.service` starts, `sauce-compositor` (`priority: 110`) automatically activates instead of `niri` (`priority: 100`).
4. Switching back to your existing Niri session leaves `SAUCE_COMPOSITOR_SOCKET` unset, so this module stays dormant and stock `src/modules/niri/` takes over seamlessly.

## Files

- `manifest.json` — Declarative module manifest (`priority: 110`, `provides: ["compositor"]`).
- `ipc.ts` — Async Unix socket JSON-RPC client and auto-reconnecting NDJSON `EventStream` subscriber over `#sys/socket`.
- `index.svelte.ts` — Reactive Svelte 5 `CompositorContract` provider, zero-KDL config bridge, and WM event-bus bridge.
- `types.ts` — Self-contained `CompositorContract`, Phase 2 hybrid WM, and Phase 3 shader pipeline types.
