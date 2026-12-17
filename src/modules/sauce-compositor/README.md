# `sauce-compositor` Module

Tier-1 Wayland compositor capability provider (`provides: ["compositor"]`, `priority: 110`) for **`sauce-compositor`**, communicating strictly over `#sys/socket` JSON-RPC + NDJSON `EventStream`.

## Key Features

- **Zero KDL rewriting**: All configuration reads and mutations flow through atomic JSON-RPC calls (`GetState`, `PatchState` with `ephemeral: true` for 60fps interactive preview, `ApplyState`, `SaveState`, `RevertState`, `AddBind`, `RemoveBind`, `AddWindowRule`, `AddLayerRule`).
- **Full `CompositorContract` parity**: Implements reactive `outputs`, `workspaces`, `windows`, `columns`, `focusedOutput`, `focusedWindow`, `isFullscreen`, `overview`, `keyboardLayouts`, `outputConfig`, `screencast`, `colorPicker`, `windowCapture`, `keybinds`, `launchOrigins`, and `session`.
- **Event-driven shell hooks**:
  - `HotkeyOverlayRequested` → `keybinds-hud:open`
  - `ExitRequested` → `powermenu:open`
  - `ScreenshotRequested` → `capture:open`
  - `CustomBindTriggered` → `ctx.emit(topic)`
  - `GamingModeChanged` → `compositor:gaming-mode`
  - `StateChanged` → `compositor:state-changed`
- **Clean dormancy**: `probe()` returns `false` whenever `$SAUCE_COMPOSITOR_SOCKET` is absent, ensuring stock `niri` and `hyprland` fallback providers remain 100% untouched.

## Files

- `manifest.json` — Declarative module manifest (`priority: 110`, `provides: ["compositor"]`).
- `ipc.ts` — Async Unix socket JSON-RPC client and auto-reconnecting NDJSON `EventStream` subscriber over `#sys/socket`.
- `index.svelte.ts` — Reactive Svelte 5 `CompositorContract` provider, zero-KDL config bridge, and WM event-bus bridge.
- `types.ts` — Self-contained `CompositorContract` and live JSON-RPC state schema types.
