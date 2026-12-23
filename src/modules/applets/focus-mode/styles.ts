/**
 * Typed Style Rules for `applets/focus-mode` (`src/modules/applets/focus-mode/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".fm-panel.standalone", style: { padding: 14 } },
	{ selector: ".fm-empty", style: { padding: "16px 12px" } },
	{ selector: "button.fm-pill.active, .fm-mode-icon.on", style: { bg: "var(--shell-pill-active-bg)", borderColor: "var(--shell-secondary)" } },
	{ selector: ".fm-badge-lbl", style: { fontWeight: 600, fontSize: "var(--shell-text-sm)", fg: "var(--shell-secondary)" } },
	{ selector: ".fm-rem-lbl", style: { fontSize: "var(--shell-text-xs)" } },
	{ selector: "button.fm-dur-btn", style: { minHeight: 28, padding: "0 6px" } },
	{ selector: "button.fm-mode-row", style: { padding: "6px 8px" } },
	{ selector: ".fm-mode-icon", style: { radius: "var(--shell-radius-icon)", bg: "var(--shell-tint-1)", border: "1px solid var(--shell-border)" } },
	{ selector: ".fm-mode-title", style: { fontWeight: 600, fg: "var(--shell-fg)" } }
];
