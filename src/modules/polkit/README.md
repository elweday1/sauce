# polkit

Native `org.freedesktop.PolicyKit1` privilege authentication agent with action-detail inspection, multi-admin user picker, multi-step PAM support, and 30-second timeout.

**Kind:** Headless Service · **Emits:** `prompt` (rendered by `notifications`)

## Usage

```bash
sauce --only polkit            # run standalone
sauce module reload polkit     # reload live
```

## Events

- Registers `prompt` (`retain: true`, `singleton: true`, `sensitive: true`) and updates the active prompt handle in place with identity switching and expandable action details.

## Dependencies

- **Optional capabilities:** `session`, `input-mode`
- **Optional D-Bus:** `org.freedesktop.PolicyKit1` (system bus, polkitd): privilege authentication agent prompts

## IPC

- Target `polkit`: `cancel`, `demo`, `status`

```bash
sauce call polkit status
```

## Files

- `README.md`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `polkit-agent.svelte.ts`
