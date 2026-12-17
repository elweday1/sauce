import {
	defineSettings,
	owned,
	type IpcActionMetaMap,
	type IpcHandlerMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { registerWindowDecorator } from '#ui';
import {
	createBrowserWebAppsLauncherProvider,
	type LauncherRegistryBridge
} from './launcher-provider.ts';
import { HeliumBrowserProvider } from './provider.svelte.ts';
import type { BrowserContract, BrowserMediaAction } from './types.ts';
import { createBrowserWindowDecorator } from './window-decorator.ts';

export interface BrowserModuleConfig {
	[key: string]: unknown;
	noTabsEnabled?: boolean;
	'no-tabs-enabled'?: boolean;
	showDownloadAlerts?: boolean;
	'show-download-alerts'?: boolean;
	autoCallDnd?: boolean;
	'auto-call-dnd'?: boolean;
	autoPauseMusic?: boolean;
	'auto-pause-music'?: boolean;
	tabThemeTint?: boolean;
	'tab-theme-tint'?: boolean;
}

const VALID_MEDIA_ACTIONS = new Set<BrowserMediaAction>([
	'play',
	'pause',
	'toggle',
	'next',
	'prev',
	'seek',
	'setRate',
	'setVolume'
]);

const BROWSER_IPC_META: IpcActionMetaMap = {
	status: {
		label: 'Browser Status',
		description: 'Report Helium bridge connection status and live counts',
		bindable: false
	},
	tabs: {
		label: 'List Browser Tabs',
		description: 'List all live Helium browser tabs with host, icon, and theme metadata',
		bindable: false
	},
	media: {
		label: 'List Browser Media Players',
		description: 'List per-tab MediaSession / HTML5 media players inside Helium',
		bindable: false
	},
	downloads: {
		label: 'List Browser Downloads',
		description: 'List active and recent browser downloads',
		bindable: false
	},
	privacy: {
		label: 'List Browser Privacy Origins',
		description: 'List tabs with active mic, camera, or screen capture',
		bindable: false
	},
	sessions: {
		label: 'List Closed Browser Sessions',
		description: 'List recently closed browser tabs and windows',
		bindable: false
	},
	restore: {
		label: 'Restore Closed Browser Tab',
		description: 'Restore a recently closed tab or window by sessionId (or most recent)',
		argsHint: '[sessionId]',
		bindable: true,
		phrases: ['reopen closed tab', 'restore browser tab', 'undo close tab']
	},
	mute: {
		label: 'Toggle Browser Tab Mute',
		description: 'Mute, unmute, or toggle mute on a Helium tab (defaults to focused tab)',
		argsHint: '[tabId] [on|off|toggle]',
		bindable: true,
		phrases: ['mute browser tab', 'unmute browser tab', 'toggle tab mute']
	},
	navigate: {
		label: 'Open URL in Helium',
		description: 'Navigate focused tab or open a URL in a new browser window',
		argsHint: '<url> [new-window|normal|tabId]',
		bindable: false
	},
	'media-control': {
		label: 'Control Browser Tab Media',
		description: 'Control playback in a Helium tab (play, pause, toggle, next, prev, seek, setRate, setVolume)',
		argsHint: '<tabId|action> [action|value] [value]',
		bindable: true
	},
	config: {
		label: 'Browser Bridge Config',
		description: 'Inspect or toggle NoTabs one-tab-per-window mode',
		argsHint: '[noTabs [on|off|toggle]]',
		bindable: true
	}
};

let activeCtx: ModuleContext<BrowserModuleConfig> | null = null;

export function getBrowserContext(): ModuleContext<BrowserModuleConfig> | null {
	return activeCtx;
}

function parseBoolArg(raw: string): boolean | null {
	const v = raw.trim().toLowerCase();
	if (v === 'on' || v === 'true' || v === '1' || v === 'enable' || v === 'enabled') return true;
	if (v === 'off' || v === 'false' || v === '0' || v === 'disable' || v === 'disabled') return false;
	return null;
}

function buildBrowserIpcHandlers(ctx: ModuleContext<BrowserModuleConfig>): IpcHandlerMap {
	const getBrowser = (): BrowserContract => ctx.use<BrowserContract>('browser');

	return {
		status() {
			const b = getBrowser();
			return {
				id: b.id,
				connected: b.connected,
				noTabsEnabled: b.noTabsEnabled,
				tabsCount: b.tabs.length,
				focusedTabId: b.focusedTab?.id ?? null,
				mediaPlayersCount: b.mediaPlayers.length,
				downloadsCount: b.downloads.length,
				activeDownloadsCount: b.activeDownloads.length,
				privacyCount: b.privacyEntries.length,
				activeCallsCount: b.activeCallTabs.length,
				recentSessionsCount: b.recentSessions.length
			};
		},
		tabs() {
			return getBrowser().tabs;
		},
		media() {
			return getBrowser().mediaPlayers;
		},
		downloads() {
			return getBrowser().downloads;
		},
		privacy() {
			return getBrowser().privacyEntries;
		},
		sessions() {
			return getBrowser().recentSessions;
		},
		async restore(sessionId?: string) {
			const clean = sessionId?.trim() || undefined;
			await getBrowser().restoreSession(clean);
			return { restored: true, sessionId: clean ?? null };
		},
		async mute(tabIdArg?: string, stateArg?: string) {
			const b = getBrowser();
			let tabId: number | null = null;
			let mode = stateArg?.trim().toLowerCase() ?? '';

			if (!tabIdArg || tabIdArg === 'focused' || tabIdArg === 'active') {
				tabId = b.focusedTab?.id ?? null;
			} else if (tabIdArg === 'on' || tabIdArg === 'off' || tabIdArg === 'toggle') {
				tabId = b.focusedTab?.id ?? null;
				mode = tabIdArg;
			} else {
				const parsed = Number(tabIdArg);
				if (Number.isFinite(parsed)) tabId = parsed;
			}

			if (tabId === null) {
				throw new Error('Usage: browser mute [tabId] [on|off|toggle]');
			}

			const explicitMuted = mode ? parseBoolArg(mode) : null;
			if (explicitMuted !== null) {
				await b.tabAction(tabId, 'set_muted', { muted: explicitMuted });
			} else {
				await b.tabAction(tabId, 'mute_toggle');
			}
			return { tabId, done: true };
		},
		async navigate(url?: string, modeArg?: string) {
			const cleanUrl = String(url ?? '').trim();
			if (!cleanUrl) {
				throw new Error('Usage: browser navigate <url> [new-window|normal|tabId]');
			}
			const b = getBrowser();
			const mode = String(modeArg ?? '').trim().toLowerCase();
			if (mode === 'new-window' || mode === 'popup') {
				await b.navigate(cleanUrl, { newWindow: true });
			} else if (mode === 'normal') {
				await b.navigate(cleanUrl, { newWindow: true, normal: true });
			} else if (mode && Number.isFinite(Number(mode))) {
				await b.navigate(cleanUrl, { tabId: Number(mode) });
			} else {
				await b.navigate(cleanUrl);
			}
			return { navigated: cleanUrl };
		},
		async 'media-control'(tabIdArg?: string, actionArg?: string, valueArg?: string) {
			const b = getBrowser();
			let tabId: number | undefined;
			let actionRaw: string | undefined;
			let valueRaw: string | undefined;

			if (tabIdArg && VALID_MEDIA_ACTIONS.has(tabIdArg as BrowserMediaAction)) {
				actionRaw = tabIdArg;
				valueRaw = actionArg;
				const primary =
					b.mediaPlayers.find((p) => p.playing) ?? b.mediaPlayers[0] ?? null;
				tabId = primary?.tabId ?? b.focusedTab?.id;
			} else {
				const parsed = Number(tabIdArg);
				if (Number.isFinite(parsed)) tabId = parsed;
				actionRaw = actionArg;
				valueRaw = valueArg;
			}

			if (
				tabId === undefined ||
				!actionRaw ||
				!VALID_MEDIA_ACTIONS.has(actionRaw as BrowserMediaAction)
			) {
				throw new Error(
					'Usage: browser media-control <tabId> <play|pause|toggle|next|prev|seek|setRate|setVolume> [value]'
				);
			}

			let value: number | undefined;
			if (valueRaw !== undefined && valueRaw.trim() !== '') {
				const parsedVal = Number(valueRaw);
				if (!Number.isFinite(parsedVal)) {
					throw new Error(`Invalid numeric media-control value: ${valueRaw}`);
				}
				value = parsedVal;
			}

			const action = actionRaw as BrowserMediaAction;
			await b.mediaControl(tabId, action, value);
			return { tabId, action, ...(value !== undefined ? { value } : {}) };
		},
		async config(keyArg?: string, valArg?: string) {
			const b = getBrowser();
			const key = String(keyArg ?? '').trim().toLowerCase();
			if (!key) {
				return { noTabsEnabled: b.noTabsEnabled };
			}
			if (
				key === 'notabs' ||
				key === 'notabsenabled' ||
				key === 'no-tabs' ||
				key === 'no-tabs-enabled'
			) {
				const val = String(valArg ?? '').trim().toLowerCase();
				if (!val || val === 'status' || val === 'get') {
					return { noTabsEnabled: b.noTabsEnabled };
				}
				if (val === 'toggle') {
					await b.setNoTabsEnabled(!b.noTabsEnabled);
					return { noTabsEnabled: b.noTabsEnabled };
				}
				const parsed = parseBoolArg(val);
				if (parsed === null) {
					throw new Error('Usage: browser config noTabs [on|off|toggle]');
				}
				await b.setNoTabsEnabled(parsed);
				return { noTabsEnabled: b.noTabsEnabled };
			}
			throw new Error('Usage: browser config [noTabs [on|off|toggle]]');
		}
	};
}

export const browserModule: ModuleBehavior<BrowserModuleConfig> = {
	surfaces: {
		pill: () => import('./BrowserDownloadsPill.svelte').then((m) => m.default),
		panel: () => import('./BrowserDownloadsPanel.svelte').then((m) => m.default)
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'browser',
		page: 'workspace/browser',
		pages: [
			{
				id: 'workspace/browser',
				category: 'workspace',
				label: 'Browser Bridge',
				description:
					'Helium single-tab windowing, live download alerts, call quiet mode, and media integration',
				icon: 'language',
				order: 48,
				keywords: [
					'browser',
					'helium',
					'notabs',
					'downloads',
					'media',
					'calls',
					'dnd',
					'theme-color',
					'omnibox',
					'privacy'
				],
				relatedPages: [
					'workspace/tab-bar',
					'workspace/media',
					'workspace/notifications',
					'workspace/launcher'
				]
			}
		],
		groups: [
			{
				id: 'browser-windowing',
				page: 'workspace/browser',
				title: 'Windowing & Chrome',
				description: 'Control how Helium browser tabs behave with your Wayland workspace',
				order: 10,
				fields: [
					owned.toggle('noTabsEnabled', true, {
						label: 'One Tab Per Window (NoTabs)',
						description:
							'Automatically pop new Helium tabs out into chromeless single-tab windows',
						icon: 'tab_unselected',
						keywords: ['browser', 'helium', 'notabs', 'tabs', 'windows', 'chromeless']
					}),
					owned.toggle('tabThemeTint', true, {
						label: 'Tab Theme-Color Tinting',
						description:
							'Allow attached tab bars and window surfaces to tint with the active page theme-color',
						icon: 'palette',
						keywords: ['browser', 'theme-color', 'tint', 'accent', 'tab', 'color']
					})
				]
			},
			{
				id: 'browser-automation',
				page: 'workspace/browser',
				title: 'Downloads, Calls & Media',
				description: 'Live download alerts, call Do Not Disturb, and playback coordination',
				order: 20,
				fields: [
					owned.toggle('showDownloadAlerts', true, {
						label: 'Download Progress & Completion Alerts',
						description:
							'Show live progress OSD meters and draggable completion cards for Helium downloads',
						icon: 'downloading',
						keywords: ['browser', 'download', 'downloads', 'toast', 'preview', 'alerts']
					}),
					owned.toggle('autoCallDnd', true, {
						label: 'Auto Quiet Notifications in Calls',
						description:
							'Engage quiet notification mode automatically while a browser meeting or call has mic, camera, or screen active',
						icon: 'video_call',
						keywords: ['browser', 'call', 'meet', 'zoom', 'discord', 'dnd', 'quiet', 'notifications']
					}),
					owned.toggle('autoPauseMusic', false, {
						label: 'Auto-Pause Music for Video & Calls',
						description:
							'Pause active browser music tabs when a video or call tab starts playing and resume within 30 minutes',
						icon: 'pause_circle',
						keywords: ['browser', 'music', 'auto-pause', 'video', 'youtube', 'spotify', 'media']
					})
				]
			}
		]
	}),

	probe: () => true,

	async start(ctx: ModuleContext<BrowserModuleConfig>) {
		activeCtx = ctx;
		const provider = new HeliumBrowserProvider(ctx);
		await provider.start();
		ctx.provide<BrowserContract>('browser', provider);

		const handlers = buildBrowserIpcHandlers(ctx);
		ctx.registerIpc?.(handlers, 'browser', BROWSER_IPC_META);

		const offSetting = ctx.on('host:setting-changed', (ev) => {
			if (!ev || (ev.moduleId !== 'browser' && ev.moduleId !== ctx.id)) return;
			if (ev.key === 'noTabsEnabled' || ev.key === 'no-tabs-enabled') {
				void provider.setNoTabsEnabled(Boolean(ev.value)).catch(() => {});
			}
			provider.syncSettings();
		});
		const offConfig = ctx.on('host:config-applied', () => {
			provider.syncSettings();
		});

		const unsubWindowDecorator = registerWindowDecorator(
			createBrowserWindowDecorator(provider, (appId) => {
				ctx.emit('dock:toggle-pin', { appId });
			})
		);

		const launcherProvider = createBrowserWebAppsLauncherProvider(provider, {
			closeLauncher: () => ctx.emit('launcher:close'),
			toggleDockPin: (appId) => ctx.emit('dock:toggle-pin', { appId })
		});
		let unsubLauncherProvider: (() => void) | null = null;
		let boundLauncher: LauncherRegistryBridge | null = null;

		const unbindLauncher = () => {
			try {
				unsubLauncherProvider?.();
			} catch {
				// ignore
			}
			unsubLauncherProvider = null;
			boundLauncher = null;
		};

		const bindLauncher = (force = false) => {
			const launcher = ctx.useOptional<LauncherRegistryBridge>('launcher') ?? null;
			if (!launcher?.registerProvider) {
				unbindLauncher();
				return;
			}
			if (!force && launcher === boundLauncher && unsubLauncherProvider !== null) {
				return;
			}
			unbindLauncher();
			boundLauncher = launcher;
			unsubLauncherProvider = launcher.registerProvider(launcherProvider);
		};

		bindLauncher();
		const offHostStarted = ctx.on('host:started', () => bindLauncher(false));
		const offModEnabled = ctx.on('host:module-enabled', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (!modId || modId === 'launcher') bindLauncher(true);
		});
		const offModReloaded = ctx.on('host:module-reloaded', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (!modId || modId === 'launcher') bindLauncher(true);
		});
		const offModDisabled = ctx.on('host:module-disabled', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (modId === 'launcher') unbindLauncher();
		});

		return () => {
			offHostStarted();
			offModEnabled();
			offModReloaded();
			offModDisabled();
			unbindLauncher();
			unsubWindowDecorator();
			offSetting();
			offConfig();
			provider.stop();
			if (activeCtx === ctx) activeCtx = null;
		};
	},

	ipc(ctx: ModuleContext<BrowserModuleConfig>) {
		return buildBrowserIpcHandlers(ctx);
	}
};

export default browserModule;
