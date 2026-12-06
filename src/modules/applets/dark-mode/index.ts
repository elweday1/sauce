/**
 * Uniform Dark Mode Quick-Toggle Applet Module (`src/modules/applets/dark-mode/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Enhances `'portal'` and syncs with host theme snapshot + `theme:changed` events.
 * - ZERO import-time side effects.
 */

import type { PortalContract } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface DarkModeConfig {
	lightStyle?: string;
}

export interface ThemeSnapshotLike {
	readonly style?: string;
	readonly activeStyle?: string;
	readonly label?: string;
	readonly isLight?: boolean;
	readonly darkMode?: boolean;
	readonly snapshot?: ThemeSnapshotLike;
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

function unwrapThemeSnapshot(snapshot: ThemeSnapshotLike | null | undefined): ThemeSnapshotLike | null {
	if (!snapshot || typeof snapshot !== 'object') return null;
	if (
		typeof snapshot.isLight === 'boolean' ||
		typeof snapshot.darkMode === 'boolean' ||
		typeof snapshot.style === 'string' ||
		typeof snapshot.activeStyle === 'string'
	) {
		return snapshot;
	}
	if (snapshot.snapshot && typeof snapshot.snapshot === 'object') {
		return snapshot.snapshot;
	}
	return snapshot;
}

export function resolveSnapshotLabel(snapshot: ThemeSnapshotLike | null | undefined): string | null {
	if (!snapshot || typeof snapshot !== 'object') return null;
	const label = snapshot.label ?? snapshot.snapshot?.label;
	return typeof label === 'string' && label.length > 0 ? label : null;
}

export function resolveIsLightTheme(
	snapshot: ThemeSnapshotLike | null | undefined,
	portalScheme?: string
): boolean {
	const snap = unwrapThemeSnapshot(snapshot);
	if (snap) {
		if (typeof snap.isLight === 'boolean') return snap.isLight;
		if (typeof snap.darkMode === 'boolean') return !snap.darkMode;
		const style = snap.style ?? snap.activeStyle;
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
		function readStatus() {
			const portal = ctx.useOptional<PortalContract>('portal');
			const snap = unwrapThemeSnapshot(readThemeSnapshot());
			const isLight = resolveIsLightTheme(snap, portal?.colorScheme);
			return {
				dark: !isLight,
				isLight,
				style: snap?.style ?? snap?.activeStyle ?? null
			};
		}

		return {
			async toggle() {
				const before = readStatus();
				const portal = ctx.useOptional<PortalContract>('portal');

				if (!readThemeSnapshot()) {
					ctx.emit('theme:toggle-dark');
					if (!readThemeSnapshot() && portal) {
						const targetScheme = before.dark ? 'prefer-light' : 'prefer-dark';
						await portal.setColorScheme(targetScheme).catch((err) => {
							console.warn('[dark-mode] setColorScheme failed:', err);
						});
					}
					return readStatus();
				}

				if (ctx.scope?.disposed) {
					return before;
				}

				// Await the host's async `theme:changed` completion (bounded) so IPC returns post-toggle state.
				return await new Promise<ReturnType<typeof readStatus>>((resolve) => {
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | null = null;
					let unsub: (() => void) | null = null;
					let unsubScope: (() => void) | null = null;

					const finish = (snapOverride?: ThemeSnapshotLike | null) => {
						if (settled) return;
						settled = true;
						if (timer !== null) {
							clearTimeout(timer);
							timer = null;
						}
						unsub?.();
						unsub = null;
						unsubScope?.();
						unsubScope = null;
						if (snapOverride) {
							const activePortal = ctx.useOptional<PortalContract>('portal');
							const unwrapped = unwrapThemeSnapshot(snapOverride);
							const isLight = resolveIsLightTheme(unwrapped, activePortal?.colorScheme);
							resolve({
								dark: !isLight,
								isLight,
								style: unwrapped?.style ?? unwrapped?.activeStyle ?? null
							});
						} else {
							resolve(readStatus());
						}
					};

					unsub = ctx.on('theme:changed', (payload) => {
						const snap =
							payload && typeof payload === 'object' ? (payload as ThemeSnapshotLike) : null;
						finish(snap);
					});

					unsubScope = ctx.scope?.add(() => finish()) ?? null;

					timer = setTimeout(() => {
						finish();
					}, 500);

					try {
						ctx.emit('theme:toggle-dark');
					} catch (err) {
						console.warn('[dark-mode] theme:toggle-dark emit failed:', err);
						finish();
					}
				});
			},
			status() {
				return readStatus();
			}
		};
	}
};

export default darkModeModule;
