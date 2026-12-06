/**
 * Standalone Wallpaper Module (`src/modules/wallpaper/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { wallpaperStore } from './wallpaper-store.svelte.ts';

export const wallpaperModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./WallpaperOverlay.svelte'),
		panel: () => import('./WallpaperPanel.svelte'),
		tile: () => import('./WallpaperTile.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'wallpaper',
		page: 'look-and-feel/wallpaper',
		pages: [
			{
				id: 'look-and-feel/wallpaper',
				category: 'look-and-feel',
				label: 'Wallpaper',
				description: 'Per-monitor wallpapers, auto-accent extraction, and backdrop engine',
				icon: 'wallpaper',
				order: 20
			}
		],
		panes: [
			{
				id: 'wallpaper-panel',
				page: 'look-and-feel/wallpaper',
				title: 'Wallpaper Gallery',
				order: 10,
				searchEntries: [
					{
						id: 'wallpaper-gallery',
						title: 'Wallpaper Picker',
						description: 'Browse and apply per-monitor desktop wallpapers',
						keywords: ['wallpaper', 'background', 'backdrop', 'monitor', 'gallery']
					}
				],
				load: () => import('./WallpaperPanel.svelte')
			}
		],
		groups: [
			{
				id: 'wallpaper-options',
				page: 'look-and-feel/wallpaper',
				title: 'Wallpaper Engine & Theming',
				order: 20,
				fields: [
					owned.toggle('autoTheme', true, {
						label: 'Auto-Extract Accent Theme',
						description: 'Derive shell OKLCH accent colors automatically from the active wallpaper',
						icon: 'palette',
						keywords: ['wallpaper', 'theme', 'accent', 'extract', 'color', 'matugen']
					}),
					owned.select(
						'engine',
						'auto',
						[
							{ value: 'auto', label: 'Auto' },
							{ value: 'awww', label: 'awww' },
							{ value: 'swww', label: 'swww' },
							{ value: 'hyprpaper', label: 'hyprpaper' },
							{ value: 'swaybg', label: 'swaybg' },
							{ value: 'builtin', label: 'Built-in' }
						],
						{
							label: 'Wallpaper Engine',
							description: 'Backend daemon used to render desktop wallpapers',
							icon: 'wallpaper',
							keywords: ['wallpaper', 'engine', 'awww', 'swww', 'hyprpaper', 'swaybg', 'builtin']
						}
					)
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		const unbind = wallpaperStore.bindContext(ctx);
		const offOpen = ctx.on('wallpaper:open', () => {
			wallpaperStore.openPicker();
		});
		const offClose = ctx.on('wallpaper:close', () => {
			wallpaperStore.closePicker();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			wallpaperStore.closePicker();
		});
		const offNext = ctx.on('wallpaper:next', (payload) => {
			const output =
				payload && typeof payload === 'object' && typeof payload.output === 'string'
					? payload.output
					: undefined;
			void wallpaperStore.nextWallpaper(output);
		});
		return () => {
			offOpen();
			offClose();
			offCloseAll();
			offNext();
			unbind();
		};
	},

	ipc() {
		return {
			open() {
				wallpaperStore.openPicker();
				return { open: true };
			},

			close() {
				wallpaperStore.closePicker();
				return { open: false };
			},

			async set(path?: string, output?: string) {
				if (!path) throw new Error('wallpaper set requires <path> [output]');
				const ok = await wallpaperStore.applyWallpaper(path, output);
				return {
					ok,
					currentPath: wallpaperStore.currentPath,
					byOutput: wallpaperStore.byOutput,
					isLightTopStrip: wallpaperStore.isLightTopStrip
				};
			},

			async next(output?: string) {
				const path = await wallpaperStore.nextWallpaper(output);
				return {
					path,
					currentPath: wallpaperStore.currentPath,
					isLightTopStrip: wallpaperStore.isLightTopStrip
				};
			},

			status() {
				return {
					open: wallpaperStore.pickerOpen,
					engine: wallpaperStore.activeEngine,
					currentPath: wallpaperStore.currentPath,
					byOutput: wallpaperStore.byOutput,
					isLightTopStrip: wallpaperStore.isLightTopStrip,
					topStripLuminance: wallpaperStore.topStripLuminance,
					count: wallpaperStore.items.length
				};
			}
		};
	}
};

export default wallpaperModule;
