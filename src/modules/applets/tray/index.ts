import { getGI } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';
import type { TrayContract, TrayIconPixmap } from './types.ts';
import { createSniTray } from './sni.svelte.ts';

export type {
	TrayContract,
	TrayIconPixmap,
	TrayItemInfo,
	TrayItemVisibility,
	TrayMenuEntry,
	TrayService
} from './types.ts';
export { createSniTray } from './sni.svelte.ts';

export interface TrayModuleConfig {
	maxVisible?: number;
}

let activeCtx: ModuleContext<TrayModuleConfig> | null = null;
let activeTray: TrayContract | null = null;
const pixmapCache = new WeakMap<TrayIconPixmap, any>();

/** Returns the active module context while the tray module is started. */
export function getTrayContext(): ModuleContext<TrayModuleConfig> | null {
	return activeCtx;
}

/** Returns the active system tray backend while the tray module is started. */
export function getTrayService(): TrayContract | null {
	return activeTray;
}

/**
 * Converts a toolkit-independent {@link TrayIconPixmap} into a cached `GdkPixbuf.Pixbuf`
 * (weakly cached per pixmap object so redraws never allocate).
 */
export function pixmapToPixbuf(pixmap: TrayIconPixmap | null | undefined): any {
	if (!pixmap || !pixmap.data || pixmap.width <= 0 || pixmap.height <= 0) return null;
	if (pixmapCache.has(pixmap)) return pixmapCache.get(pixmap);

	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!GdkPixbuf?.Pixbuf?.new_from_bytes || !GLib?.Bytes) return null;

	try {
		const len = pixmap.width * pixmap.height * 4;
		if (pixmap.data.byteLength < len) return null;

		let rgba = pixmap.data;
		if ((pixmap.format as string) === 'argb32') {
			const converted = new Uint8Array(len);
			for (let i = 0; i < len; i += 4) {
				converted[i] = pixmap.data[i + 1];
				converted[i + 1] = pixmap.data[i + 2];
				converted[i + 2] = pixmap.data[i + 3];
				converted[i + 3] = pixmap.data[i];
			}
			rgba = converted;
		}

		const pb = GdkPixbuf.Pixbuf.new_from_bytes(
			new GLib.Bytes(rgba),
			GdkPixbuf.Colorspace.RGB,
			true,
			8,
			pixmap.width,
			pixmap.height,
			pixmap.width * 4
		);
		pixmapCache.set(pixmap, pb);
		return pb;
	} catch {
		return null;
	}
}

export const trayModule: ModuleBehavior<TrayModuleConfig> = {
	async start(ctx) {
		activeCtx = ctx;
		const override = ctx.useOptional<TrayContract>('tray');
		const owned = override ? null : createSniTray(ctx);
		if (owned) {
			try {
				await owned.start();
			} catch (err) {
				owned.stop();
				activeCtx = null;
				throw err;
			}
		}
		const resolved = override ?? owned;
		activeTray = resolved;

		return () => {
			if (owned) {
				owned.stop();
			}
			if (activeTray === resolved) activeTray = null;
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./TrayPill.svelte').then((m) => m.default),
		panel: () => import('./TrayPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const resolveTray = (): TrayContract => {
			const tray = getTrayService() ?? ctx.useOptional<TrayContract>('tray');
			if (!tray) throw new Error('System tray backend is not active');
			return tray;
		};
		return {
			list: () =>
				resolveTray().items.map((item) => ({
					id: item.id,
					normalizedId: item.normalizedId,
					title: item.title,
					visibility: item.visibility,
					hasMenu: item.hasMenu
				})),
			setVisibility: async (normalizedId: string, vis: string) => {
				if (vis !== 'visible' && vis !== 'hidden' && vis !== 'disabled') {
					throw new Error(`Invalid tray visibility "${vis}" (expected visible | hidden | disabled)`);
				}
				await resolveTray().setVisibility?.(normalizedId, vis);
				return { normalizedId, visibility: vis };
			}
		};
	}
};

export default trayModule;
