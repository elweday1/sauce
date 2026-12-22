export interface FloatingChromeConfig {
	readonly enabled: boolean;
	readonly showControls: boolean;
	readonly showResizeGrip: boolean;
	readonly autoHide: boolean;
}

export interface FloatingWindowLike {
	readonly id: number;
	readonly title?: string;
	readonly appId?: string;
	readonly focused?: boolean;
	readonly floating?: boolean;
	readonly fullscreen?: boolean;
	readonly sticky?: boolean;
	readonly aboveFullscreen?: boolean;
	readonly minimized?: boolean;
	readonly parentId?: number | null;
	readonly isModal?: boolean;
	readonly isPopupLike?: boolean;
}

function readBool(
	cfg: Record<string, unknown>,
	camel: string,
	kebab: string,
	fallback: boolean
): boolean {
	const raw = cfg[camel] ?? cfg[kebab];
	return typeof raw === 'boolean' ? raw : fallback;
}

export function parseFloatingChromeConfig(
	rawConfig: Record<string, unknown> | undefined
): FloatingChromeConfig {
	const cfg = rawConfig ?? {};
	return {
		enabled: readBool(cfg, 'enabled', 'enabled', true),
		showControls: readBool(cfg, 'showControls', 'show-controls', true),
		showResizeGrip: readBool(cfg, 'showResizeGrip', 'show-resize-grip', true),
		autoHide: readBool(cfg, 'autoHide', 'auto-hide', true)
	};
}

/** Returns true when a window should receive floating/PiP container chrome. */
export function isEligibleFloatingWindow(win: FloatingWindowLike | null | undefined): boolean {
	if (!win || !Number.isFinite(win.id) || win.id <= 0) return false;
	if (!win.floating || win.fullscreen || win.minimized) return false;
	// Never clutter transient popups, dialogs, or parent-anchored child windows.
	if (win.isPopupLike || win.isModal || (typeof win.parentId === 'number' && win.parentId > 0)) {
		return false;
	}
	return true;
}
