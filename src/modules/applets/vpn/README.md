# vpn

Toggleable NetworkManager VPN, WireGuard, and Tailscale tunnels with one-click Disconnect All.

**Kind:** Applet · **Surfaces:** `tile`, `panel`

## Usage

Place `"vpn"` in `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable vpn
sauce module disable vpn
```

## Surfaces

- `tile` → `VpnTile.svelte`
- `panel` → `VpnPanel.svelte`

## Dependencies

- **Requires capabilities:** `network`

## IPC

- Target `vpn`: `disconnectAll`, `list`, `toggle`

```bash
sauce call vpn toggle
```

## Files

- `VpnPanel.svelte`
- `VpnTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
