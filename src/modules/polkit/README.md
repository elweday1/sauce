# polkit

Native `org.freedesktop.PolicyKit1` privilege authentication agent with action-detail inspection, multi-admin user picker, and 30-second timeout.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`

## Usage

```bash
sauce --only polkit            # run standalone
sauce module reload polkit     # reload live
```

## Surfaces

- `overlay` → `PolkitOverlay.svelte`

## Dependencies

- **Optional capabilities:** `session`, `input-mode`
- **Optional D-Bus:** `org.freedesktop.PolicyKit1` (system bus, polkitd): privilege authentication agent prompts

## IPC

- Target `polkit`: `cancel`, `demo`, `status`

```bash
sauce call polkit status
```

## Files

- `PolkitOverlay.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `polkit-agent.svelte.ts`
- `style.css`
