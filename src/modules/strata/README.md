# strata

Headless `compositor` capability provider integrating directly with Strata over async `$STRATA_SOCKET` NDJSON IPC (`outputs`, `windows`, `get`, `set`, `patch`, `action`, `watch`, `quit`).

**Kind:** Capability Provider · **Provides:** `compositor` (priority 110)

## Usage

Auto-resolved whenever `STRATA_SOCKET` (or `XDG_CURRENT_DESKTOP=strata` with a live `$XDG_RUNTIME_DIR/strata.$WAYLAND_DISPLAY.sock`) is active.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "strata": { "enabled": true } } }
```

## Files

- `index.svelte.ts`
- `ipc.ts`
- `manifest.json`
- `types.ts`
- `README.md`
