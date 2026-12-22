/**
 * Generic Container Chrome Protocol Helpers (`src/ui/lib/container-chrome.ts`).
 *
 * Bridges `<ContainerChrome>` to the native `ext_container_chrome_v1` Wayland protocol
 * in `wayland_blur.c` via `GtkWidget.name` (never `GtkWindow.title`) and the `"chrome"`
 * GActionGroup (`chrome.start-move`, `chrome.start-resize`).
 */

import GLib from 'gi://GLib';

export const ContainerChromeAnchor = {
	TOP: 1,
	BOTTOM: 2,
	LEFT: 4,
	RIGHT: 8
} as const;

export const ContainerChromeResizeEdge = {
	TOP: 1,
	BOTTOM: 2,
	LEFT: 4,
	RIGHT: 8,
	TOP_LEFT: 5,
	BOTTOM_LEFT: 6,
	TOP_RIGHT: 9,
	BOTTOM_RIGHT: 10
} as const;

export type ContainerChromeEdgeName = 'top' | 'bottom' | 'left' | 'right';

export type ContainerChromeAnchorInput = number | readonly ContainerChromeEdgeName[];

export type ContainerChromeTarget =
	| { readonly columnId: number }
	| { readonly windowId: number };

export type ContainerChromeMargin =
	| number
	| {
			readonly top?: number;
			readonly right?: number;
			readonly bottom?: number;
			readonly left?: number;
	  };

export interface ContainerChromeLayoutSpec {
	readonly target: ContainerChromeTarget;
	readonly anchor?: ContainerChromeAnchorInput;
	readonly margin?: ContainerChromeMargin;
	/** `0` = zero-reflow overlay, `> 0` = reserve px along anchored edge, `-1` = full-container overlay. */
	readonly exclusive?: number;
	/** Fuse seamlessly inside the container's outer border/focus-ring/corner-radius when flush. */
	readonly mergeFrame?: boolean;
	/** Relative stacking order among attachments on the same container (higher renders on top). */
	readonly zOrder?: number;
}

export interface ContainerChromeHandle {
	/**
	 * Hands off an active pointer/touch drag to the compositor's native interactive `MoveGrab`.
	 * Pass `targetWindowId = 0` (default) to move the attached window or active window of the column,
	 * or pass a specific window ID (e.g. a tab) to tear it out directly into a live move grab.
	 */
	startMove(targetWindowId?: number): boolean;
	/**
	 * Hands off an active pointer/touch drag to the compositor's native interactive `ResizeGrab`.
	 * `edges` uses `ContainerChromeResizeEdge` bitmask values.
	 */
	startResize(edges: number): boolean;
}

export function resolveChromeAnchorBits(input: ContainerChromeAnchorInput | undefined): number {
	if (typeof input === 'number' && Number.isFinite(input)) {
		return Math.trunc(input) & 0x0f;
	}
	if (!Array.isArray(input)) {
		return ContainerChromeAnchor.TOP | ContainerChromeAnchor.LEFT | ContainerChromeAnchor.RIGHT;
	}
	let bits = 0;
	for (const edge of input) {
		if (edge === 'top') bits |= ContainerChromeAnchor.TOP;
		else if (edge === 'bottom') bits |= ContainerChromeAnchor.BOTTOM;
		else if (edge === 'left') bits |= ContainerChromeAnchor.LEFT;
		else if (edge === 'right') bits |= ContainerChromeAnchor.RIGHT;
	}
	return bits;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const num = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.max(min, Math.min(max, Math.round(num)));
}

/**
 * Encodes a container chrome specification into the `GtkWidget.name` wire format consumed by
 * `wayland_blur.c`:
 * `container-chrome:<col|win>:<id>:<anchor>:<mt>:<mr>:<mb>:<ml>:<excl>:<merge>:<z>`
 */
export function formatContainerChromeName(spec: ContainerChromeLayoutSpec): string {
	const isCol = 'columnId' in spec.target;
	const kind = isCol ? 'col' : 'win';
	const rawId = isCol ? spec.target.columnId : spec.target.windowId;
	const id = Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : 0;
	const anchor = resolveChromeAnchorBits(spec.anchor);

	const m = spec.margin;
	const mt = clampInt(typeof m === 'number' ? m : m?.top, 0, -512, 512);
	const mr = clampInt(typeof m === 'number' ? m : m?.right, 0, -512, 512);
	const mb = clampInt(typeof m === 'number' ? m : m?.bottom, 0, -512, 512);
	const ml = clampInt(typeof m === 'number' ? m : m?.left, 0, -512, 512);

	const excl = clampInt(spec.exclusive, 0, -1, 512);
	const merge = spec.mergeFrame ? 1 : 0;
	const z = clampInt(spec.zOrder, 0, -1000, 1000);

	return `container-chrome:${kind}:${id}:${anchor}:${mt}:${mr}:${mb}:${ml}:${excl}:${merge}:${z}`;
}

export function triggerChromeStartMove(widget: any, targetWindowId = 0): boolean {
	if (!widget || typeof widget.activate_action !== 'function') return false;
	try {
		const id = Number.isFinite(targetWindowId) && targetWindowId > 0 ? Math.trunc(targetWindowId) : 0;
		return Boolean(widget.activate_action('chrome.start-move', GLib.Variant.new_uint64(id)));
	} catch {
		return false;
	}
}

export function triggerChromeStartResize(widget: any, edges: number): boolean {
	if (!widget || typeof widget.activate_action !== 'function') return false;
	const mask = Math.trunc(edges) & 0x0f;
	if (mask === 0) return false;
	try {
		return Boolean(widget.activate_action('chrome.start-resize', GLib.Variant.new_uint32(mask)));
	} catch {
		return false;
	}
}
