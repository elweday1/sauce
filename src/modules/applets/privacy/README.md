# privacy

Live microphone, camera, and screen-share indicators with Niri Dynamic Cast controls and quick privacy toggles.

**Kind:** Applet · **Surfaces:** `pill`, `panel` · **Settings page:** `security-privacy/privacy`

## Usage

Place `"privacy"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable privacy
sauce module disable privacy
```

## Surfaces

- `pill` → `PrivacyPill.svelte`
- `panel` → `PrivacyPanel.svelte`

## Dependencies

- **Optional capabilities:** `audio`, `compositor`, `location`

## IPC

- Target `privacy`: `castFocusedWindow`, `clearDynamicCast`, `killCameraShare`, `killLocationShare`, `resumeLocationShare`, `status`, `stopCast`, `toggleCameraBlock`, `toggleMicMute`, `toggleScreenBlock`

```bash
sauce call privacy status
```

## Settings

Mounts its interactive panel plus the owned `showAppNamesInTooltip` toggle under Settings → `security-privacy/privacy` (applies instantly to the pill tooltip).

## Files

- `PrivacyPanel.svelte`
- `PrivacyPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
