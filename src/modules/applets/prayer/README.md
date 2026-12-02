# prayer

Opt-in (`enabled: false` by default) Hijri date, full-month Aladhan prayer schedule, and next-prayer countdown.

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"prayer"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable prayer
sauce module disable prayer
```

## Surfaces

- `pill` → `PrayerPill.svelte`
- `panel` → `PrayerPanel.svelte`

## Dependencies

- **Optional capabilities:** `location`, `session`, `notifications`, `calendar`

## Files

- `PrayerPanel.svelte`
- `PrayerPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `prayer-store.svelte.ts`
- `style.css`
