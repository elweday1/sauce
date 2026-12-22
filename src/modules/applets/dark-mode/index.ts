import type { PortalContract } from './deps.types.ts';
import { createModuleSlot, type ModuleBehavior } from '#host';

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

const slot = createModuleSlot<DarkModeConfig>();
export const getDarkModeContext = slot.get;

export function readThemeSnapshot(): ThemeSnapshotLike | null {
	const raw = (globalThis as Record<string, unknown>).__SHELL_THEME_SNAPSHOT__;
	return raw && typeof raw === 'object' ? (raw as ThemeSnapshotLike) : null;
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
	return snapshot.snapshot && typeof snapshot.snapshot === 'object' ? snapshot.snapshot : snapshot;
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
		if (typeof style === 'string' && style.length > 0) return style === 'paper' || style.endsWith('-light');
	}
	return portalScheme === 'prefer-light';
}

export const darkModeModule: ModuleBehavior<DarkModeConfig> = {
	surfaces: { tile: () => import('./DarkModeTile.svelte').then((m) => m.default) },
	start: slot.bind,
	ipc(ctx) {
		const readStatus = (snapOverride?: ThemeSnapshotLike | null) => {
			const portal = ctx.useOptional<PortalContract>('portal');
			const snap = unwrapThemeSnapshot(snapOverride ?? readThemeSnapshot());
			const isLight = resolveIsLightTheme(snap, portal?.colorScheme);
			return { dark: !isLight, isLight, style: snap?.style ?? snap?.activeStyle ?? null };
		};

		return {
			async toggle() {
				const before = readStatus();
				const portal = ctx.useOptional<PortalContract>('portal');
				if (!readThemeSnapshot()) {
					ctx.emit('theme:toggle-dark');
					if (!readThemeSnapshot() && portal) {
						await portal
							.setColorScheme(before.dark ? 'prefer-light' : 'prefer-dark')
							.catch((err) => console.warn('[dark-mode] setColorScheme failed:', err));
					}
					return readStatus();
				}
				if (ctx.scope?.disposed) return before;

				return await new Promise<ReturnType<typeof readStatus>>((resolve) => {
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | null = null;
					let unsub: (() => void) | null = null;
					let unsubScope: (() => void) | null = null;

					const finish = (snapOverride?: ThemeSnapshotLike | null) => {
						if (settled) return;
						settled = true;
						if (timer !== null) clearTimeout(timer);
						unsub?.();
						unsubScope?.();
						resolve(readStatus(snapOverride));
					};

					unsub = ctx.on('theme:changed', (payload) =>
						finish(payload && typeof payload === 'object' ? (payload as ThemeSnapshotLike) : null)
					);
					unsubScope = ctx.scope?.add(() => finish()) ?? null;
					timer = setTimeout(() => finish(), 500);
					try {
						ctx.emit('theme:toggle-dark');
					} catch (err) {
						console.warn('[dark-mode] theme:toggle-dark emit failed:', err);
						finish();
					}
				});
			},
			status: () => readStatus()
		};
	}
};

export default darkModeModule;
