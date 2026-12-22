export type TabletHandleVisibility = 'tablet' | 'always';
export type TabletHandlePosition = 'top' | 'bottom';

export interface TabletHandleConfig {
	readonly enabled: boolean;
	readonly visibility: TabletHandleVisibility;
	readonly position: TabletHandlePosition;
	readonly showOnTiled: boolean;
	readonly showOnFloating: boolean;
}

export interface TabletWindowLike {
	readonly id: number;
	readonly title?: string;
	readonly appId?: string;
	readonly workspaceId?: number | null;
	readonly output?: string | null;
	readonly focused?: boolean;
	readonly floating?: boolean;
	readonly fullscreen?: boolean;
	readonly sticky?: boolean;
	readonly minimized?: boolean;
	readonly parentId?: number | null;
	readonly isModal?: boolean;
	readonly isPopupLike?: boolean;
}

export interface TabletWorkspaceLike {
	readonly id: number;
	readonly idx?: number;
	readonly output?: string | null;
	readonly active?: boolean;
	readonly focused?: boolean;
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

export function parseTabletHandleConfig(
	rawConfig: Record<string, unknown> | undefined
): TabletHandleConfig {
	const cfg = rawConfig ?? {};
	const visibility: TabletHandleVisibility = cfg.visibility === 'always' ? 'always' : 'tablet';
	const position: TabletHandlePosition = cfg.position === 'bottom' ? 'bottom' : 'top';
	return {
		enabled: readBool(cfg, 'enabled', 'enabled', true),
		visibility,
		position,
		showOnTiled: readBool(cfg, 'showOnTiled', 'show-on-tiled', true),
		showOnFloating: readBool(cfg, 'showOnFloating', 'show-on-floating', true)
	};
}

export function isEligibleTabletHandleWindow(
	win: TabletWindowLike | null | undefined,
	cfg: TabletHandleConfig,
	activeWorkspaceIds: ReadonlySet<number>
): boolean {
	if (!win || !Number.isFinite(win.id) || win.id <= 0) return false;
	if (win.fullscreen || win.minimized) return false;
	if (win.isPopupLike || win.isModal || (typeof win.parentId === 'number' && win.parentId > 0)) {
		return false;
	}
	if (win.floating && !cfg.showOnFloating) return false;
	if (!win.floating && !cfg.showOnTiled) return false;
	if (
		!win.sticky &&
		activeWorkspaceIds.size > 0 &&
		typeof win.workspaceId === 'number' &&
		!activeWorkspaceIds.has(win.workspaceId)
	) {
		return false;
	}
	return true;
}

export function findAdjacentWorkspaceId(
	workspaces: readonly TabletWorkspaceLike[],
	win: TabletWindowLike,
	delta: -1 | 1
): number | null {
	if (typeof win.workspaceId !== 'number') return null;
	const sameOut = workspaces
		.filter((ws) => !win.output || !ws.output || ws.output === win.output)
		.sort((a, b) => (a.idx ?? a.id) - (b.idx ?? b.id));
	const idx = sameOut.findIndex((ws) => ws.id === win.workspaceId);
	if (idx < 0) return null;
	const next = sameOut[idx + delta];
	return next ? next.id : null;
}
