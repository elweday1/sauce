import { exec, which } from '#sys/process';
import { parseCommandArgv, spawnInAppScope } from './app-scope.ts';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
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

export type LauncherPosition = 'center' | 'top' | 'bottom-left';

export interface LauncherOverlayState {
	open: boolean;
	tab: LauncherTabId;
	openSeq: number;
	initialQuery?: string;
	selectAll?: boolean;
	positionOverride: LauncherPosition | null;
}

function normalizePosition(raw?: unknown): LauncherPosition | null {
	if (raw === 'center' || raw === 'top' || raw === 'bottom-left') return raw;
	return null;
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

let activeCtx: ModuleContext<LauncherModuleConfig> | null = null;
let activeLauncher: LauncherContract | null = null;
let activeController: LauncherController | null = null;
let state: LauncherOverlayState = {
	open: false,
	tab: 'all',
	openSeq: 0,
	initialQuery: '',
	selectAll: false,
	positionOverride: null
};
const listeners = new Set<(next: LauncherOverlayState) => void>();

function notify(): void {
	const snap = { ...state };
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate listener errors
		}
	}
	activeCtx?.emit('launcher:state', snap);
}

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

/** Returns the active module context while launcher is started. */
export function getLauncherContext(): ModuleContext<LauncherModuleConfig> | null {
	return activeCtx;
}

/** Returns the active launcher backend service while launcher is started. */
export function getLauncherService(): LauncherContract | null {
	return activeLauncher;
}

/** Returns the active universal launcher controller (navigation stack + extension runtime). */
export function getLauncherController(): LauncherController | null {
	return activeController;
}

/** Returns the current launcher overlay state snapshot. */
export function getLauncherState(): LauncherOverlayState {
	return { ...state };
}

/** Subscribes to launcher open/tab transitions. */
export function subscribeLauncherState(cb: (next: LauncherOverlayState) => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

function getExternalLauncherCommand(config?: LauncherModuleConfig): string | string[] | null {
	const raw = config as Record<string, unknown> | undefined;
	const cmd = config?.externalCommand ?? raw?.['external-command'] ?? config?.command;
	if (!cmd) return null;
	if (typeof cmd === 'string' && cmd.trim()) return cmd.trim();
	if (Array.isArray(cmd) && cmd.length > 0) return cmd as string[];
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

/** Opens the built-in launcher overlay OR delegates to configured external launcher. */
export async function openLauncher(
	category?: string,
	opts?: { initialQuery?: string; selectAll?: boolean; position?: LauncherPosition | null }
): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const extCmd = getExternalLauncherCommand(activeCtx?.config);
	const tab = normalizeLauncherTab(category);
	if (extCmd) {
		launchExternalLauncher(extCmd);
		return { open: true, external: true, tab };
	}
	const initialQuery = typeof opts?.initialQuery === 'string' ? opts.initialQuery : '';
	const selectAll = Boolean(opts?.selectAll);
	state = {
		open: true,
		tab,
		openSeq: state.openSeq + 1,
		initialQuery,
		selectAll,
		positionOverride: opts?.position ?? null
	};
	notify();
	return { open: true, external: false, tab };
}

/** Closes the launcher overlay. */
export function closeLauncher(): { open: boolean } {
	activeController?.popToRoot();
	const wasOpen = state.open;
	state = { ...state, open: false, initialQuery: '', selectAll: false };
	if (wasOpen) notify();
	return { open: false };
}

async function openBrowserOmnibox(): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const browser = activeCtx?.useOptional<BrowserContract>('browser');
	return openLauncher('all', {
		initialQuery: browser?.focusedTab?.url ?? '',
		selectAll: true
	});
}

async function reopenBrowserTab(
	sessionId?: string
): Promise<{ restored: boolean; sessionId: string | null }> {
	const browser = activeCtx?.useOptional<BrowserContract>('browser');
	const cleanId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : undefined;
	if (!browser?.connected) {
		return { restored: false, sessionId: cleanId ?? null };
	}
	await browser.restoreSession(cleanId);
	return { restored: true, sessionId: cleanId ?? null };
}

/** Sets the active launcher category tab while open. */
export function setLauncherTab(tab: LauncherTabId): void {
	if (state.tab === tab) return;
	state = { ...state, tab };
	notify();
}

/** Toggles the launcher overlay (or switches category if already open on a different tab). */
export async function toggleLauncher(
	category?: string,
	opts?: { position?: LauncherPosition | null }
): Promise<{ open: boolean; external: boolean; tab: LauncherTabId }> {
	const extCmd = getExternalLauncherCommand(activeCtx?.config);
	const targetTab = category !== undefined ? normalizeLauncherTab(category) : state.tab;
	if (extCmd) {
		launchExternalLauncher(extCmd);
		return { open: true, external: true, tab: targetTab };
	}
	if (state.open && (category === undefined || state.tab === targetTab)) {
		closeLauncher();
		return { open: false, external: false, tab: state.tab };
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
		activeCtx = ctx;
		void syncLauncherLayerRules(ctx);
		const override = ctx.useOptional<LauncherContract>('launcher');
		const owned = override ? null : createUnifiedLauncher(ctx);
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
		activeLauncher = resolved;
		if (resolved && !override) {
			ctx.provide<LauncherContract>('launcher', resolved);
		}

		if (resolved) {
			activeController = createLauncherController({
				ctx,
				launcher: resolved,
				onCloseLauncher: () => {
					closeLauncher();
				}
			});
		}

		const offOpen = ctx.on('launcher:open', (payload: unknown) => {
			if (typeof payload === 'string') {
				void openLauncher(payload);
				return;
			}
			if (payload && typeof payload === 'object') {
				const p = payload as {
					category?: unknown;
					initialQuery?: unknown;
					selectAll?: unknown;
					position?: unknown;
				};
				const category = p.category !== undefined ? String(p.category ?? '') : undefined;
				const initialQuery = typeof p.initialQuery === 'string' ? p.initialQuery : undefined;
				const selectAll = typeof p.selectAll === 'boolean' ? p.selectAll : undefined;
				const position = normalizePosition(p.position);
				void openLauncher(
					category,
					initialQuery !== undefined || selectAll !== undefined || position !== null
						? { initialQuery, selectAll, position }
						: undefined
				);
				return;
			}
			void openLauncher(undefined);
		});
		const offOmnibox = ctx.on('launcher:omnibox', () => {
			void openBrowserOmnibox();
		});
		const offClose = ctx.on('launcher:close', () => {
			closeLauncher();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			closeLauncher();
		});
		const offToggle = ctx.on('launcher:toggle', (payload: unknown) => {
			const category =
				typeof payload === 'string'
					? payload
					: payload && typeof payload === 'object' && 'category' in payload
						? String((payload as { category?: unknown }).category ?? '')
						: undefined;
			const position =
				payload && typeof payload === 'object'
					? normalizePosition((payload as { position?: unknown }).position)
					: null;
			void toggleLauncher(category, position !== null ? { position } : undefined);
		});
		const offGestureScrub = ctx.on<{
			target?: string;
			phase?: string;
			progress?: number;
		}>('compositor:gesture-scrub', (ev) => {
			if (ev?.phase === 'End' && ev?.target === 'launcher' && Number(ev.progress ?? 0) >= 0.42) {
				void toggleLauncher(undefined);
			}
		});
		return () => {
			offOpen();
			offOmnibox();
			offClose();
			offCloseAll();
			offToggle();
			offGestureScrub();
			state = {
				open: false,
				tab: 'all',
				openSeq: 0,
				initialQuery: '',
				selectAll: false,
				positionOverride: null
			};
			listeners.clear();
			activeController?.stop();
			activeController = null;
			if (owned) {
				owned.stop();
			}
			if (activeLauncher === resolved) activeLauncher = null;
			if (activeCtx === ctx) activeCtx = null;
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
					'Command palette (Spotlight / Vicinae style): compact mini mode, footer, size, screen position, keyboard navigation, result limit, and search sources',
				icon: 'search',
				order: 25,
				keywords: [
					'launcher',
					'search',
					'spotlight',
					'raycast',
					'vicinae',
					'command palette',
					'apps',
					'clipboard',
					'emoji',
					'calculator',
					'files'
				],
				relatedPages: ['workspace/dock', 'workspace/shortcuts', 'system/apps', 'system/nl-planner']
			}
		],
		groups: [
			{
				id: 'launcher-layout',
				page: 'workspace/launcher',
				title: 'Layout & Chrome',
				description: 'Window size, screen position, mini mode, and footer. Applies instantly to an open launcher.',
				order: 10,
				fields: [
					owned.toggle('compactMode', true, {
						label: 'Compact Mini Mode',
						description: 'Collapse to just the search bar until you start typing (press Ctrl+K or Down to expand)',
						icon: 'compress',
						keywords: ['launcher', 'compact', 'mini', 'minimal', 'collapse', 'search bar', 'vicinae', 'spotlight']
					}),
					owned.toggle('showFooter', false, {
						label: 'Show Footer Bar',
						description: 'Display the bottom status bar with primary action and Ctrl+K actions hint',
						icon: 'dock_to_bottom',
						keywords: ['launcher', 'footer', 'status bar', 'actions', 'hint', 'ctrl+k']
					}),
					owned.select(
						'position',
						'top',
						[
							{ value: 'top', label: 'Top' },
							{ value: 'center', label: 'Center' },
							{ value: 'bottom-left', label: 'Bottom-Left (Start Menu)' }
						],
						{
							label: 'Screen Position',
							description: 'Placement of the launcher: top edge, centered, or bottom-left above the corner deck',
							icon: 'align_vertical_center',
							keywords: ['launcher', 'center', 'top', 'bottom', 'start', 'menu', 'position', 'alignment', 'placement', 'screen']
						}
					),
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
							icon: 'vertical_align_bottom',
							keywords: ['launcher', 'search', 'input', 'textbox', 'bottom', 'top', 'start menu']
						}
					),
					owned.slider('width', 770, {
						label: 'Window Width',
						description: 'Width of the launcher dialog (clamped to fit the monitor)',
						icon: 'width',
						min: 520,
						max: 1100,
						step: 10,
						unit: 'px',
						keywords: ['launcher', 'width', 'size', 'wide', 'dialog']
					}),
					owned.slider('height', 480, {
						label: 'Expanded Height',
						description: 'Height of the launcher once it shows results or an extension view',
						icon: 'height',
						min: 320,
						max: 760,
						step: 20,
						unit: 'px',
						keywords: ['launcher', 'height', 'size', 'tall', 'dialog']
					})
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
							keywords: ['launcher', 'escape', 'esc', 'back', 'close', 'dismiss', 'keyboard']
						}
					),
					owned.toggle('wrapNavigation', true, {
						label: 'Wrap Navigation',
						description: 'Pressing Down on the last result jumps back to the first (and Up on the first to the last)',
						icon: 'loop',
						keywords: ['launcher', 'wrap', 'navigation', 'loop', 'cycle', 'arrow keys', 'selection']
					}),
					owned.slider('maxResults', 32, {
						label: 'Max Root Results',
						description: 'Maximum number of results shown in the root search list',
						icon: 'format_list_numbered',
						min: 8,
						max: 64,
						step: 4,
						keywords: ['launcher', 'results', 'limit', 'count', 'max', 'list length']
					}),
					owned.toggle('gnomeSearch', true, {
						label: 'GNOME Search Providers',
						description:
							'Include results from installed GNOME Shell search providers (Files, Contacts, Calculator, …)',
						icon: 'manage_search',
						advanced: true,
						keywords: ['launcher', 'gnome', 'search provider', 'nautilus', 'contacts', 'sources', 'files']
					}),
					owned.text('externalCommand', '', {
						label: 'External Launcher Command',
						description:
							'When set, the launcher shortcut runs this command (e.g. vicinae toggle, fuzzel) instead of the built-in palette. Leave empty to use the built-in launcher',
						icon: 'terminal',
						placeholder: 'vicinae toggle',
						advanced: true,
						keywords: ['launcher', 'external', 'command', 'fuzzel', 'rofi', 'vicinae', 'wofi', 'replace', 'advanced']
					})
				]
			}
		]
	}),
	ipc() {
		const parseIpcArg = (
			raw?: unknown
		): { category?: string; position: LauncherPosition | null; initialQuery?: string; selectAll?: boolean } => {
			if (!raw) return { position: null };
			let obj: Record<string, unknown> | null = null;
			if (typeof raw === 'string') {
				const trimmed = raw.trim();
				if (trimmed.startsWith('{')) {
					try {
						const parsed = JSON.parse(trimmed);
						if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
					} catch {
						return { category: raw, position: null };
					}
				} else {
					return { category: raw, position: null };
				}
			} else if (typeof raw === 'object') {
				obj = raw as Record<string, unknown>;
			}
			if (!obj) return { position: null };
			return {
				category: obj.category !== undefined ? String(obj.category ?? '') : undefined,
				position: normalizePosition(obj.position),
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
				const { category, position } = parseIpcArg(arg);
				return toggleLauncher(category, position !== null ? { position } : undefined);
			},
			open: (arg?: unknown) => {
				const { category, position, initialQuery, selectAll } = parseIpcArg(arg);
				return openLauncher(
					category,
					initialQuery !== undefined || selectAll !== undefined || position !== null
						? { initialQuery, selectAll, position }
						: undefined
				);
			},
			omnibox: () => openBrowserOmnibox(),
			'reopen-tab': (sessionId?: string) => reopenBrowserTab(sessionId),
			reopenTab: (sessionId?: string) => reopenBrowserTab(sessionId),
			close: () => closeLauncher(),
			launchCommand: async (key: string, fallbackText?: string) => {
				if (state.open && activeController?.activeFrame) {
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
