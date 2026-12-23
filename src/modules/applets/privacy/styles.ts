/**
 * Typed Style Rules for `applets/privacy` (`src/modules/applets/privacy/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: ".priv-panel.standalone", style: { padding: 14 } },
	{ selector: "button.priv-pill", style: { minHeight: 28, padding: "0 8px" } },
	{ selector: "button.priv-pill.icon-only", style: { minWidth: 28, minHeight: 28, padding: 0 } },
	{ selector: ".priv-card", style: { padding: 6 } },
	{ selector: ".priv-divider", style: { minHeight: 1, margin: "2px 6px", bg: "var(--shell-border)" } },
	{ selector: ".priv-mic-icon", style: { fg: "var(--shell-warn)" } },
	{ selector: ".priv-cam-icon", style: { fg: "var(--shell-success)" } },
	{ selector: ".priv-screen-icon", style: { fg: "var(--shell-cap-lens)" } },
	{ selector: ".priv-badge-icon", style: { radius: "var(--shell-radius-icon, 999px)", bg: "var(--shell-tint-2)", border: "1px solid var(--shell-border)" } },
	{ selector: ".priv-mic-bg", style: { bg: "var(--shell-warn-bg)", borderColor: "color-mix(in srgb, var(--shell-warn) 38%, transparent)" } },
	{ selector: ".priv-cam-bg", style: { bg: "var(--shell-success-bg)", borderColor: "color-mix(in srgb, var(--shell-success) 38%, transparent)" } },
	{ selector: ".priv-screen-bg", style: { bg: "var(--shell-cap-lens-bg)", borderColor: "color-mix(in srgb, var(--shell-cap-lens) 38%, transparent)" } },
	{ selector: ".priv-loc-bg", style: { bg: "color-mix(in srgb, var(--shell-primary) 16%, transparent)", borderColor: "color-mix(in srgb, var(--shell-primary) 34%, transparent)" } },
	{ selector: ".priv-row-static, button.priv-row-trigger", style: { minHeight: 44, padding: "5px 6px" } },
	{ selector: "button.priv-row-trigger", style: { minWidth: 0, radius: "var(--shell-radius-inner, 11px)", bg: "transparent", bgImage: "none", border: "none", shadow: "none", fg: "var(--shell-fg)", transition: "background-color var(--shell-dur-fast) ease" } },
	{ selector: "button.priv-row-trigger:hover, .priv-app-row:hover", style: { bg: "var(--shell-tint-1)" } },
	{ selector: ".priv-row-title", style: { fontSize: "var(--shell-text-sm)", fontWeight: 600, fg: "var(--shell-fg)" } },
	{ selector: ".priv-inline-caret", style: { fg: "var(--shell-fg-muted)", opacity: 0.68 } },
	{ selector: "button.priv-action-chip", style: { minHeight: 26, minWidth: 0, padding: "0 10px", radius: "var(--shell-radius-chip, 999px)", bg: "var(--shell-tint-2)", bgImage: "none", border: "1px solid var(--shell-border)", shadow: "none", fg: "var(--shell-fg)", fontSize: "var(--shell-text-xs)", fontWeight: 600, transition: "background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease" } },
	{ selector: "button.priv-action-chip.compact", style: { minHeight: 24, padding: "0 9px" } },
	{ selector: "button.priv-action-chip:hover", style: { bg: "var(--shell-card-hover)", borderColor: "var(--shell-border-strong)" } },
	{ selector: "button.priv-action-chip.on", style: { bg: "var(--shell-pill-active-bg)", borderColor: "color-mix(in srgb, var(--shell-secondary) 48%, transparent)", fg: "var(--shell-secondary)" } },
	{ selector: "button.priv-action-chip.danger", style: { bg: "var(--shell-danger-bg)", borderColor: "color-mix(in srgb, var(--shell-danger) 36%, transparent)", fg: "var(--shell-danger)" } },
	{ selector: "button.priv-action-chip.danger:hover", style: { bg: "color-mix(in srgb, var(--shell-danger) 24%, transparent)", borderColor: "color-mix(in srgb, var(--shell-danger) 58%, transparent)" } },
	{ selector: "button.priv-action-chip:disabled", style: { opacity: 0.45 } },
	{ selector: ".priv-tray", style: { padding: 4, margin: "0 4px 2px 4px", radius: "var(--shell-radius-inner, 11px)", bg: "var(--shell-well-bg)" } },
	{ selector: ".priv-app-row", style: { minHeight: 32, padding: "3px 4px 3px 6px", radius: "var(--shell-radius-xs)", transition: "background-color var(--shell-dur-fast) ease" } },
	{ selector: ".priv-app-row.muted .priv-app-name", style: { fg: "var(--shell-fg-muted)" } },
	{ selector: ".priv-app-icon-box", style: { radius: "var(--shell-radius-xs, 8px)" } },
	{ selector: ".priv-app-name", style: { fontSize: "var(--shell-text-sm)", fontWeight: 500, fg: "var(--shell-fg)" } },
	{ selector: "button.priv-target-btn", style: { minHeight: 32, padding: "3px 8px 3px 6px", radius: "var(--shell-radius-xs)" } },
	{ selector: ".diff-no-color button.priv-action-chip.on", style: { border: "2px solid currentColor" } },
	{ selector: ".diff-no-color button.priv-action-chip.danger", style: { border: "2px dashed var(--shell-danger)" } },
	{ selector: ".tablet-mode button.priv-row-trigger, .tablet-mode button.priv-target-btn", style: { minHeight: 44 } },
	{ selector: ".tablet-mode button.priv-action-chip, .tablet-mode button.priv-action-chip.compact", style: { minHeight: 44, padding: "0 14px" } }
];
