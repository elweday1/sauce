/**
 * Typed Style Rules for `applets/bg-apps` (`src/modules/applets/bg-apps/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".bgapps-count", style: { fontWeight: 700, fontSize: "var(--shell-text-sm)" } },
	{ selector: ".bgapps-row", style: { padding: "6px 8px", radius: "var(--shell-radius-control)", bg: "var(--shell-well-bg)", border: "1px solid var(--shell-border)", transition: "border-color var(--shell-dur-fast) ease" } },
	{ selector: ".bgapps-row:hover", style: { borderColor: "var(--shell-border-strong)" } },
	{ selector: ".bgapps-avatar", style: { radius: "var(--shell-radius-icon)", bg: "var(--shell-tint-1)" } },
	{ selector: ".bgapps-name", style: { fontWeight: 600, fg: "var(--shell-fg)" } },
	{ selector: "button.bgapps-kill-btn", style: { minHeight: 28, padding: "0 9px", fontSize: "var(--shell-text-sm)" } }
];
