/**
 * Typed Style Rules for `applets/workspaces` (`src/modules/applets/workspaces/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: "box.shell-pill.ws-track", style: { minHeight: 28, padding: 2, radius: "var(--shell-radius-pill)" } },
	{ selector: "box.shell-pill.ws-track.vertical", style: { minWidth: 28, minHeight: 0, padding: 2 } },
	{ selector: ".ws-segment", style: { padding: 0, radius: "var(--shell-radius-pill)", bg: "transparent", border: "none", transition: "background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1)" } },
	{ selector: ".ws-segment.active", style: { bg: "color-mix(in srgb, var(--shell-tint-2) 90%, transparent)" } },
	{ selector: ".ws-segment.urgent, button.ws-empty-btn.urgent", style: { shadow: "inset 0 0 0 1px color-mix(in srgb, var(--shell-error) 75%, transparent)", bg: "color-mix(in srgb, var(--shell-error) 18%, var(--shell-pill-bg))" } },
	{ selector: "button.ws-idx-btn, button.ws-empty-btn, button.ws-icon-btn, button.ws-app-chip", style: { minWidth: 22, minHeight: 22, padding: 0, radius: "var(--shell-radius-chip)", bg: "transparent", bgImage: "none", border: "none", shadow: "none", fg: "var(--shell-fg-muted)", transition: "opacity var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), box-shadow var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), transform var(--shell-dur-micro) cubic-bezier(0.2, 0, 0, 1)" } },
	{ selector: "button.ws-overflow-btn", style: { padding: "0 5px", fg: "var(--shell-fg-muted)" } },
	{ selector: "button.ws-idx-btn:hover, button.ws-empty-btn:hover, button.ws-icon-btn:hover", style: { bg: "var(--shell-tint-2)", fg: "var(--shell-fg)" } },
	{ selector: "button.ws-idx-btn:active, button.ws-empty-btn:active, button.ws-icon-btn:active", style: { transform: "scale(0.93)" } },
	{ selector: "button.ws-idx-btn.active", style: { bg: "color-mix(in srgb, var(--shell-primary) 16%, transparent)", fg: "var(--shell-fg)", fontWeight: 700 } },
	{ selector: "button.ws-empty-btn.active, button.ws-icon-btn.active", style: { bg: "color-mix(in srgb, var(--shell-primary) 18%, var(--shell-tint-2))", shadow: "inset 0 0 0 1px color-mix(in srgb, var(--shell-primary) 32%, transparent)", fg: "var(--shell-fg)", fontWeight: 700 } },
	{ selector: "button.ws-idx-btn.active:hover, button.ws-empty-btn.active:hover, button.ws-icon-btn.active:hover", style: { bg: "color-mix(in srgb, var(--shell-primary) 24%, var(--shell-tint-2))", fg: "var(--shell-fg)" } },
	{ selector: ".ws-idx-label", style: { fontSize: "var(--shell-text-xs)", fontWeight: 600, fg: "var(--shell-fg-muted)", opacity: 0.78 } },
	{ selector: ".ws-idx-label.active", style: { fg: "color-mix(in srgb, var(--shell-primary) 70%, var(--shell-fg))", fontWeight: 700, opacity: 1 } },
	{ selector: "button.ws-idx-btn:hover .ws-idx-label, button.ws-empty-btn:hover .ws-idx-label", style: { opacity: 1, fg: "var(--shell-fg)" } },
	{ selector: ".ws-apps-row", style: { bg: "transparent" } },
	{ selector: "button.ws-app-chip", style: { fg: "var(--shell-fg)", opacity: 0.58 } },
	{ selector: "button.ws-app-chip.ws-active", style: { opacity: 0.68 } },
	{ selector: "button.ws-app-chip:hover", style: { opacity: 1, bg: "var(--shell-tint-2)" } },
	{ selector: "button.ws-app-chip:active", style: { transform: "scale(0.92)" } },
	{ selector: "button.ws-app-chip.focused", style: { opacity: 1, bg: "color-mix(in srgb, var(--shell-fg) 16%, var(--shell-tint-3))", shadow: "inset 0 0 0 1px color-mix(in srgb, var(--shell-primary) 58%, transparent)" } },
	{ selector: "button.ws-app-chip.focused.has-label", style: { padding: "0 7px 0 4px" } },
	{ selector: "button.ws-app-chip.focused:hover", style: { bg: "color-mix(in srgb, var(--shell-fg) 22%, var(--shell-tint-3))" } },
	{ selector: "button.ws-app-chip.urgent", style: { opacity: 1, bg: "var(--shell-danger-bg)", shadow: "inset 0 0 0 1px color-mix(in srgb, var(--shell-danger) 60%, transparent)" } },
	{ selector: ".ws-icon-clip", style: { radius: "var(--shell-radius-xs)" } },
	{ selector: ".ws-monogram", style: { radius: "var(--shell-radius-xs)", bg: "color-mix(in srgb, var(--shell-primary) 18%, var(--shell-tint-2))" } },
	{ selector: ".ws-monogram-lbl", style: { fontSize: "var(--shell-text-xs)", fontWeight: 800, fg: "var(--shell-fg)" } },
	{ selector: ".ws-focused-app", style: { fontSize: "var(--shell-text-sm)", fontWeight: 600, fg: "var(--shell-fg)" } },
	{ selector: ".ws-count-badge", style: { fontSize: "calc(var(--shell-font-size) * 0.58)", fontWeight: 700, minWidth: 11, minHeight: 11, padding: "0 2px", radius: "var(--shell-radius-chip)", fg: "var(--shell-fg)", bg: "color-mix(in srgb, var(--shell-surface-solid) 88%, transparent)", border: "1px solid var(--shell-border)" } },
	{ selector: ".ws-count-badge.focused", style: { bg: "color-mix(in srgb, var(--shell-primary) 24%, var(--shell-surface-solid))", borderColor: "color-mix(in srgb, var(--shell-primary) 44%, transparent)", fg: "var(--shell-fg)" } },
	{ selector: ".ws-float-dot", style: { minWidth: 4, minHeight: 4, radius: "var(--shell-radius-chip)", bg: "var(--shell-secondary)" } },
	{ selector: ".ws-urgent-tag", style: { padding: "0 4px", radius: "var(--shell-radius-chip)", bg: "var(--shell-danger-bg)", border: "1px solid var(--shell-danger)" } },
	{ selector: ".ws-urgent-text", style: { fontSize: "var(--shell-text-xs)", fontWeight: 800, fg: "var(--shell-danger)" } },
	{ selector: ".ws-pop-group.active", style: { borderColor: "color-mix(in srgb, var(--shell-primary) 48%, transparent)" } },
	{ selector: ".ws-pop-group.urgent", style: { border: "2px solid var(--shell-danger)" } },
	{ selector: "button.ws-pop-ws-btn", style: { padding: "2px 4px", radius: "var(--shell-radius-xs)", bg: "transparent", bgImage: "none", border: "none", shadow: "none", fg: "var(--shell-fg)", transition: "background-color var(--shell-dur-fast) ease" } },
	{ selector: "button.ws-pop-ws-btn:hover", style: { bg: "var(--shell-tint-2)" } },
	{ selector: ".ws-empty-state", style: { padding: "16px 12px" } }
];
