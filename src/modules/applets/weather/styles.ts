/**
 * Typed Style Rules for `applets/weather` (`src/modules/applets/weather/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".weather-pill-temp, .weather-tile-cond", style: { fontSize: "var(--shell-text-sm)", fontWeight: 600 } },
	{ selector: ".weather-tile-cond", style: { fg: "var(--shell-fg)" } },
	{ selector: ".weather-status-banner", style: { bg: "var(--shell-warn-bg)", border: "1px solid color-mix(in srgb, var(--shell-warn) 55%, transparent)" } },
	{ selector: ".weather-status-banner.error", style: { bg: "var(--shell-danger-bg)", border: "1px solid color-mix(in srgb, var(--shell-danger) 55%, transparent)" } },
	{ selector: ".weather-status-banner.info", style: { bg: "var(--shell-info-bg)", border: "1px solid color-mix(in srgb, var(--shell-info) 40%, transparent)" } },
	{ selector: ".weather-hour-col", style: { padding: "6px 4px", radius: "var(--shell-radius-inner)" } },
	{ selector: ".weather-hour-col.now", style: { bg: "color-mix(in srgb, var(--shell-primary) 24%, transparent)", border: "1px solid color-mix(in srgb, var(--shell-secondary) 28%, transparent)" } },
	{ selector: ".weather-temp-track, .weather-temp-fill", style: { minHeight: 5, radius: "var(--shell-radius-track)" } },
	{ selector: ".weather-temp-track", style: { minWidth: 56, bg: "var(--shell-trough-bg)" } },
	{ selector: ".weather-temp-fill", style: { bgImage: "linear-gradient(90deg, var(--shell-primary), var(--shell-secondary))" } },
	{ selector: ".weather-loading-card, .weather-empty-card", style: { padding: "20px 14px" } },
	{ selector: ".weather-tile-tall", style: { padding: "12px 14px" } },
	{ selector: ".weather-tile-icon", style: { fg: "var(--shell-primary)" } },
	{ selector: ".weather-tile-loc, .weather-tile-meta", style: { fontSize: "var(--shell-text-xs)", fg: "var(--shell-fg-muted)" } },
	{ selector: ".weather-tile-loc", style: { fontWeight: 600 } },
	{ selector: ".weather-tile-meta", style: { fontWeight: 500 } },
	{ selector: ".weather-tile-temp", style: { fontSize: 22, fontWeight: 700, fg: "var(--shell-fg)" } }
];
