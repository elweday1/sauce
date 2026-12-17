import type { ContextMenuItem } from './types.ts';

export interface WindowDecorationTarget {
	readonly id?: number | string;
	readonly appId?: string | null;
	readonly title?: string | null;
}

export interface WindowAudioDecoration {
	readonly owned: boolean;
	readonly audible: boolean;
	readonly muted: boolean;
	readonly label?: string;
	readonly toggleMute?: () => void | Promise<void>;
}

export interface WindowDecoration {
	readonly iconPath?: string | null;
	readonly subtitle?: string | null;
	readonly loading?: boolean;
	readonly themeColor?: string | null;
	readonly badgeCount?: number;
	readonly badgeDot?: boolean;
	readonly statusIcon?: string | null;
	readonly statusTooltip?: string | null;
	readonly audio?: WindowAudioDecoration | null;
}

export interface WindowDecorator {
	readonly id: string;
	decorate?(win: WindowDecorationTarget): WindowDecoration | null | undefined;
	menuItems?(win: WindowDecorationTarget): ContextMenuItem[] | null | undefined;
}

const decorators = new Map<string, WindowDecorator>();
let revision = $state(0);

/** Registers a generic window decorator provider; returns an idempotent unsubscribe handle. */
export function registerWindowDecorator(decorator: WindowDecorator): () => void {
	if (!decorator?.id) return () => {};
	decorators.set(decorator.id, decorator);
	revision += 1;
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		if (decorators.get(decorator.id) === decorator) {
			decorators.delete(decorator.id);
			revision += 1;
		}
	};
}

/** Resolves merged reactive decoration metadata (icon, tint, badge, status indicator) for a window. */
export function resolveWindowDecoration(
	win: WindowDecorationTarget | null | undefined
): WindowDecoration {
	void revision;
	if (!win || decorators.size === 0) return {};

	let iconPath: string | null = null;
	let subtitle: string | null = null;
	let loading = false;
	let themeColor: string | null = null;
	let badgeCount = 0;
	let badgeDot = false;
	let statusIcon: string | null = null;
	let statusTooltip: string | null = null;
	let audio: WindowAudioDecoration | null = null;

	for (const decorator of decorators.values()) {
		if (typeof decorator.decorate !== 'function') continue;
		try {
			const res = decorator.decorate(win);
			if (!res) continue;
			if (!iconPath && typeof res.iconPath === 'string' && res.iconPath.trim()) {
				iconPath = res.iconPath.trim();
			}
			if (!subtitle && typeof res.subtitle === 'string' && res.subtitle.trim()) {
				subtitle = res.subtitle.trim();
			}
			if (res.loading) {
				loading = true;
			}
			if (!themeColor && typeof res.themeColor === 'string' && res.themeColor.trim()) {
				themeColor = res.themeColor.trim();
			}
			if (typeof res.badgeCount === 'number' && Number.isFinite(res.badgeCount) && res.badgeCount > badgeCount) {
				badgeCount = Math.round(res.badgeCount);
			}
			if (res.badgeDot) {
				badgeDot = true;
			}
			if (!statusIcon && typeof res.statusIcon === 'string' && res.statusIcon.trim()) {
				statusIcon = res.statusIcon.trim();
				statusTooltip =
					typeof res.statusTooltip === 'string' && res.statusTooltip.trim()
						? res.statusTooltip.trim()
						: null;
			}
			if (res.audio && (!audio || (res.audio.audible && !res.audio.muted && !(audio.audible && !audio.muted)))) {
				audio = res.audio;
			}
		} catch {
			// isolate failing decorators
		}
	}

	return {
		...(iconPath ? { iconPath } : {}),
		...(subtitle ? { subtitle } : {}),
		...(loading ? { loading } : {}),
		...(themeColor ? { themeColor } : {}),
		...(badgeCount > 0 ? { badgeCount } : {}),
		...(badgeDot ? { badgeDot } : {}),
		...(statusIcon ? { statusIcon, ...(statusTooltip ? { statusTooltip } : {}) } : {}),
		...(audio ? { audio } : {})
	};
}

/** Collects context menu items contributed by registered decorators for a compositor window. */
export function collectWindowMenuItems(
	win: WindowDecorationTarget | null | undefined
): ContextMenuItem[] {
	void revision;
	if (!win || decorators.size === 0) return [];
	const out: ContextMenuItem[] = [];
	for (const decorator of decorators.values()) {
		if (typeof decorator.menuItems !== 'function') continue;
		try {
			const items = decorator.menuItems(win);
			if (Array.isArray(items) && items.length > 0) {
				out.push(...items);
			}
		} catch {
			// isolate failing decorators
		}
	}
	return out;
}
