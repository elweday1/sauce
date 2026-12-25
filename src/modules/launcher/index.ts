import { exec, which } from '#sys/process';
import { createSubscriber } from 'svelte/reactivity';
import { registerGlance } from '#ui';
import { parseCommandArgv, spawnInAppScope } from './app-scope.ts';
import {
	bindEvents,
	createModuleSlot,
	createStateChannel,
	defineSettings,
	owned,
	parseJsonIpcArg,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { createLauncherController, type LauncherController } from './controller.svelte.ts';
import type { BrowserContract } from './deps.types.ts';
import type { LauncherContract, SearchCategory } from './types.ts';
import { createUnifiedLauncher } from './unified.svelte.ts';

export * from './ir.ts';
export type {
	LauncherContract,
	LauncherService,
	SearchCategory,
	SearchProvider,
	SearchResult
} from './types.ts';
export {
	createUnifiedLauncher,
	evaluateMathOrUnit,
	fuzzyScore,
	looksLikeNavigableUrl,
	parseBrowserSearchScope,
	type BrowserSearchScope,
	type BrowserSearchScopeKind,
	type CalcEvaluation
} from './unified.svelte.ts';
export type { LauncherController } from './controller.svelte.ts';

export type LauncherTabId = 'all' | 'app' | 'extension' | 'clipboard' | 'emoji';

export interface LauncherModuleConfig {
	maxResults?: number;
	compactMode?: boolean;
	showFooter?: boolean;
	position?: 'center' | 'top' | 'bottom-left';
	searchPosition?: 'auto' | 'top' | 'bottom';
	width?: number;
	height?: number;
	escapeBehavior?: 'close_window' | 'navigate_back';
	wrapNavigation?: boolean;
	externalCommand?: string | string[];
	command?: string | string[];
	gnomeSearch?: boolean;
	'gnome-search'?: boolean;
}

export type LauncherPosition = 'center' | 'top' | 'top-left' | 'bottom-left';

/** Pure geometric anchor hint passed by any caller (launcher knows nothing about bars or panels). */
export interface LauncherAnchorSpec {
	readonly size?: number;
	readonly marginEdge?: number;
	readonly marginSide?: number;
}

export interface LauncherOverlayState {
	open: boolean;
	tab: LauncherTabId;
	openSeq: number;
	initialQuery?: string;
	selectAll?: boolean;
	positionOverride: LauncherPosition | null;
	anchorOverride: LauncherAnchorSpec | null;
}

function normalizePosition(raw?: unknown): LauncherPosition | null {
	if (raw === 'center' || raw === 'top' || raw === 'top-left' || raw === 'bottom-left') return raw;
	return null;
}

function normalizeAnchor(raw?: unknown): LauncherAnchorSpec | null {
	if (!raw || typeof raw !== 'object') return null;
	const a = raw as { size?: unknown; marginEdge?: unknown; marginSide?: unknown };
	const out: { size?: number; marginEdge?: number; marginSide?: number } = {};
	if (typeof a.size === 'number' && Number.isFinite(a.size)) out.size = a.size;
	if (typeof a.marginEdge === 'number' && Number.isFinite(a.marginEdge)) out.marginEdge = a.marginEdge;
	if (typeof a.marginSide === 'number' && Number.isFinite(a.marginSide)) out.marginSide = a.marginSide;
	return Object.keys(out).length > 0 ? out : null;
}

export const LAUNCHER_TABS: ReadonlyArray<{
	id: LauncherTabId;
	label: string;
	icon: string;
	shortcut: string;
	category?: SearchCategory;
}> = Object.freeze([
	{ id: 'all', label: 'All', icon: 'search', shortcut: 'Ctrl+1' },
	{ id: 'app', label: 'Apps', icon: 'apps', shortcut: 'Ctrl+2', category: 'app' },
	{ id: 'extension', label: 'Extensions', icon: 'extension', shortcut: 'Ctrl+3', category: 'extension' },
	{ id: 'clipboard', label: 'Clipboard', icon: 'content_paste', shortcut: 'Ctrl+4', category: 'clipboard' },
	{ id: 'emoji', label: 'Emoji', icon: 'mood', shortcut: 'Ctrl+5', category: 'emoji' }
]);

const slot = createModuleSlot<LauncherModuleConfig>();
export const getLauncherContext = slot.get;

let activeLauncher: LauncherContract | null = null;
let activeController: LauncherController | null = null;

const channel = createStateChannel<LauncherOverlayState>(
	{ open: false, tab: 'all', openSeq: 0, initialQuery: '', selectAll: false, positionOverride: null, anchorOverride: null },
	(snap) => slot.get()?.emit('launcher:state', snap)
);

export const getLauncherState = channel.get;
export const subscribeLauncherState = channel.subscribe;

/** Normalizes a CLI/IPC category name into a canonical {@link LauncherTabId}. */
export function normalizeLauncherTab(raw?: string): LauncherTabId {
	const key = String(raw ?? '').trim().toLowerCase();
	if (key === 'app' || key === 'apps' || key === 'applications') return 'app';
	if (key === 'ext' || key === 'extension' || key === 'extensions' || key === 'window' || key === 'windows') {
		return 'extension';
	}
	if (key === 'clipboard' || key === 'clip') return 'clipboard';
	if (key === 'emoji' || key === 'emojis' || key === 'symbols') return 'emoji';
	return 'all';
}

export function getLauncherService(): LauncherContract | null {
	return activeLauncher;
}

export function getLauncherController(): LauncherController | null {
	return activeController;
}

function getExternalLauncherCommand(config?: LauncherModuleConfig): string | string[] | null {
	const cmd = config?.externalCommand ?? config?.command;
	if (!cmd) return null;
	if (typeof cmd === 'string' && cmd.trim()) return cmd.trim();
	if (Array.isArray(cmd) && cmd.length > 0) return cmd;
	return null;
}

function launchExternalLauncher(cmd: string | string[]): void {
	const argv = parseCommandArgv(cmd);
	if (argv.length === 0) return;
	const bin = which(argv[0]) ?? argv[0];
	const resolved = [bin, ...argv.slice(1)];
	if (spawnInAppScope('external-launcher', resolved)) return;
	void exec(resolved).catch(() => {});
}

export async function openLauncher(
	category?: string,
	opts?: { initialQuery?: string; selectAll?: boolean; position?: LauncherPosition | null; anchor?: LauncherAnchorSpec | null }
): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const extCmd = getExternalLauncherCommand(slot.get()?.config);
	const tab = normalizeLauncherTab(category);
	if (extCmd) {
		launchExternalLauncher(extCmd);
		return { open: true, external: true, tab };
	}
	const cur = channel.get();
	channel.set({
		open: true,
		tab,
		openSeq: cur.openSeq + 1,
		initialQuery: typeof opts?.initialQuery === 'string' ? opts.initialQuery : '',
		selectAll: Boolean(opts?.selectAll),
		positionOverride: opts?.position ?? null,
		anchorOverride: opts?.anchor ?? null
	});
	return { open: true, external: false, tab };
}

export function closeLauncher(): { open: boolean } {
	activeController?.popToRoot();
	if (channel.get().open) {
		channel.set({ open: false, initialQuery: '', selectAll: false });
	}
	return { open: false };
}

async function openBrowserOmnibox(): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const browser = slot.use<BrowserContract>('browser');
	return openLauncher('all', {
		initialQuery: browser?.focusedTab?.url ?? '',
		selectAll: true
	});
}

async function reopenBrowserTab(
	sessionId?: string
): Promise<{ restored: boolean; sessionId: string | null }> {
	const browser = slot.use<BrowserContract>('browser');
	const cleanId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
	if (!browser?.connected) return { restored: false, sessionId: cleanId ?? null };
	await browser.restoreSession(cleanId);
	return { restored: true, sessionId: cleanId ?? null };
}

export function setLauncherTab(tab: LauncherTabId): void {
	if (channel.get().tab !== tab) channel.set({ tab });
}

export async function toggleLauncher(
	category?: string,
	opts?: { position?: LauncherPosition | null; anchor?: LauncherAnchorSpec | null }
): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const extCmd = getExternalLauncherCommand(slot.get()?.config);
	const cur = channel.get();
	const targetTab = category !== undefined ? normalizeLauncherTab(category) : cur.tab;
	if (extCmd) {
		launchExternalLauncher(extCmd);
		return { open: true, external: true, tab: targetTab };
	}
	if (cur.open && (category === undefined || cur.tab === targetTab)) {
		closeLauncher();
		return { open: false, external: false, tab: channel.get().tab };
	}
	return openLauncher(category ?? 'all', opts);
}

interface CompositorRulesLike {
	getState?(): Promise<{ layer_rules?: Array<Record<string, any>> }>;
	patchState?(patch: { layer_rules?: Array<Record<string, any>> }, opts?: { ephemeral?: boolean }): Promise<void>;
	updateLayerRules?(
		updater: (current: Array<Record<string, any>>) => Array<Record<string, any>> | null | undefined,
		opts?: { ephemeral?: boolean; save?: boolean }
	): Promise<boolean>;
	saveState?(): Promise<string>;
}

const NS_LAUNCHER = '^shell-launcher$';
const NS_LAUNCHER_SCRIM = '^shell-launcher-scrim$';

async function syncLauncherLayerRules(ctx: ModuleContext<LauncherModuleConfig>): Promise<void> {
	const comp = ctx.useOptional<CompositorRulesLike>('compositor');
	if (!comp?.updateLayerRules && (!comp?.getState || !comp?.patchState)) return;
	const applyUpdate = (current: Array<Record<string, any>>): Array<Record<string, any>> | null => {
		const existing = current.find((r) => r?.namespace === NS_LAUNCHER);
		const existingScrim = current.find((r) => r?.namespace === NS_LAUNCHER_SCRIM);
		const mainOk =
			existing?.open_animation_off === true && existing?.close_animation_off === true;
		const scrimOk =
			existingScrim?.open_animation_off === true && existingScrim?.close_animation_off === true;
		if (mainOk && scrimOk) return null;
		const next = current.filter(
			(r) => r?.namespace !== NS_LAUNCHER && r?.namespace !== NS_LAUNCHER_SCRIM
		);
		next.push({
			...(existing ?? {}),
			namespace: NS_LAUNCHER,
			open_animation_off: true,
			close_animation_off: true
		});
		next.push({
			...(existingScrim ?? {}),
			namespace: NS_LAUNCHER_SCRIM,
			open_animation_off: true,
			close_animation_off: true
		});
		return next;
	};
	try {
		if (typeof comp.updateLayerRules === 'function') {
			await comp.updateLayerRules(applyUpdate, { ephemeral: false });
		} else if (comp.getState && comp.patchState) {
			const live = await comp.getState();
			const current = Array.isArray(live?.layer_rules) ? live.layer_rules : [];
			const next = applyUpdate(current);
			if (next) {
				await comp.patchState({ layer_rules: next }, { ephemeral: false });
				await comp.saveState?.();
			}
		}
	} catch (err) {
		console.warn('[launcher] Failed to sync compositor layer rules:', err);
	}
}

export const launcherModule: ModuleBehavior<LauncherModuleConfig> = {
	async start(ctx) {
		const unbind = slot.bind(ctx);
		void syncLauncherLayerRules(ctx);
		const override = ctx.useOptional<LauncherContract>('launcher');
		const owned = override ? null : createUnifiedLauncher(ctx);
		if (owned) {
			try {
				await owned.start();
			} catch (err) {
				owned.stop();
				unbind();
				throw err;
			}
		}
		const resolved = override ?? owned;
		activeLauncher = resolved;
		if (resolved && !override) ctx.provide<LauncherContract>('launcher', resolved);
		if (resolved) {
			activeController = createLauncherController({
				ctx,
				launcher: resolved,
				onCloseLauncher: () => closeLauncher()
			});
		}

		let surfaceVisible = false;
		let notifySurface: (() => void) | null = null;
		const subscribeSurface = createSubscriber((update) => {
			notifySurface = update;
			return () => {
				if (notifySurface === update) notifySurface = null;
			};
		});
		const stopGlance = registerGlance('launcher', {
			glance: () => {
				subscribeSurface();
				return {
					icon: 'search',
					tooltip: 'Search & Launcher (Right-click for quick wheel)',
					available: !surfaceVisible,
					primary: () => void toggleLauncher(undefined, { position: 'bottom-left' })
				};
			}
		});

		const offEvents = bindEvents(ctx, {
			'launcher:surface': (payload: unknown) => {
				const next = Boolean(
					payload && typeof payload === 'object' && (payload as { visible?: unknown }).visible
				);
				if (next === surfaceVisible) return;
				surfaceVisible = next;
				notifySurface?.();
			},
			'launcher:open': (payload: unknown) => {
				if (typeof payload === 'string') {
					void openLauncher(payload);
					return;
				}
				if (payload && typeof payload === 'object') {
					const p = payload as { category?: unknown; initialQuery?: unknown; selectAll?: unknown; position?: unknown; anchor?: unknown };
					const category = p.category !== undefined ? String(p.category ?? '') : undefined;
					const initialQuery = typeof p.initialQuery === 'string' ? p.initialQuery : undefined;
					const selectAll = typeof p.selectAll === 'boolean' ? p.selectAll : undefined;
					const position = normalizePosition(p.position);
					const anchor = normalizeAnchor(p.anchor);
					void openLauncher(
						category,
						initialQuery !== undefined || selectAll !== undefined || position !== null || anchor !== null
							? { initialQuery, selectAll, position, anchor }
							: undefined
					);
					return;
				}
				void openLauncher(undefined);
			},
			'launcher:omnibox': () => void openBrowserOmnibox(),
			'launcher:close': () => closeLauncher(),
			'surface:close-all': () => closeLauncher(),
			'launcher:toggle': (payload: unknown) => {
				const category =
					typeof payload === 'string'
						? payload
						: payload && typeof payload === 'object' && 'category' in payload
							? String((payload as { category?: unknown }).category ?? '')
							: undefined;
				const position =
					payload && typeof payload === 'object' ? normalizePosition((payload as { position?: unknown }).position) : null;
				const anchor =
					payload && typeof payload === 'object' ? normalizeAnchor((payload as { anchor?: unknown }).anchor) : null;
				void toggleLauncher(category, position !== null || anchor !== null ? { position, anchor } : undefined);
			},
			'compositor:gesture-scrub': (ev: { target?: string; phase?: string; progress?: number }) => {
				if (ev?.phase === 'End' && ev?.target === 'launcher' && Number(ev.progress ?? 0) >= 0.42) {
					void toggleLauncher(undefined);
				}
			}
		});
		return () => {
			stopGlance();
			offEvents();
			channel.reset();
			activeController?.stop();
			activeController = null;
			owned?.stop();
			if (activeLauncher === resolved) activeLauncher = null;
			unbind();
		};
	},
	surfaces: {
		overlay: () => import('./LauncherOverlay.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'launcher',
		page: 'workspace/launcher',
		pages: [
			{
				id: 'workspace/launcher',
				category: 'workspace',
				label: 'Launcher',
				description:
					'Command palette (Spotlight / Vicinae style): compact mini mode, footer, keyboard navigation, result limit, and search sources. Size, position, and motion live in Settings → Layers.',
				icon: 'search',
				order: 25,
				keywords: ['raycast', 'apps', 'clipboard', 'emoji', 'calculator', 'files'],
				relatedPages: ['workspace/layers', 'workspace/dock', 'workspace/shortcuts', 'system/apps', 'system/nl-planner']
			}
		],
		groups: [
			{
				id: 'launcher-layout',
				page: 'workspace/launcher',
				title: 'Layout & Chrome',
				description: 'Mini mode, footer, and search input placement. Window size, position, and motion are configured in Settings → Layers.',
				order: 10,
				fields: [
					owned.toggle('compactMode', true, {
						label: 'Compact Mini Mode',
						description: 'Collapse to just the search bar until you start typing (press Ctrl+K or Down to expand)',
						icon: 'compress',
						keywords: ['vicinae', 'spotlight']
					}),
					owned.toggle('showFooter', false, {
						label: 'Show Footer Bar',
						description: 'Display the bottom status bar with primary action and Ctrl+K actions hint',
						icon: 'dock_to_bottom'
					}),
					owned.select(
						'searchPosition',
						'auto',
						[
							{ value: 'auto', label: 'Auto (Bottom for Start Menu)' },
							{ value: 'top', label: 'Top' },
							{ value: 'bottom', label: 'Bottom' }
						],
						{
							label: 'Search Input Position',
							description: 'Place the launcher textbox at the top or bottom of the dialog',
							icon: 'vertical_align_bottom'
						}
					)
				]
			},
			{
				id: 'launcher-behavior',
				page: 'workspace/launcher',
				title: 'Navigation & Search',
				description: 'Keyboard behavior, result limits, and search sources. Applies instantly.',
				order: 20,
				fields: [
					owned.select(
						'escapeBehavior',
						'close_window',
						[
							{ value: 'close_window', label: 'Close Launcher' },
							{ value: 'navigate_back', label: 'Navigate Back' }
						],
						{
							label: 'Escape Key Behavior',
							description:
								'When inside an extension or detail view: Escape either closes the whole launcher or steps back one view',
							icon: 'keyboard_return',
							keywords: ['esc']
						}
					),
					owned.toggle('wrapNavigation', true, {
						label: 'Wrap Navigation',
						description: 'Pressing Down on the last result jumps back to the first (and Up on the first to the last)',
						icon: 'loop',
						keywords: ['cycle']
					}),
					owned.slider('maxResults', 32, {
						label: 'Max Root Results',
						description: 'Maximum number of results shown in the root search list',
						icon: 'format_list_numbered',
						min: 8,
						max: 64,
						step: 4
					}),
					owned.toggle('gnomeSearch', true, {
						label: 'GNOME Search Providers',
						description:
							'Include results from installed GNOME Shell search providers (Files, Contacts, Calculator, …)',
						icon: 'manage_search',
						advanced: true,
						keywords: ['nautilus']
					}),
					owned.text('externalCommand', '', {
						label: 'External Launcher Command',
						description:
							'When set, the launcher shortcut runs this command (e.g. vicinae toggle, fuzzel) instead of the built-in palette. Leave empty to use the built-in launcher',
						icon: 'terminal',
						placeholder: 'vicinae toggle',
						advanced: true,
						keywords: ['rofi', 'wofi']
					})
				]
			}
		]
	}),
	ipc() {
		const parseIpcArg = (
			raw?: unknown
		): {
			category?: string;
			position: LauncherPosition | null;
			anchor: LauncherAnchorSpec | null;
			initialQuery?: string;
			selectAll?: boolean;
		} => {
			if (!raw) return { position: null, anchor: null };
			const obj = parseJsonIpcArg(raw);
			if (!obj) return { category: typeof raw === 'string' ? raw : undefined, position: null, anchor: null };
			return {
				category: obj.category !== undefined ? String(obj.category ?? '') : undefined,
				position: normalizePosition(obj.position),
				anchor: normalizeAnchor(obj.anchor),
				initialQuery:
					typeof obj.initialQuery === 'string'
						? obj.initialQuery
						: typeof obj.query === 'string'
							? obj.query
							: undefined,
				selectAll: typeof obj.selectAll === 'boolean' ? obj.selectAll : undefined
			};
		};
		return {
			toggle: (arg?: unknown) => {
				const { category, position, anchor } = parseIpcArg(arg);
				return toggleLauncher(category, position !== null || anchor !== null ? { position, anchor } : undefined);
			},
			open: (arg?: unknown) => {
				const { category, position, anchor, initialQuery, selectAll } = parseIpcArg(arg);
				return openLauncher(
					category,
					initialQuery !== undefined || selectAll !== undefined || position !== null || anchor !== null
						? { initialQuery, selectAll, position, anchor }
						: undefined
				);
			},
			omnibox: () => openBrowserOmnibox(),
			'reopen-tab': (sessionId?: string) => reopenBrowserTab(sessionId),
			reopenTab: (sessionId?: string) => reopenBrowserTab(sessionId),
			close: () => closeLauncher(),
			launchCommand: async (key: string, fallbackText?: string) => {
				if (channel.get().open && activeController?.activeFrame) {
					closeLauncher();
					return true;
				}
				await openLauncher('all');
				return (await activeController?.launchCommandByKey(key, fallbackText)) ?? false;
			},
			refresh: () => {
				activeController?.refreshAll();
				return { ok: true };
			},
			restartExtensions: async () => {
				const ok = (await activeController?.extensionRuntime.restartHost()) ?? false;
				activeController?.refreshAll();
				return { ok };
			},
			extensionLogs: async () => {
				const logs = (await activeController?.extensionRuntime.getHostLogs()) ?? [];
				return { logs };
			}
		};
	}
};

export default launcherModule;
