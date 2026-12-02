# weather

Open-Meteo weather forecast using native `Soup.Session` with persisted units and metered-network awareness.

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"weather"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable weather
sauce module disable weather
```

## Surfaces

- `pill` → `WeatherPill.svelte`
- `panel` → `WeatherPanel.svelte`

## Dependencies

- **Optional capabilities:** `location`, `session`, `network`, `calendar`

## Files

- `WeatherPanel.svelte`
- `WeatherPill.svelte`
- `deps.types.ts`
- `index.ts`
- `manifest.json`
- `style.css`
- `weather-store.svelte.ts`
