/**
 * Desktop & XDG Integration Module (`src/modules/xdg/index.ts`).
 *
 * Owns desktop environment concerns cleanly separated from the theming engine:
 * - System font discovery & Typography selection (supplied to `look-and-feel/theme` via `xdg:typography`).
 * - XDG Default Applications (`Gio.AppInfo` mimeapps) and Login Autostart (`~/.config/autostart`).
 * - AccountsService User Accounts, Compositor Input Devices, Keyboard Shortcuts, Region & Language, and CUPS Printers.
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { apps, paths } from '#sys/desktop';
import { existsSync, listDirSync } from '#sys/fs';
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

function emitTypography(ctx: ModuleContext<XdgConfig>, forceDefaultFontSize = false): void {
	const payload: XdgTypographyPayload = {};
	if (typeof ctx.config.font === 'string' && ctx.config.font.trim()) {
		payload.font = ctx.config.font.trim();
	}
	if (typeof ctx.config.monoFont === 'string' && ctx.config.monoFont.trim()) {
		payload.monoFont = ctx.config.monoFont.trim();
	}
	if (typeof ctx.config.fontSize === 'number' && Number.isFinite(ctx.config.fontSize)) {
		payload.fontSize = ctx.config.fontSize;
	} else if (forceDefaultFontSize) {
		payload.fontSize = 12;
	}
	if (
		payload.font !== undefined ||
		payload.monoFont !== undefined ||
		payload.fontSize !== undefined
	) {
		ctx.emit('xdg:typography', payload);
	}
}

let cachedAppsSummary: { at: number; text: string | null } = { at: 0, text: null };

export function invalidateAppsPageSummary(): void {
	cachedAppsSummary = { at: 0, text: null };
}

function readAppsPageSummary(): string | null {
	const now = Date.now();
	if (now - cachedAppsSummary.at < 4000) {
		return cachedAppsSummary.text;
	}
	try {
		const parts: string[] = [];
		const browser = apps.getDefaultForType?.('x-scheme-handler/https');
		if (browser?.name) {
			parts.push(`Browser: ${browser.name}`);
		}
		const userAutostartDir = paths.config('autostart');
		const desktopFiles = new Set<string>();
		for (const dir of ['/etc/xdg/autostart', userAutostartDir]) {
			if (!dir || !existsSync(dir)) continue;
			for (const ent of listDirSync(dir)) {
				if (ent.name.endsWith('.desktop')) desktopFiles.add(ent.name);
			}
		}
		if (desktopFiles.size > 0) {
			parts.push(`${desktopFiles.size} startup ${desktopFiles.size === 1 ? 'app' : 'apps'}`);
		}
		const text = parts.length > 0 ? parts.join(' · ') : null;
		cachedAppsSummary = { at: now, text };
		return text;
	} catch {
		return null;
	}
}

export const xdgModule: ModuleBehavior<XdgConfig> = {
	async start(ctx) {
		const stopPortal = await xdgPortalModule.start?.(ctx as unknown as ModuleContext);
		emitTypography(ctx);
		const unsubSetting = ctx.on('host:setting-changed', (ev: any) => {
			if (
				ev?.moduleId === 'xdg' &&
				(ev?.key === 'font' || ev?.key === 'monoFont' || ev?.key === 'fontSize')
			) {
				emitTypography(ctx, ev?.key === 'fontSize' && ctx.config.fontSize === undefined);
			}
		});
		const unsubApplied = ctx.on('host:config-applied', () => {
			emitTypography(ctx);
		});
		return () => {
			unsubSetting();
			unsubApplied();
			if (typeof stopPortal === 'function') void stopPortal();
		};
	},

	settings: defineSettings({
		moduleId: 'xdg',
		page: 'system/apps',
		pageSummary: () => readAppsPageSummary(),
		pages: [
			{
				id: 'system/apps',
				category: 'system',
				label: 'Apps & Startup',
				description: 'Default XDG applications, login autostart entries, user directories, and config backup',
				icon: 'apps',
				order: 15,
				keywords: [
					'apps',
					'default applications',
					'browser',
					'file manager',
					'mime',
					'xdg',
					'startup',
					'autostart',
					'login',
					'user dirs',
					'backup',
					'export'
				],
				relatedPages: ['system/software-depot', 'system/modules', 'workspace/shortcuts']
			},
			{
				id: 'security-privacy/accounts',
				category: 'security-privacy',
				label: 'Users & Accounts',
				description: 'Profile photo, display name, account type, and automatic login',
				icon: 'manage_accounts',
				order: 30,
				keywords: [
					'users',
					'user',
					'account',
					'accounts',
					'profile',
					'avatar',
					'photo',
					'display name',
					'autologin',
					'automatic login',
					'accountsservice'
				],
				relatedPages: ['security-privacy/screen-security', 'security-privacy/privacy', 'system/apps']
			},
			{
				id: 'hardware/input',
				category: 'hardware',
				label: 'Mouse, Touchpad & Keyboard',
				description: 'Pointer speed, tap to click, natural scrolling, XKB layouts, numlock, and key repeat',
				icon: 'keyboard',
				order: 25,
				keywords: [
					'input',
					'mouse',
					'touchpad',
					'trackpad',
					'keyboard',
					'xkb',
					'layout',
					'variant',
					'numlock',
					'tap to click',
					'natural scroll',
					'pointer speed',
					'acceleration',
					'repeat rate',
					'repeat delay'
				],
				relatedPages: ['workspace/shortcuts', 'hardware/gestures', 'accessibility/vision', 'look-and-feel/theme']
			},
			{
				id: 'hardware/gestures',
				category: 'hardware',
				label: 'Gestures',
				description: 'Touchpad multi-finger swipes, touchscreen edge swipes, hot corners, and sensitivity',
				icon: 'swipe',
				order: 26,
				keywords: [
					'gestures',
					'swipe',
					'touchpad',
					'touchscreen',
					'edge',
					'hot corners',
					'three finger',
					'four finger',
					'sensitivity',
					'deadzone'
				],
				relatedPages: ['hardware/input', 'workspace/shortcuts']
			},
			{
				id: 'workspace/shortcuts',
				category: 'workspace',
				label: 'Keyboard Shortcuts',
				description: 'View, search, override, create, and reset compositor keybindings',
				icon: 'keyboard_command_key',
				order: 50,
				keywords: [
					'shortcuts',
					'shortcut',
					'keybinds',
					'keybind',
					'keybindings',
					'hotkeys',
					'bindings',
					'mod',
					'super',
					'rebind',
					'conflicts'
				],
				relatedPages: ['hardware/input', 'system/apps', 'accessibility/vision']
			},
			{
				id: 'system/region',
				category: 'system',
				label: 'Region & Language',
				description: 'System display language and regional number, date, and currency formats',
				icon: 'translate',
				order: 20,
				keywords: [
					'region',
					'language',
					'locale',
					'locale1',
					'formats',
					'date format',
					'number format',
					'currency',
					'measurement',
					'translation',
					'lang'
				],
				relatedPages: ['system/date-time', 'hardware/input', 'look-and-feel/theme']
			},
			{
				id: 'hardware/printers',
				category: 'hardware',
				label: 'Printers',
				description: 'CUPS printers, default destination, and print queue controls',
				icon: 'print',
				order: 35,
				keywords: [
					'printer',
					'printers',
					'print',
					'cups',
					'queue',
					'jobs',
					'default printer',
					'pause',
					'resume',
					'scanner'
				],
				relatedPages: ['system/apps', 'connectivity/network', 'system/about']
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
						description: 'Choose default browser, file manager, text editor, image, video, audio, PDF, and email apps',
						keywords: [
							'default',
							'apps',
							'browser',
							'web',
							'xdg',
							'mime',
							'mimeapps',
							'files',
							'file manager',
							'editor',
							'image viewer',
							'video',
							'audio',
							'music',
							'pdf',
							'email',
							'mailto'
						]
					},
					{
						id: 'xdg-user-dirs',
						title: 'XDG User Directories',
						description: 'Open Desktop, Documents, Downloads, Music, Pictures, and Videos folders',
						keywords: ['user dirs', 'folders', 'desktop', 'documents', 'downloads', 'music', 'pictures', 'videos', 'home']
					},
					{
						id: 'xdg-autostart',
						title: 'Startup Applications',
						description: 'Enable, disable, add, or remove applications launched automatically on login',
						keywords: ['startup', 'autostart', 'login', 'boot', 'launch', 'add startup']
					},
					{
						id: 'xdg-backup',
						title: 'Export Shell Settings Backup',
						description: 'Save a dated snapshot of ~/.config/shell/settings.json to your home folder',
						keywords: ['backup', 'export', 'config', 'settings', 'snapshot', 'json']
					},
					{
						id: 'xdg-config-dir',
						title: 'Open Shell Config Directory',
						description: 'Browse ~/.config/shell in your default file manager',
						keywords: ['config', 'directory', 'folder', 'settings.json', 'browse']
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
						title: 'Profile Photo',
						description: 'Change your user avatar image via AccountsService',
						keywords: ['user', 'account', 'avatar', 'photo', 'picture', 'image', 'icon', 'profile']
					},
					{
						id: 'user-display-name',
						title: 'Display Name',
						description: 'Edit your full display name shown on lock and login screens',
						keywords: ['display name', 'real name', 'full name', 'rename', 'user', 'account']
					},
					{
						id: 'user-autologin',
						title: 'Automatic Login',
						description: 'Sign in automatically on boot without entering a password',
						keywords: ['autologin', 'auto login', 'automatic login', 'passwordless', 'boot', 'login']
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
						id: 'touchpad-tap',
						title: 'Touchpad Tap to Click',
						description: 'Single tap registers as a primary touchpad click',
						keywords: ['touchpad', 'trackpad', 'tap', 'tap to click', 'click']
					},
					{
						id: 'touchpad-scroll',
						title: 'Touchpad Natural Scrolling & Disable While Typing',
						description: 'Configure touchpad scroll direction, palm rejection, and left-handed buttons',
						keywords: ['touchpad', 'trackpad', 'natural scroll', 'palm', 'dwt', 'disable while typing', 'left handed']
					},
					{
						id: 'touchpad-speed',
						title: 'Touchpad Pointer Speed & Acceleration',
						description: 'Configure touchpad tracking sensitivity and adaptive or flat acceleration',
						keywords: ['touchpad', 'trackpad', 'pointer', 'speed', 'sensitivity', 'acceleration', 'flat', 'adaptive']
					},
					{
						id: 'mouse-settings',
						title: 'Mouse Speed, Acceleration & Natural Scroll',
						description: 'Configure mouse sensitivity, flat or adaptive acceleration, natural scroll, and left-handed buttons',
						keywords: ['mouse', 'cursor', 'acceleration', 'flat', 'adaptive', 'dpi', 'scroll', 'speed', 'left handed']
					},
					{
						id: 'keyboard-xkb',
						title: 'Keyboard Layouts, Variant & XKB Options',
						description: 'Set comma-separated XKB keyboard layouts, layout variant, toggle options, and NumLock on startup',
						keywords: ['keyboard', 'layout', 'xkb', 'variant', 'options', 'numlock', 'language', 'keymap', 'caps']
					},
					{
						id: 'keyboard-repeat',
						title: 'Keyboard Repeat Rate & Delay',
						description: 'Configure key repeat delay and repeat characters per second',
						keywords: ['keyboard', 'repeat', 'delay', 'typing', 'rate']
					}
				],
				load: () => import('./InputDevicesPane.svelte')
			},
			{
				id: 'xdg-gestures-pane',
				page: 'hardware/gestures',
				title: 'Gestures',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'gesture-tuning',
						title: 'Gesture Sensitivity, Deadzone & Thresholds',
						description: 'Tune swipe feel, commit threshold, flick velocity, axis lock ratio, and edge zone width',
						keywords: ['gestures', 'sensitivity', 'deadzone', 'threshold', 'velocity', 'axis lock', 'edge zone']
					},
					{
						id: 'gesture-touchpad',
						title: 'Touchpad Multi-Finger Swipes',
						description: 'Customize 3-finger and 4-finger swipe actions and live shell drags',
						keywords: ['touchpad', 'swipe', 'three finger', 'four finger', 'overview', 'control center', 'notifications']
					},
					{
						id: 'gesture-edges',
						title: 'Touchscreen Edge Swipes & Hot Corners',
						description: 'Assign actions to top, bottom, left, and right screen edge drags and toggle hot corners',
						keywords: ['touchscreen', 'edge', 'swipe', 'hot corners']
					}
				],
				load: () => import('./GesturesPane.svelte')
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
						description: 'Browse, filter, rebind in 1 click, override, or reset global compositor shortcuts',
						keywords: ['shortcuts', 'keybinds', 'hotkeys', 'bindings', 'keyboard', 'mod', 'super', 'conflicts']
					},
					{
						id: 'shortcut-find-by-key',
						title: 'Find Shortcut by Key Press',
						description: 'Press any key combination to look up its assigned action',
						keywords: ['find key', 'lookup shortcut', 'detect key', 'which shortcut']
					},
					{
						id: 'shortcut-create-rebind',
						title: 'Create, Edit, or Reset Keyboard Shortcut',
						description: 'Bind a shell IPC action, application, compositor command, or custom command',
						keywords: ['new shortcut', 'add shortcut', 'create shortcut', 'rebind', 'override', 'reset shortcut', 'delete shortcut']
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
						id: 'system-language',
						title: 'System Display Language (LANG)',
						description: 'Change primary system interface language via org.freedesktop.locale1',
						keywords: ['language', 'locale', 'lang', 'translation', 'display language']
					},
					{
						id: 'regional-formats',
						title: 'Regional Formats (Dates, Numbers & Currency)',
						description: 'Configure LC_TIME, LC_NUMERIC, LC_MONETARY, LC_MEASUREMENT, and LC_PAPER formats',
						keywords: ['region', 'formats', 'date format', 'number format', 'currency', 'measurement', 'metric', 'paper', 'locale']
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
						description: 'View CUPS printers, job queues, and open CUPS web administration',
						keywords: ['printer', 'printers', 'print', 'cups', 'queue', 'scanner']
					},
					{
						id: 'cups-default-printer',
						title: 'Set Default Printer',
						description: 'Choose the default CUPS destination for print jobs',
						keywords: ['default printer', 'lpoptions', 'destination', 'printer']
					},
					{
						id: 'cups-queue-controls',
						title: 'Pause, Resume & Clear Print Queue',
						description: 'Pause or resume a printer and cancel all queued jobs',
						keywords: ['pause printer', 'resume printer', 'clear queue', 'cancel job', 'print queue']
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
	}),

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
