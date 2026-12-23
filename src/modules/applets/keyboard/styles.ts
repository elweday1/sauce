/**
 * Typed Style Rules for `applets/keyboard` (`src/modules/applets/keyboard/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: "button.kbd-pill", style: { minHeight: 28, minWidth: 28, padding: "0 8px" } },
	{ selector: ".kbd-code", style: { fontWeight: 700, fontSize: "var(--shell-text-sm)", letterSpacing: 0.4, fg: "var(--shell-fg)" } }
];
