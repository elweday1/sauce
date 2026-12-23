/**
 * Typed Style Rules for `applets/notes` (`src/modules/applets/notes/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".notes-panel.standalone", style: { padding: 14 } },
	{ selector: "button.notes-card", style: { bgImage: "none", transition: "background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1),\n\t\tborder-color var(--shell-dur-fast) ease,\n\t\ttransform var(--shell-dur-micro) cubic-bezier(0.2, 0, 0, 1)" } },
	{ selector: "button.notes-card:hover", style: { bg: "var(--shell-card-hover)", borderColor: "color-mix(in srgb, var(--shell-secondary) 40%, transparent)" } },
	{ selector: "button.notes-card:active", style: { bg: "color-mix(in srgb, var(--shell-primary) 26%, transparent)" } },
	{ selector: ".notes-item", style: { transition: "border-color var(--shell-dur-fast) ease" } },
	{ selector: ".notes-item:hover", style: { borderColor: "var(--shell-border-strong)" } },
	{ selector: ".notes-item-text", style: { fontSize: "var(--shell-text-md)", fg: "var(--shell-fg)" } },
	{ selector: ".notes-item-time", style: { fontSize: "var(--shell-text-xs)", fg: "var(--shell-fg-subtle)" } },
	{ selector: ".notes-undo-bar", style: { padding: "6px 10px", radius: "var(--shell-radius-control)", bg: "var(--shell-well-bg)", border: "1px solid color-mix(in srgb, var(--shell-secondary) 36%, transparent)" } },
	{ selector: ".notes-empty", style: { padding: "20px 14px" } }
];
