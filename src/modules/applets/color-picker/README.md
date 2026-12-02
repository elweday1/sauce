# color-picker

Screen eyedropper with HEX/RGB/HSL/OKLCH copy buttons, recent color history, and WCAG contrast ratio checker.

**Kind:** Applet · **Surfaces:** `tile`, `panel`

## Usage

Place `"color-picker"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable color-picker
sauce module disable color-picker
```

## Surfaces

- `tile` → `ColorPickerTile.svelte`
- `panel` → `ColorPickerPanel.svelte`

## Dependencies

- **Optional capabilities:** `portal`, `compositor`

## IPC

- Target `color-picker`: `clear`, `history`, `pick`

```bash
sauce call color-picker pick
```

## Files

- `ColorPickerPanel.svelte`
- `ColorPickerTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
