/**
 * Typed Style Rules for `applets/tray` (`src/modules/applets/tray/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic declarations compiled via
 * `compileStyleRules()` from `#ui`.
 */

import type { StyleRule } from '#ui';

export const appletStyles: readonly StyleRule[] = [
	{ selector: "box.shell-pill.tray-pill, box.tray-pill", style: { padding: "0 6px" } },
	{ selector: "menubutton.tray-overflow-btn", style: { bg: "transparent", bgImage: "none", border: "none", shadow: "none", padding: 0, margin: 0, minWidth: 0, minHeight: 0 } },
	{ selector: "button.tray-item-btn, menubutton.tray-overflow-btn > button, button.tray-grid-btn", style: { padding: 0, radius: "var(--shell-radius-icon)", bg: "transparent", bgImage: "none", border: "none", shadow: "none", fg: "var(--shell-fg)", transition: "background-color var(--shell-dur-fast, 140ms) ease" } },
	{ selector: "button.tray-item-btn, menubutton.tray-overflow-btn > button", style: { minWidth: 24, minHeight: 24 } },
	{ selector: "button.tray-grid-btn", style: { minWidth: 34, minHeight: 34 } },
	{ selector: "button.tray-item-btn:hover, menubutton.tray-overflow-btn > button:hover, button.tray-grid-btn:hover", style: { bg: "var(--shell-tint-3)" } },
	{ selector: "button.tray-item-btn:active, menubutton.tray-overflow-btn > button:active, button.tray-grid-btn:active", style: { bg: "var(--shell-tint-4)" } },
	{ selector: "popover.tray-overflow-popover > contents", style: { padding: 8, radius: "var(--shell-radius-popover)" } },
	{ selector: "popover.tray-overflow-popover .tray-panel", style: { padding: 4 } },
	{ selector: ".tray-panel.standalone", style: { padding: 14 } },
	{ selector: ".tray-mgr-row", style: { padding: 2, radius: "var(--shell-radius-control)" } },
	{ selector: ".tray-mgr-row.tray-row-disabled .tray-mgr-title", style: { fg: "var(--shell-fg-muted)" } },
	{ selector: "button.tray-mgr-main", style: { padding: "5px 7px" } },
	{ selector: "button.tray-tier-btn", style: { minWidth: 28, minHeight: 28 } },
	{ selector: ".tablet-mode button.tray-item-btn, .tablet-mode button.tray-tier-btn", style: { minWidth: 44, minHeight: 44 } }
];
