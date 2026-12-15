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
				description: 'Per-monitor wallpapers, accent extraction, Overview blur, backend engine, and matugen sync',
				icon: 'wallpaper',
				order: 20,
				keywords: [
					'wallpaper',
					'wallpapers',
					'background',
					'backdrop',
					'desktop image',
					'accent',
					'matugen',
					'overview blur',
					'engine'
				],
				relatedPages: ['look-and-feel/theme', 'hardware/displays', 'security-privacy/screen-security']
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
						keywords: ['wallpaper', 'background', 'backdrop', 'monitor', 'display', 'gallery', 'picker', 'folder', 'image', 'per-monitor']
					}
				],
				load: () => import('./WallpaperPanel.svelte')
			}
		],
		groups: [
			{
				id: 'wallpaper-appearance',
				page: 'look-and-feel/wallpaper',
				title: 'Theming & Overview',
				description: 'How the wallpaper feeds the shell accent colors and the Niri Overview backdrop',
				order: 20,
				fields: [
					owned.toggle('autoTheme', true, {
						label: 'Auto-Extract Accent Theme',
						description:
							'Derive shell accent colors from the wallpaper every time it changes (turning this on re-extracts from the current wallpaper right away). Only applies to themes with a dynamic palette.',
						icon: 'palette',
						keywords: ['wallpaper', 'theme', 'accent', 'extract', 'color', 'dynamic', 'material you', 'oklch']
					}),
					owned.slider('overviewBlur', 0, {
						label: 'Overview Backdrop Blur',
						description:
							'Blur radius for the wallpaper shown behind the Niri Overview (0 = crisp wallpaper)',
						icon: 'blur_on',
						min: 0,
						max: 12,
						step: 1,
						unit: 'px',
						keywords: ['wallpaper', 'overview', 'blur', 'backdrop', 'niri', 'depth']
					})
				]
			},
			{
				id: 'wallpaper-engine',
				page: 'look-and-feel/wallpaper',
				title: 'Wallpaper Backend',
				description: 'Which daemon paints the desktop background (switching re-applies immediately)',
				order: 30,
				fields: [
					owned.select(
						'engine',
						'auto',
						[
							{ value: 'auto', label: 'Auto (first installed)' },
							{ value: 'awww', label: 'awww' },
							{ value: 'swww', label: 'swww' },
							{ value: 'hyprpaper', label: 'hyprpaper' },
							{ value: 'swaybg', label: 'swaybg' },
							{ value: 'builtin', label: 'Built-in (shell layer)' }
						],
						{
							label: 'Wallpaper Engine',
							description:
								'Backend used to render desktop wallpapers. Falls back to the built-in layer when the chosen daemon is missing. Also switchable from the picker.',
							icon: 'wallpaper',
							keywords: ['wallpaper', 'engine', 'backend', 'daemon', 'awww', 'swww', 'hyprpaper', 'swaybg', 'builtin'],
							get: (ctx) => {
								if (!ctx && !wallpaperStore.ctx) throw new Error('wallpaper module inactive');
								return wallpaperStore.preferredEngine;
							},
							set: (value) => {
								wallpaperStore.setEngineFromSettings(value);
							}
						}
					)
				]
			},
			{
				id: 'wallpaper-matugen',
				page: 'look-and-feel/wallpaper',
				title: 'Material You Sync (matugen)',
				description: 'Push a Material You palette from the wallpaper into external GTK/Qt/terminal apps',
				order: 40,
				fields: [
					owned.toggle('matugenSync', false, {
						label: 'Sync External Apps via matugen',
						description:
							'Run matugen on every wallpaper change (and when the scheme, contrast, or light/dark mode changes). Requires the `matugen` binary. Also toggleable from the picker.',
						icon: 'sync',
						keywords: ['matugen', 'sync', 'material you', 'external apps', 'gtk', 'qt', 'terminal'],
						get: (ctx) => {
							if (!ctx && !wallpaperStore.ctx) throw new Error('wallpaper module inactive');
							return wallpaperStore.matugenSync;
						},
						set: (value) => {
							wallpaperStore.setMatugenSyncFromSettings(value);
						},
						disabled: () => !wallpaperStore.matugenAvailable
					}),
					owned.select(
						'matugenScheme',
						'scheme-vibrant',
						[
							{ value: 'scheme-vibrant', label: 'Vibrant (Balanced)' },
							{ value: 'scheme-tonal-spot', label: 'Tonal Spot (Material 3)' },
							{ value: 'scheme-expressive', label: 'Expressive' },
							{ value: 'scheme-fidelity', label: 'Fidelity (True Hue)' },
							{ value: 'scheme-content', label: 'Content' },
							{ value: 'scheme-fruit-salad', label: 'Fruit Salad' },
							{ value: 'scheme-rainbow', label: 'Rainbow' },
							{ value: 'scheme-neutral', label: 'Neutral' },
							{ value: 'scheme-monochrome', label: 'Monochrome' }
						],
						{
							label: 'Matugen Scheme Type',
							description: 'Color scheme preset passed to matugen (re-applied live while sync is on)',
							icon: 'gradient',
							keywords: ['matugen', 'scheme', 'vibrant', 'tonal', 'palette'],
							disabled: () => !wallpaperStore.matugenAvailable || !wallpaperStore.matugenSync
						}
					),
					owned.slider('matugenContrast', 0.25, {
						label: 'Matugen Contrast Boost',
						description:
							'Contrast adjustment (-1 to +1) so dark wallpapers stay legible and non-muddy (re-applied live while sync is on)',
						icon: 'contrast',
						min: -1,
						max: 1,
						step: 0.05,
						keywords: ['matugen', 'contrast', 'brightness', 'dark'],
						disabled: () => !wallpaperStore.matugenAvailable || !wallpaperStore.matugenSync
					})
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
