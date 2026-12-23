# bg-apps

Background Apps monitor (`org.freedesktop.background.Monitor`) listing headless portal/Flatpak apps with one-click termination.

**Kind:** Applet · **Surfaces:** `pill`, `tile`, `panel`

## Usage

Place `"bg-apps"` in `bar` (`start` / `center` / `end`) or `control-center` (`tiles`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable bg-apps
sauce module disable bg-apps
```

## Surfaces

- `pill` → `BgAppsPill.svelte`
- `tile` → `BgAppsTile.svelte`
- `panel` → `BgAppsPanel.svelte`

## Dependencies

- **Requires capabilities:** `portal`

## Options

- `alwaysShowTile` (`boolean`, default `false`): Keep the Control Center tile visible even when zero background apps are running.

## IPC

- Target `bg-apps`: `kill`, `list`

```bash
sauce call bg-apps list
```

## Files

- `BgAppsPanel.svelte`
- `BgAppsPill.svelte`
- `BgAppsTile.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
