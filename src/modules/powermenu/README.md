# powermenu

Floating session action overlay (Lock, Suspend, Reboot, Shut Down, Log Out) with keyboard mnemonics and async `systemd-logind` execution.

**Kind:** Surface / Overlay · **Surfaces:** `overlay`

## Usage

```bash
sauce --only powermenu            # run standalone
sauce module reload powermenu     # reload live
```

## Surfaces

- `overlay` → `PowerMenuOverlay.svelte`

## Dependencies

- **Optional capabilities:** `session`, `compositor`, `input-mode`

## IPC

- Target `powermenu`: `close`, `open`, `status`, `toggle`

```bash
sauce call powermenu status
```

## Files

- `PowerMenuOverlay.svelte`
- `deps.types.ts`
- `hold-fill.ts`
- `index.ts`
- `manifest.json`
- `state.svelte.ts`
- `style.css`
