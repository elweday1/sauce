# keybinds-hud

Searchable keybind cheat-sheet overlay reading live compositor bindings (Niri KDL parser with `include` resolution) alongside shell shortcuts.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`

## Usage

```bash
sauce --only keybinds-hud            # run standalone
sauce module reload keybinds-hud     # reload live
```

## Surfaces

- `overlay` → `KeybindsHudOverlay.svelte`

## Dependencies

- **Optional capabilities:** `compositor`, `input-mode`

## IPC

- Target `keybinds-hud`: `close`, `open`, `toggle`

```bash
sauce call keybinds-hud toggle
```

## Files

- `KeybindsHudOverlay.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
