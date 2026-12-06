/**
 * Desktop & XDG Integration Module (`src/modules/xdg/index.ts`).
 *
 * Owns desktop environment concerns cleanly separated from the theming engine:
 * - System font discovery & Typography selection (supplied to `look-and-feel/theme` via `xdg:typography`).
 * - XDG Default Applications (`Gio.AppInfo` mimeapps) with inline `SelectBox` controls.
 * - XDG Login Autostart (`~/.config/autostart` + `/etc/xdg/autostart`).
 * - Shell configuration backup & directory shortcuts.
 */

import { owned, type ModuleBehavior, type ModuleContext } from '#host';
import { listSystemFontFamilies } from '#ui/canvas-text';
import { xdgPortalModule } from './portal-provider.svelte.ts';

export interface XdgConfig {
	font?: string;
	monoFont?: string;
	fontSize?: number;
}

export interface XdgTypographyPayload {
	font?: string;
	monoFont?: string;
	fontSize?: number;
}

function emitTypography(ctx: ModuleContext<XdgConfig>): void {
	const payload: XdgTypographyPayload = {};
	if (typeof ctx.config.font === 'string' && ctx.config.font.trim()) {
		payload.font = ctx.config.font.trim();
	}
	if (typeof ctx.config.monoFont === 'string' && ctx.config.monoFont.trim()) {
		payload.monoFont = ctx.config.monoFont.trim();
	}
	if (typeof ctx.config.fontSize === 'number' && Number.isFinite(ctx.config.fontSize)) {
		payload.fontSize = ctx.config.fontSize;
	}
	if (payload.font !== undefined || payload.monoFont !== undefined || payload.fontSize !== undefined) {
		ctx.emit('xdg:typography', payload);
	}
}

export const xdgModule: ModuleBehavior<XdgConfig> = {
	async start(ctx) {
		const stopPortal = await xdgPortalModule.start?.(ctx as unknown as ModuleContext);
		emitTypography(ctx);
		const unsub = ctx.on('host:setting-changed', (ev: any) => {
			if (
				ev?.moduleId === 'xdg' &&
				(ev?.key === 'font' || ev?.key === 'monoFont' || ev?.key === 'fontSize')
			) {
				emitTypography(ctx);
			}
		});
		return () => {
			unsub();
			if (typeof stopPortal === 'function') void stopPortal();
		};
	},

	settings: {
		moduleId: 'xdg',
		page: 'system/apps',
		pages: [
			{
				id: 'system/apps',
				category: 'system',
				label: 'Apps & Startup',
				description: 'Default XDG applications, login autostart entries, and config backup',
				icon: 'apps',
				order: 15
			},
			{
				id: 'security-privacy/accounts',
				category: 'security-privacy',
				label: 'Users & Accounts',
				description: 'Profile photo, display name, account type, and automatic login',
				icon: 'manage_accounts',
				order: 30
			},
			{
				id: 'hardware/input',
				category: 'hardware',
				label: 'Mouse, Touchpad & Keyboard',
				description: 'Pointer speed, tap to click, natural scrolling, XKB layouts, and key repeat',
				icon: 'keyboard',
				order: 25
			},
			{
				id: 'workspace/shortcuts',
				category: 'workspace',
				label: 'Keyboard Shortcuts',
				description: 'View, search, override, and reset compositor keybindings',
				icon: 'keyboard_command_key',
				order: 50
			},
			{
				id: 'system/region',
				category: 'system',
				label: 'Region & Language',
				description: 'System display language and regional number, date, and currency formats',
				icon: 'translate',
				order: 20
			},
			{
				id: 'hardware/printers',
				category: 'hardware',
				label: 'Printers',
				description: 'CUPS printers, default destination, and print queue controls',
				icon: 'print',
				order: 35
			}
		],
		panes: [
			{
				id: 'xdg-apps-pane',
				page: 'system/apps',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'xdg-default-apps',
						title: 'Default Applications',
						description: 'Choose default browser, file manager, editor, media, and PDF apps',
						keywords: ['default', 'apps', 'browser', 'xdg', 'mime', 'files', 'editor']
					},
					{
						id: 'xdg-autostart',
						title: 'Startup Applications',
						description: 'Enable, disable, or add apps launched on login',
						keywords: ['startup', 'autostart', 'login', 'boot']
					},
					{
						id: 'xdg-backup',
						title: 'Export Shell Settings',
						description: 'Save a backup snapshot of settings.json',
						keywords: ['backup', 'export', 'config', 'settings']
					}
				],
				load: () => import('./XdgAppsPane.svelte')
			},
			{
				id: 'xdg-accounts-pane',
				page: 'security-privacy/accounts',
				title: 'User Account',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'user-avatar',
						title: 'Profile Photo & Display Name',
						description: 'Change your user avatar and display name via AccountsService',
						keywords: ['user', 'account', 'avatar', 'photo', 'name', 'profile', 'autologin']
					}
				],
				load: () => import('./UserAccountsPane.svelte')
			},
			{
				id: 'xdg-input-devices-pane',
				page: 'hardware/input',
				title: 'Input Devices',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'touchpad-settings',
						title: 'Touchpad (Tap to Click, Natural Scroll, Speed)',
						description: 'Configure touchpad tap-to-click, palm rejection, and pointer speed',
						keywords: ['touchpad', 'trackpad', 'tap', 'scroll', 'pointer', 'speed', 'palm']
					},
					{
						id: 'mouse-settings',
						title: 'Mouse (Speed, Acceleration, Natural Scroll)',
						description: 'Configure mouse sensitivity and flat or adaptive acceleration',
						keywords: ['mouse', 'cursor', 'acceleration', 'flat', 'dpi', 'scroll']
					},
					{
						id: 'keyboard-settings',
						title: 'Keyboard Repeat Rate & Delay',
						description: 'Configure key repeat delay and repeat interval',
						keywords: ['keyboard', 'repeat', 'delay', 'typing', 'rate']
					}
				],
				load: () => import('./InputDevicesPane.svelte')
			},
			{
				id: 'xdg-keybinds-pane',
				page: 'workspace/shortcuts',
				title: 'Keyboard Shortcuts',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'compositor-shortcuts',
						title: 'Keyboard Shortcuts & Keybindings',
						description: 'Browse, search, edit, or reset global compositor shortcuts',
						keywords: ['shortcuts', 'keybinds', 'hotkeys', 'bindings', 'keyboard', 'mod']
					}
				],
				load: () => import('./KeybindsPane.svelte')
			},
			{
				id: 'xdg-region-language-pane',
				page: 'system/region',
				title: 'Region & Language',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'system-locale',
						title: 'System Language & Regional Formats',
						description: 'Change system LANG and regional date/number/currency formats via locale1',
						keywords: ['language', 'locale', 'region', 'formats', 'translation', 'currency']
					}
				],
				load: () => import('./RegionLanguagePane.svelte')
			},
			{
				id: 'xdg-printers-pane',
				page: 'hardware/printers',
				title: 'Printers',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'cups-printers',
						title: 'Printers & Print Queues (CUPS)',
						description: 'Manage default printer, pause/resume, and clear queued jobs',
						keywords: ['printer', 'print', 'cups', 'queue', 'scanner']
					}
				],
				load: () => import('./PrintersPane.svelte')
			}
		],
		groups: [
			{
				id: 'typography-a11y',
				page: 'accessibility/vision',
				title: 'Text Scaling',
				order: 30,
				fields: [
					owned.slider('fontSize', 12, {
						label: 'Base Font Size',
						description: 'Global UI text scale anchor across all shell surfaces',
						icon: 'format_size',
						min: 10,
						max: 20,
						step: 1,
						unit: 'px',
						keywords: ['font', 'size', 'text', 'scale', 'accessibility']
					})
				]
			}
		]
	},

	ipc(ctx) {
		return {
			fonts() {
				return listSystemFontFamilies();
			},
			status() {
				return {
					font: ctx.config.font ?? 'Adwaita Sans',
					fontSize: ctx.config.fontSize ?? 12
				};
			}
		};
	}
};

export default xdgModule;
