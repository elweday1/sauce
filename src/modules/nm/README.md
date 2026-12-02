# nm

Headless `network` capability provider talking directly to `org.freedesktop.NetworkManager` D-Bus (zero `nmcli` forks) for Wi-Fi, WPA3/802.1X/Hidden, hotspots, VPN/WireGuard/Tailscale, airplane mode, and captive portals.

**Kind:** Capability Provider · **Provides:** `network` (priority 50)

## Usage

Auto-resolved whenever an enabled module requests the `network` capability.

To force or disable this provider in `~/.config/shell/settings.json`:

```json
{ "modules": { "nm": { "enabled": true } } }
```

## Dependencies

- **Optional capabilities:** `bluetooth`
- **Optional D-Bus:** `org.freedesktop.NetworkManager` (system bus, NetworkManager): Wi-Fi, Ethernet, VPN, and WWAN management

## Files

- `deps.types.ts`
- `index.svelte.ts`
- `manifest.json`
- `types.ts`
