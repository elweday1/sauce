# emoji

Searchable picker for 220+ Emoji, Nerd Font glyphs, and Material Symbols with recent usage history.

**Kind:** Applet · **Surfaces:** `pill`, `panel`

## Usage

Place `"emoji"` in `bar` (`start` / `center` / `end`) inside `~/.config/shell/settings.json`, or toggle live:

```bash
sauce module enable emoji
sauce module disable emoji
```

## Surfaces

- `pill` → `EmojiPill.svelte`
- `panel` → `EmojiPanel.svelte`

## IPC

- Target `emoji`: `recent`, `clearRecent`, `toggle`

```bash
sauce call emoji toggle
```

## Files

- `EmojiPanel.svelte`
- `EmojiPill.svelte`
- `emoji-data.ts`
- `index.ts`
- `manifest.json`
- `styles.ts` *(typed `StyleRule[]` compiled via `#ui` `compileStyleRules()` — no module `.css` file)*
