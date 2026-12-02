/**
 * Uniform Dark Mode Quick-Toggle Applet Module (`src/modules/applets/dark-mode/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Enhances `'portal'` and syncs with host theme snapshot + `theme:changed` events.
 * - ZERO import-time side effects.
 */

import type { PortalContract } from '#modules/xdg-portal/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface DarkModeConfig {
	lightStyle?: string;
}

export interface ThemeSnapshotLike {
	readonly style?: string;
	readonly activeStyle?: string;
	readonly isLight?: boolean;
	readonly darkMode?: boolean;
}

let activeCtx: ModuleContext<DarkModeConfig> | null = null;

export function getDarkModeContext(): ModuleContext<DarkModeConfig> | null {
	return activeCtx;
}

export function readThemeSnapshot(): ThemeSnapshotLike | null {
	const raw = (globalThis as Record<string, unknown>).__SHELL_THEME_SNAPSHOT__;
	if (raw && typeof raw === 'object') {
		return raw as ThemeSnapshotLike;
	}
	return null;
}

export function resolveIsLightTheme(
	snapshot: ThemeSnapshotLike | null | undefined,
	portalScheme?: string
): boolean {
	if (snapshot) {
		if (typeof snapshot.isLight === 'boolean') return snapshot.isLight;
		if (typeof snapshot.darkMode === 'boolean') return !snapshot.darkMode;
		const style = snapshot.style ?? snapshot.activeStyle;
		if (typeof style === 'string' && style.length > 0) {
			return style === 'glass-light' || style.endsWith('-light');
		}
	}
	return portalScheme === 'prefer-light';
}

export const darkModeModule: ModuleBehavior<DarkModeConfig> = {
	surfaces: {
		tile: () => import('./DarkModeTile.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	ipc(ctx) {
		return {
			toggle() {
				ctx.emit('theme:toggle-dark');
				const portal = ctx.useOptional<PortalContract>('portal');
				const isLight = resolveIsLightTheme(readThemeSnapshot(), portal?.colorScheme);
				return { dark: !isLight };
			},
			status() {
				const portal = ctx.useOptional<PortalContract>('portal');
				const snap = readThemeSnapshot();
				const isLight = resolveIsLightTheme(snap, portal?.colorScheme);
				return {
					dark: !isLight,
					isLight,
					style: snap?.style ?? snap?.activeStyle ?? null
				};
			}
		};
	}
};

export default darkModeModule;
