# bluetooth

Bluetooth adapter toggle, device discovery/connection management, peripheral battery levels, and live `org.bluez.Agent1` pairing prompts.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel` · **Settings page:** `connectivity/bluetooth`

## Usage

Place `"bluetooth"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable bluetooth
sauce module disable bluetooth
```

## Surfaces

- `pill` → `BluetoothPill.svelte`
- `tile` → `BluetoothTile.svelte`
- `panel` → `BluetoothPanel.svelte`

## Dependencies

- **Requires capabilities:** `bluetooth`

## Settings

Mounts its interactive panel under Settings → `connectivity/bluetooth`.

## Files

- `BluetoothPanel.svelte`
- `BluetoothPill.svelte`
- `BluetoothTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
