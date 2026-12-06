# wifi

Wi-Fi network scanner and connection dialog supporting WPA2/WPA3, 802.1X Enterprise, hidden SSIDs, QR sharing, hotspot, and captive portal detection.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel` · **Settings page:** `connectivity/wifi`

## Usage

Place `"wifi"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable wifi
sauce module disable wifi
```

## Surfaces

- `pill` → `WifiPill.svelte`
- `tile` → `WifiTile.svelte`
- `panel` → `WifiPanel.svelte`

## Dependencies

- **Requires capabilities:** `network`
- **Optional capabilities:** `input-mode`

## Settings

Mounts its interactive panel under Settings → `connectivity/wifi`.

## Files

- `WifiPanel.svelte`
- `WifiPill.svelte`
- `WifiTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
