/**
 * Universal Launcher Session & Navigation Controller (`src/modules/launcher/controller.svelte.ts`).
 *
 * Pure extension & external-protocol host (ZERO hardcoded builtins):
 * - Navigation stack (`IRNavigationFrame[]`) for pushed views
 * - Raycast & Vicinae Extensions (`providers/extensions.ts`) — including external
 *   `clipboard:history`, `files:search`, `store:vicinae`, `store:raycast` extensions
 * - KDE KRunner D-Bus (`providers/krunner.ts`), GNOME SearchProvider2 (`unified.svelte.ts`),
 *   Raycast Script Commands (`providers/script-commands.ts`), Rofi Script Modes (`providers/rofi-modi.ts`)
 * - Vicinae Favorites, Fallbacks, and provider enable/disable filtering
 * - Action execution, Toast, HUD, and ConfirmAlert state
 */

import { clipboard } from '#sys/desktop';
import { openUriInAppScope } from './app-scope.ts';
import type { ModuleContext, Unsubscribe } from '#host';
import type {
	IRAction,
	IRAlertOptions,
	IRFormView,
	IRNavigationFrame,
	IRToast,
	IRViewNode
} from './ir.ts';
import { createExtensionRuntime, type ExtensionRuntimeManager } from './providers/extensions.ts';
import { createKRunnerProvider } from './providers/krunner.ts';
import { createRofiModesProvider } from './providers/rofi-modi.ts';
import { createScriptCommandsProvider } from './providers/script-commands.ts';
import type { LauncherContract, SearchResult } from './types.ts';
import { fuzzyScore } from './unified.svelte.ts';
import {
	isBuiltinProviderEnabled,
	isExtensionDisabled,
	loadVicinaeSettings,
	saveShellPreferenceOverrides,
	type VicinaeSettings
} from './vicinae-compat.ts';

export interface ActiveAlertState {
	readonly options: IRAlertOptions;
	readonly resolve: (confirmed: boolean) => void;
}

export interface LauncherController {
	readonly frames: IRNavigationFrame[];
	readonly activeFrame: IRNavigationFrame | null;
	readonly activeToast: IRToast | null;
	readonly activeHud: string | null;
	readonly activeAlert: ActiveAlertState | null;
	readonly vicinaeSettings: VicinaeSettings;
	readonly extensionRuntime: ExtensionRuntimeManager;
	readonly extensionsRevision: number;
	pushFrame(frame: IRNavigationFrame): void;
	replaceTopView(view: IRViewNode): void;
	popFrame(): boolean;
	popToRoot(): void;
	showToast(toast: IRToast): void;
	dismissToast(): void;
	showHud(title: string): void;
	confirmAlert(options: IRAlertOptions): Promise<boolean>;
	resolveAlert(confirmed: boolean): void;
	executeAction(
		action: IRAction,
		opts?: { formValues?: Record<string, unknown>; sessionId?: string }
	): Promise<void>;
	openResult(item: SearchResult, args?: Record<string, string>): Promise<void>;
	launchCommandByKey(key: string, fallbackText?: string): Promise<boolean>;
	isResultAllowedBySettings(item: SearchResult): boolean;
	isFavoriteItem(item: SearchResult): boolean;
	getFavoriteItems(): SearchResult[];
	getFallbackItems(query: string): SearchResult[];
	refreshAll(): void;
	stop(): void;
}

export function createLauncherController(opts: {
	ctx: ModuleContext<any>;
	launcher: LauncherContract;
	onCloseLauncher: () => void;
	onClearSearchBar?: () => void;
}): LauncherController {
	let frames = $state<IRNavigationFrame[]>([]);
	let extensionsRevision = $state(0);
	let activeToast = $state<IRToast | null>(null);
	let activeHud = $state<string | null>(null);
	let activeAlert = $state<ActiveAlertState | null>(null);
	let vicinaeSettings = $state<VicinaeSettings>(loadVicinaeSettings());

	let toastTimer: ReturnType<typeof setTimeout> | null = null;
	let hudTimer: ReturnType<typeof setTimeout> | null = null;
	const unsubs: Unsubscribe[] = [];

	function showToast(toast: IRToast) {
		if (toastTimer) clearTimeout(toastTimer);
		activeToast = toast;
		if (toast.style !== 'animated') {
			toastTimer = setTimeout(() => {
				if (activeToast?.id === toast.id) activeToast = null;
				toastTimer = null;
			}, 3600);
		}
	}

	function dismissToast() {
		if (toastTimer) clearTimeout(toastTimer);
		toastTimer = null;
		activeToast = null;
	}

	function showHud(title: string) {
		if (hudTimer) clearTimeout(hudTimer);
		activeHud = title;
		hudTimer = setTimeout(() => {
			activeHud = null;
			hudTimer = null;
		}, 2200);
	}

	function confirmAlert(options: IRAlertOptions): Promise<boolean> {
		if (activeAlert) {
			const prev = activeAlert;
			activeAlert = null;
			prev.resolve(false);
		}
		return new Promise((resolve) => {
			activeAlert = { options, resolve };
		});
	}

	function resolveAlert(confirmed: boolean) {
		const cur = activeAlert;
		activeAlert = null;
		cur?.resolve(confirmed);
	}

	function pushFrame(frame: IRNavigationFrame) {
		frames = [...frames, frame];
	}

	function replaceTopView(view: IRViewNode) {
		if (frames.length === 0) return;
		const top = frames[frames.length - 1];
		frames = [...frames.slice(0, -1), { ...top, view }];
	}

	function popFrame(): boolean {
		if (frames.length === 0) return false;
		const top = frames[frames.length - 1];
		if (top.source === 'extension' && top.sessionId) {
			extensionRuntime.stopSession(top.sessionId);
		}
		top.onPop?.();
		frames = frames.slice(0, -1);
		return true;
	}

	function popToRoot() {
		for (const f of frames) {
			if (f.source === 'extension' && f.sessionId) {
				extensionRuntime.stopSession(f.sessionId);
			}
			f.onPop?.();
		}
		frames = [];
	}

	const extensionRuntime = createExtensionRuntime({
		ctx: opts.ctx,
		scoreText: fuzzyScore,
		callbacks: {
			onRender(sessionId, view, depth, assetDir) {
				const idx = frames.findIndex((f) => f.sessionId === sessionId);
				if (idx >= 0) {
					const existing = frames[idx];
					const next = [...frames];
					next[idx] = {
						...existing,
						title: view.navigationTitle || existing.title,
						depth,
						assetDir: assetDir ?? existing.assetDir,
						view
					};
					frames = next;
				} else {
					frames = [
						...frames,
						{
							id: sessionId,
							title: view.navigationTitle || 'Extension',
							source: 'extension',
							sessionId,
							depth,
							assetDir,
							view
						}
					];
				}
			},
			onPop(sessionId) {
				const idx = frames.findIndex((f) => f.sessionId === sessionId);
				if (idx >= 0) {
					const removed = frames[idx];
					if (removed.source === 'extension' && removed.sessionId) {
						extensionRuntime.stopSession(removed.sessionId);
					}
					removed.onPop?.();
					frames = frames.filter((_, i) => i !== idx);
				}
			},
			onPopToRoot(clearSearch) {
				popToRoot();
				if (clearSearch) {
					opts.onClearSearchBar?.();
					opts.ctx.emit('launcher:clear-search');
				}
			},
			onToast(toast) {
				showToast(toast);
			},
			onDismissToast(id) {
				if (!id || activeToast?.id === id) dismissToast();
			},
			onHud(title) {
				showHud(title);
			},
			onCloseMainWindow(clearRootSearch) {
				if (clearRootSearch) {
					opts.onClearSearchBar?.();
					opts.ctx.emit('launcher:clear-search');
				}
				opts.onCloseLauncher();
			},
			onOpenPreferences(form: IRFormView, title: string, icon?: string) {
				pushFrame({
					id: form.id ?? `prefs-${Date.now()}`,
					title,
					icon,
					source: 'preferences',
					view: form
				});
			},
			onConfirmAlert(alertOpts) {
				return confirmAlert(alertOpts);
			},
			onClearSearchBar(sessionId) {
				const top = frames[frames.length - 1];
				if (sessionId && top?.sessionId && top.sessionId !== sessionId) return;
				opts.onClearSearchBar?.();
				opts.ctx.emit('launcher:clear-search');
			},
			onLaunchCommand(cmdOpts) {
				const findTarget = () => {
					if (cmdOpts.extensionName) {
						const ext = extensionRuntime.extensions.find((e) => {
							const dirName = e.dirPath.split('/').pop() ?? e.name;
							if (isExtensionDisabled(e.id) || isExtensionDisabled(dirName)) return false;
							return e.name === cmdOpts.extensionName || e.id === cmdOpts.extensionName;
						});
						const cmd = ext?.commands.find((c) => c.name === cmdOpts.name);
						if (ext && cmd) return { ext, cmd };
						const byCombined = extensionRuntime.findCommandByKey(
							`${cmdOpts.extensionName}:${cmdOpts.name}`
						);
						if (byCombined) return byCombined;
					}
					const byKey = extensionRuntime.findCommandByKey(cmdOpts.name);
					if (byKey) return byKey;
					for (const ext of extensionRuntime.extensions) {
						const dirName = ext.dirPath.split('/').pop() ?? ext.name;
						if (isExtensionDisabled(ext.id) || isExtensionDisabled(dirName)) continue;
						const cmd = ext.commands.find((c) => c.name === cmdOpts.name);
						if (cmd) return { ext, cmd };
					}
					return null;
				};
				const target = findTarget();
				if (!target) {
					const label = cmdOpts.extensionName
						? `${cmdOpts.extensionName}:${cmdOpts.name}`
						: cmdOpts.name;
					showToast({
						id: `launch-cmd-missing-${Date.now()}`,
						style: 'failure',
						title: 'Command not found',
						message: `Could not find command "${label}".`
					});
					return;
				}
				void extensionRuntime.launchExtensionCommand(target.ext, target.cmd, {
					args: cmdOpts.arguments,
					fallbackText: cmdOpts.fallbackText,
					launchType: cmdOpts.type,
					context: cmdOpts.context
				});
			},
			onUpdateCommandMetadata(sessionId, metadata) {
				if (!sessionId) return;
				const idx = frames.findIndex((f) => f.sessionId === sessionId);
				if (idx < 0) return;
				const existing = frames[idx];
				const nextSubtitle =
					metadata.subtitle === null
						? undefined
						: metadata.subtitle !== undefined
							? metadata.subtitle
							: existing.subtitle;
				if (nextSubtitle === existing.subtitle) return;
				const next = [...frames];
				next[idx] = { ...existing, subtitle: nextSubtitle };
				frames = next;
			},
			onExtensionsChanged() {
				extensionsRevision += 1;
			}
		}
	});

	const krunner = createKRunnerProvider();
	const scripts = createScriptCommandsProvider({
		scoreText: fuzzyScore,
		onToast: showToast,
		onHud: showHud
	});
	const rofiModes = createRofiModesProvider({
		scoreText: fuzzyScore,
		onReplaceView: replaceTopView,
		onClose: opts.onCloseLauncher
	});

	function refreshAll() {
		vicinaeSettings = loadVicinaeSettings();
		extensionRuntime.refresh();
		krunner.refresh();
		scripts.refresh();
		rofiModes.refresh();
	}

	// Register only external/ecosystem adapters (ZERO hardcoded builtins)
	unsubs.push(opts.launcher.registerProvider(extensionRuntime.provider));
	unsubs.push(opts.launcher.registerProvider(krunner.provider));
	unsubs.push(opts.launcher.registerProvider(scripts.provider));
	unsubs.push(opts.launcher.registerProvider(rofiModes.provider));

	function isResultAllowedBySettings(item: SearchResult): boolean {
		if (item.category === 'app' && !isBuiltinProviderEnabled('applications', vicinaeSettings)) {
			return false;
		}
		if (item.category === 'calc' && !isBuiltinProviderEnabled('calculator', vicinaeSettings)) {
			return false;
		}
		if (item.category === 'window' && !isBuiltinProviderEnabled('wm', vicinaeSettings)) {
			return false;
		}
		if (item.provider === 'actions' && !isBuiltinProviderEnabled('system', vicinaeSettings)) {
			return false;
		}
		if (item.provider === 'clipboard' && !isBuiltinProviderEnabled('clipboard', vicinaeSettings)) {
			return false;
		}
		if (item.provider === 'files' && !isBuiltinProviderEnabled('files', vicinaeSettings)) {
			return false;
		}
		if (item.provider === 'emoji' && !isBuiltinProviderEnabled('emoji', vicinaeSettings)) {
			return false;
		}
		return true;
	}

	function resolveExtensionCommandWithAlias(key: string) {
		return extensionRuntime.findCommandByKey(key) ?? null;
	}

	function isFavoriteItem(item: SearchResult): boolean {
		const favs = new Set(vicinaeSettings.favorites);
		if (favs.has(item.id)) return true;
		if (item.id.startsWith('ext:')) {
			const rest = item.id.slice(4);
			if (favs.has(rest)) return true;
		}
		return false;
	}

	function getFavoriteItems(): SearchResult[] {
		const out: SearchResult[] = [];
		const seen = new Set<string>();
		for (const favKey of vicinaeSettings.favorites) {
			const found = resolveExtensionCommandWithAlias(favKey);
			if (!found) continue;
			const id = `ext:${found.ext.id}:${found.cmd.name}`;
			if (seen.has(id)) continue;
			seen.add(id);
			out.push({
				id,
				provider: 'extensions',
				title: found.cmd.title,
				subtitle: found.cmd.subtitle || found.ext.title,
				irIcon: extensionRuntime.resolveIcon?.(found.ext, found.cmd) ?? found.cmd.icon ?? found.ext.icon ?? 'Plug',
				score: 1000,
				category: 'extension',
				accessories: [{ text: 'Extension' }],
				arguments: found.cmd.arguments,
				async activate(args) {
					await extensionRuntime.launchExtensionCommand(found.ext, found.cmd, { args });
				}
			});
		}
		return out;
	}

	async function executeAction(
		action: IRAction,
		execOpts?: { formValues?: Record<string, unknown>; sessionId?: string }
	): Promise<void> {
		const topFrame = frames[frames.length - 1];
		const sessionId = execOpts?.sessionId ?? topFrame?.sessionId;

		if (action.actionType === 'submitForm' && topFrame?.source === 'preferences') {
			const extId = topFrame.id.replace(/^prefs:/, '');
			if (execOpts?.formValues) {
				const formView = topFrame.view.type === 'form' ? topFrame.view : null;
				const missing = (formView?.fields ?? []).filter((field) => {
					if (!field.required) return false;
					if (field.kind === 'checkbox' || field.kind === 'separator' || field.kind === 'description') {
						return false;
					}
					const value = execOpts.formValues?.[field.id];
					if (Array.isArray(value)) return value.length === 0;
					return value === undefined || value === null || String(value).trim() === '';
				});
				if (missing.length > 0) {
					showToast({
						id: `prefs-required-${Date.now()}`,
						style: 'failure',
						title: 'Required Preferences Missing',
						message: missing.map((field) => field.title ?? field.id).join(', ')
					});
					return;
				}
				saveShellPreferenceOverrides(extId, execOpts.formValues);
				extensionRuntime.refresh();
				showToast({
					id: `prefs-saved-${Date.now()}`,
					style: 'success',
					title: 'Preferences Saved'
				});
				popFrame();
			}
			return;
		}

		if (action.actionType === 'openInBrowser' && action.url) {
			openUriInAppScope(action.url);
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.url]);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'open' && action.target) {
			openUriInAppScope(action.target);
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.target]);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'showInFinder' && action.target) {
			const dir = action.target.includes('/')
				? action.target.slice(0, action.target.lastIndexOf('/')) || '/'
				: action.target;
			openUriInAppScope(dir);
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.target]);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'copyToClipboard' && action.content !== undefined) {
			clipboard.writeText(action.content);
			showHud('Copied to Clipboard');
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.content]);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'paste' && action.content !== undefined) {
			clipboard.writeText(action.content);
			showHud('Copied to Clipboard');
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.content]);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'toggleQuickLook') {
			if (action.target) {
				openUriInAppScope(action.target);
			} else {
				showHud('Quick Look unavailable');
			}
			if (action.handlerId && sessionId) {
				extensionRuntime.sendEvent(sessionId, action.handlerId, [action.target ?? '']);
			}
			opts.onCloseLauncher();
			return;
		}

		if (action.actionType === 'pop') {
			if (topFrame?.source === 'extension' && topFrame.sessionId) {
				extensionRuntime.popSession(topFrame.sessionId);
			} else {
				popFrame();
			}
			return;
		}

		if (action.actionType === 'submitForm' && action.handlerId && sessionId) {
			extensionRuntime.sendEvent(sessionId, action.handlerId, [execOpts?.formValues ?? {}]);
			return;
		}

		if (action.pushView) {
			const view = await action.pushView();
			pushFrame({
				id: `push-${Date.now()}`,
				title: view.navigationTitle ?? action.title,
				icon: action.icon,
				source: 'native',
				view
			});
			return;
		}

		if (action.onAction) {
			await action.onAction();
			return;
		}

		if (action.handlerId && sessionId) {
			extensionRuntime.sendEvent(sessionId, action.handlerId, []);
		}
	}

	async function openResult(item: SearchResult, args?: Record<string, string>): Promise<void> {
		if (item.provider !== 'apps') {
			opts.launcher.recordUsage?.(item.id);
		}
		if (item.openView) {
			const view = await item.openView(args);
			pushFrame({
				id: `view-${item.id}-${Date.now()}`,
				title: view.navigationTitle ?? item.title,
				subtitle: item.subtitle,
				icon: item.irIcon ?? item.icon,
				source:
					item.category === 'rofi' ? 'rofi' : item.category === 'script' ? 'script' : 'native',
				view
			});
			return;
		}

		if (item.category === 'extension') {
			await item.activate(args);
			return;
		}

		opts.onCloseLauncher();
		try {
			await item.activate(args);
		} catch (err) {
			showToast({
				id: `launch-error-${Date.now()}`,
				style: 'failure',
				title: `Failed to open ${item.title}`,
				message: err instanceof Error ? err.message : String(err)
			});
			throw err;
		}
	}

	async function launchCommandByKey(key: string, fallbackText?: string): Promise<boolean> {
		const found = resolveExtensionCommandWithAlias(key);
		if (!found) return false;
		const res = await extensionRuntime.launchExtensionCommand(found.ext, found.cmd, {
			fallbackText
		});
		return Boolean(res);
	}

	function getFallbackItems(query: string): SearchResult[] {
		const q = query.trim();
		if (!q) return [];
		const out: SearchResult[] = [];
		const seen = new Set<string>();

		for (const fb of vicinaeSettings.fallbacks) {
			const found = resolveExtensionCommandWithAlias(fb);
			if (!found) continue;
			const key = `${found.ext.id}:${found.cmd.name}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({
				id: `fallback:${key}`,
				provider: 'fallback',
				title: found.cmd.title,
				subtitle: `Search "${q}"`,
				irIcon:
					extensionRuntime.resolveIcon?.(found.ext, found.cmd) ??
					found.cmd.icon ??
					found.ext.icon ??
					'MagnifyingGlass',
				score: 15,
				category: 'extension',
				accessories: [{ text: 'Fallback' }],
				async activate() {
					await extensionRuntime.launchExtensionCommand(found.ext, found.cmd, {
						fallbackText: q
					});
				}
			});
		}

		return out;
	}

	return {
		get frames() {
			return frames;
		},
		get activeFrame() {
			return frames.length > 0 ? frames[frames.length - 1] : null;
		},
		get activeToast() {
			return activeToast;
		},
		get activeHud() {
			return activeHud;
		},
		get activeAlert() {
			return activeAlert;
		},
		get vicinaeSettings() {
			return vicinaeSettings;
		},
		extensionRuntime,
		get extensionsRevision() {
			return extensionsRevision;
		},
		pushFrame,
		replaceTopView,
		popFrame,
		popToRoot,
		showToast,
		dismissToast,
		showHud,
		confirmAlert,
		resolveAlert,
		executeAction,
		openResult,
		launchCommandByKey,
		isResultAllowedBySettings,
		isFavoriteItem,
		getFavoriteItems,
		getFallbackItems,
		refreshAll,
		stop() {
			popToRoot();
			dismissToast();
			resolveAlert(false);
			if (hudTimer) {
				clearTimeout(hudTimer);
				hudTimer = null;
			}
			activeHud = null;
			for (const off of unsubs) off();
			unsubs.length = 0;
			extensionRuntime.stop();
		}
	};
}
