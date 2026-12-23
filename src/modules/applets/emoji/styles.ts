/**
 * Typed Style Rules for `applets/emoji` (`src/modules/applets/emoji/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: "button.em-cat-btn", style: { minHeight: 26, padding: "0 9px" } },
	{ selector: "button.em-cell-btn", style: { minWidth: 46, minHeight: 40, padding: 4, radius: "var(--shell-radius-control)", bg: "transparent", bgImage: "none", border: "1px solid transparent", shadow: "none", fg: "var(--shell-fg)", transition: "background-color var(--shell-dur-fast) ease,\n\t\tborder-color var(--shell-dur-fast) ease,\n\t\ttransform var(--shell-dur-micro) cubic-bezier(0.2, 0, 0, 1)" } },
	{ selector: "button.em-cell-btn:hover", style: { bg: "var(--shell-card-hover)", borderColor: "var(--shell-border-strong)" } },
	{ selector: "button.em-cell-btn:active", style: { bg: "var(--shell-tint-3)", borderColor: "var(--shell-secondary)", transform: "scale(0.94)" } },
	{ selector: ".em-glyph", style: { fontSize: 19 } }
];
