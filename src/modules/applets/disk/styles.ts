/**
 * Typed Style Rules for `applets/disk` (`src/modules/applets/disk/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".disk-luks-drawer", style: { padding: "8px 10px", marginTop: 2, radius: "var(--shell-radius-control)", bg: "var(--shell-well-bg)", border: "1px solid var(--shell-border)" } },
	{ selector: ".disk-error-banner", style: { bg: "var(--shell-danger-bg)", border: "1px solid color-mix(in srgb, var(--shell-danger) 42%, transparent)" } },
	{ selector: ".disk-error-lbl", style: { fontSize: "var(--shell-text-sm)" } },
	{ selector: ".disk-health-row", style: { padding: "4px 6px", radius: "var(--shell-radius-xs)" } },
	{ selector: "progressbar.disk-progress trough, progressbar.disk-progress progress", style: { minHeight: 6, radius: "var(--shell-radius-track)" } },
	{ selector: "progressbar.disk-progress trough", style: { bg: "var(--shell-trough-bg)" } },
	{ selector: "progressbar.disk-progress.warn progress", style: { bgImage: "none", bg: "var(--shell-warn)" } },
	{ selector: "progressbar.disk-progress.danger progress", style: { bgImage: "none", bg: "var(--shell-danger)" } }
];
