/**
 * Typed Style Rules for `applets/clock` (`src/modules/applets/clock/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".clock-pill-time", style: { fontWeight: 700 } },
	{ selector: ".clock-pill-date", style: { fg: "var(--shell-fg-muted)" } },
	{ selector: ".clock-dot-sep", style: { fg: "var(--shell-fg-subtle)", fontSize: "var(--shell-text-xs)" } },
	{ selector: ".clock-activity-chip", style: { bg: "var(--shell-pill-active-bg)", border: "1px solid var(--shell-border)", radius: "var(--shell-radius-chip)", padding: "1px 7px" } },
	{ selector: ".clock-activity-chip.danger", style: { bg: "var(--shell-danger-bg)", borderColor: "color-mix(in srgb, var(--shell-danger) 50%, transparent)", fg: "var(--shell-danger)" } },
	{ selector: ".clock-activity-chip.warn", style: { bg: "var(--shell-warn-bg)", borderColor: "color-mix(in srgb, var(--shell-warn) 50%, transparent)", fg: "var(--shell-warn)" } },
	{ selector: ".clock-activity-chip.good", style: { bg: "var(--shell-success-bg)", borderColor: "color-mix(in srgb, var(--shell-success) 50%, transparent)", fg: "var(--shell-success)" } },
	{ selector: ".clock-activity-lbl", style: { fontSize: "var(--shell-text-xs)", fontWeight: 600 } },
	{ selector: "button.shell-pill.clock-meeting-chip, .shell-bar-surface button.shell-pill.clock-meeting-chip", style: { bg: "var(--shell-pill-active-bg)", border: "1px solid color-mix(in srgb, var(--shell-secondary) 48%, transparent)" } },
	{ selector: "button.shell-pill.clock-meeting-chip:hover, .shell-bar-surface button.shell-pill.clock-meeting-chip:hover", style: { bg: "var(--shell-card-hover)", borderColor: "var(--shell-secondary)" } },
	{ selector: "button.shell-pill.clock-meeting-chip.accent, .shell-bar-surface button.shell-pill.clock-meeting-chip.accent", style: { bg: "color-mix(in srgb, var(--shell-primary) 54%, var(--shell-pill-active-bg))", borderColor: "var(--shell-secondary)" } },
	{ selector: ".clock-meeting-lbl", style: { fontSize: "var(--shell-text-sm)", fontWeight: 600, fg: "var(--shell-secondary)" } },
	{ selector: ".clock-empty-note", style: { fg: "var(--shell-fg-muted)", fontSize: "var(--shell-text-sm)", padding: "2px 0" } },
	{ selector: ".clock-status-error", style: { fg: "var(--shell-danger)" } }
];
