/**
 * Shared popover sizing tokens. Panels pick one of two widths so adjacent
 * popovers don't visibly drift: compact (simple lists) or wide (dense layouts).
 */
export const POPOVER_WIDTH_COMPACT = 352;
export const POPOVER_WIDTH_WIDE = 396;

/**
 * Monitor-height-aware cap for a popover's scrolled body. `base` is the cap used
 * on tall monitors; on short ones it shrinks to leave room for bar + header chrome.
 */
export function popoverMaxBodyHeight(monitorHeight: number | undefined, base: number): number {
	const h = monitorHeight && monitorHeight > 0 ? monitorHeight : 1080;
	return Math.min(base, Math.max(220, Math.floor(h - 300)));
}
