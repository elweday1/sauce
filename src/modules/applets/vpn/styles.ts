/**
 * Typed Style Rules for `applets/vpn` (`src/modules/applets/vpn/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".vpn-panel.standalone", style: { padding: 14 } },
	{ selector: ".vpn-empty-state", style: { padding: "18px 14px" } },
	{ selector: ".vpn-error-banner", style: { bg: "var(--shell-danger-bg)", border: "1px solid color-mix(in srgb, var(--shell-danger) 55%, transparent)" } },
	{ selector: ".vpn-name", style: { fontWeight: 600, fg: "var(--shell-fg)" } },
	{ selector: "button.vpn-disconnect-all", style: { minHeight: 28, padding: "0 10px", fontSize: "var(--shell-text-sm)" } }
];
