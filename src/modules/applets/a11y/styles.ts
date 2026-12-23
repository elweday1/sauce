/**
 * Typed Style Rules for `applets/a11y` (`src/modules/applets/a11y/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: "button.a11y-pill.active", style: { bg: "var(--shell-pill-active-bg)", borderColor: "var(--shell-secondary)" } },
	{ selector: ".a11y-portal-hint", style: { padding: "0 4px", fontSize: "var(--shell-text-xs)" } }
];
