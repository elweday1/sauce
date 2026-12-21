/**
 * Raycast & Vicinae Extension Runtime Bridge (`src/modules/launcher/providers/extensions.ts`).
 *
 * Bridges GJS (`shell` launcher module) <-> Node.js `extension-host.mjs`:
 * - Discovers installed extensions from `~/.local/share/vicinae/extensions/`
 *   and `~/.config/shell/launcher/extensions/`, watching both roots for live changes.
 * - Attaches the extension host INSIDE the supervised `sauce-core` Node/Bun worker on
 *   first command launch (zero external Node child process, zero idle overhead).
 * - Falls back to the standalone NDJSON extension-host process only when the worker is absent.
 * - Bridges host APIs (`Clipboard`, `WindowManagement`, `open`, `showToast`,
 *   `showHUD`, `confirmAlert`, `openExtensionPreferences`) directly into `shell`.
 */

import { apps, clipboard, env, monitors, paths } from '#sys/desktop';
import { existsSync, watch } from '#sys/fs';
import { spawn, which, type ChildProcess } from '#sys/process';
import { openUriInAppScope } from '../app-scope.ts';
import type { ModuleContext } from '#host';
import type { ClipboardContract } from '../deps.types.ts';
import type { CompositorContract } from '../deps.types.ts';
import type {
	IRAlertOptions,
	IRCommandManifest,
	IRExtensionManifest,
	IRFormField,
	IRFormView,
	IRToast,
	IRViewNode
} from '../ir.ts';
import type { SearchProvider, SearchResult } from '../types.ts';
import {
	discoverInstalledExtensions,
	getExtensionCommandKeys,
	getShellLauncherConfigDir,
	getVicinaeDataDir,
	isExtensionDisabled,
	isExtensionEntrypointEnabled,
	loadVicinaeSettings,
	resolveExtensionPreferences,
	saveShellPreferenceOverrides,
	type VicinaeSettings
} from '../vicinae-compat.ts';

export interface ExtensionLaunchCommandOptions {
	name: string;
	extensionName?: string;
	type?: 'userInitiated' | 'background';
	arguments?: Record<string, string>;
	context?: Record<string, unknown>;
	fallbackText?: string;
	sourceSessionId?: string;
}

export interface ExtensionHostCallbacks {
	onRender(sessionId: string, view: IRViewNode, depth: number, assetDir?: string): void;
	onPop(sessionId: string): void;
	onPopToRoot(clearSearchBar?: boolean): void;
	onToast(toast: IRToast): void;
	onDismissToast?(id?: string): void;
	onHud(title: string): void;
	onCloseMainWindow(clearRootSearch?: boolean): void;
	onOpenPreferences(view: IRFormView, title: string, icon?: string): void;
	onConfirmAlert(opts: IRAlertOptions): Promise<boolean>;
	onClearSearchBar(sessionId: string): void;
	onLaunchCommand?(options: ExtensionLaunchCommandOptions): void;
	onUpdateCommandMetadata?(sessionId: string, metadata: { subtitle?: string | null }): void;
	onExtensionsChanged?(): void;
}

const RENDER_PAYLOAD_PREFIX = '\u0000sauce-payload:';
const RENDER_PAYLOAD_SUFFIX = '\u0000';

function getRenderPayloadCache(): Map<string, string> {
	const g = globalThis as Record<string, any>;
	if (!(g.__SAUCE_EXT_RENDER_PAYLOAD_CACHE__ instanceof Map)) {
		g.__SAUCE_EXT_RENDER_PAYLOAD_CACHE__ = new Map<string, string>();
	}
	return g.__SAUCE_EXT_RENDER_PAYLOAD_CACHE__ as Map<string, string>;
}

function hydrateRenderPayloadStrings<T>(value: T): T {
	if (typeof value === 'string') {
		if (
			value.startsWith(RENDER_PAYLOAD_PREFIX) &&
			value.endsWith(RENDER_PAYLOAD_SUFFIX) &&
			value.length > RENDER_PAYLOAD_PREFIX.length + RENDER_PAYLOAD_SUFFIX.length
		) {
			const id = value.slice(RENDER_PAYLOAD_PREFIX.length, -RENDER_PAYLOAD_SUFFIX.length);
			return (getRenderPayloadCache().get(id) ?? '') as unknown as T;
		}
		return value;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			value[i] = hydrateRenderPayloadStrings(value[i]);
		}
		return value;
	}
	if (value && typeof value === 'object') {
		const obj = value as Record<string, unknown>;
		for (const key of Object.keys(obj)) {
			obj[key] = hydrateRenderPayloadStrings(obj[key]);
		}
		return value;
	}
	return value;
}

export interface ExtensionRuntimeManager {
	readonly provider: SearchProvider;
	readonly extensions: IRExtensionManifest[];
	refresh(): void;
	launchExtensionCommand(
		ext: IRExtensionManifest,
		cmd: IRCommandManifest,
		opts?: {
			args?: Record<string, string>;
			fallbackText?: string;
			launchType?: 'userInitiated' | 'background';
			context?: Record<string, unknown>;
		}
	): Promise<{ sessionId: string; mode: IRCommandManifest['mode'] } | null>;
	sendEvent(sessionId: string, handlerId: string, args?: unknown[]): void;
	popSession(sessionId: string): void;
	stopSession(sessionId: string): void;
	openPreferencesView(extId: string, cmdName?: string): IRFormView | null;
	findCommandByKey(key: string): { ext: IRExtensionManifest; cmd: IRCommandManifest } | null;
	resolveIcon?: (ext: IRExtensionManifest, cmd?: IRCommandManifest) => string | undefined;
	restartHost(): Promise<boolean>;
	getHostLogs(): Promise<string[]>;
	stop(): void;
}

function resolveExtensionHostPath(): string | null {
	const candidates: string[] = [];
	const pwd = env.get('PWD') ?? '';
	const home = paths.home();

	// Check relative to running shell bundle / dist / source tree
	const scriptDir = (() => {
		try {
			const metaUrl = import.meta?.url ?? '';
			if (metaUrl.startsWith('file://')) {
				const p = decodeURIComponent(metaUrl.slice('file://'.length));
				return p.slice(0, p.lastIndexOf('/'));
			}
		} catch {
			// ignore
		}
		return '';
	})();

	if (scriptDir) {
		candidates.push(`${scriptDir}/../runtime/extension-host.mjs`);
		candidates.push(`${scriptDir}/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${scriptDir}/runtime/extension-host.mjs`);
	}
	if (pwd) {
		candidates.push(`${pwd}/dist/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${pwd}/src/modules/launcher/runtime/extension-host.mjs`);
	}
	if (home) {
		candidates.push(`${home}/.gemini/antigravity/scratch/shell/dist/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${home}/.gemini/antigravity/scratch/shell/src/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(paths.data('shell', 'modules', 'launcher', 'runtime', 'extension-host.mjs'));
	}

	for (const p of candidates) {
		try {
			if (existsSync(p)) return p;
		} catch {
			// ignore
		}
	}
	return null;
}

export function createExtensionRuntime(opts: {
	ctx: ModuleContext<any>;
	scoreText: (query: string, target: string) => number;
	callbacks: ExtensionHostCallbacks;
}): ExtensionRuntimeManager {
	let extensions: IRExtensionManifest[] = discoverInstalledExtensions();
	let vicinaeSettings: VicinaeSettings = loadVicinaeSettings();
	let workerChild: ChildProcess | null = null;
	let writeChain: Promise<void> = Promise.resolve();
	let readyPromise: Promise<boolean> | null = null;
	let resolveReady: ((ok: boolean) => void) | null = null;
	let readyTimer: ReturnType<typeof setTimeout> | null = null;
	let nextSessionSeq = 1;
	let workerSubscribed = false;
	let unsubWorkerEvents: (() => void) | null = null;
	let unsubWorkerRpc: (() => void) | null = null;
	let refreshDebounce: ReturnType<typeof setTimeout> | null = null;
	const extensionWatchers = new Map<string, () => void>();
	const activeSessions = new Map<
		string,
		{
			ext: IRExtensionManifest;
			cmd: IRCommandManifest;
			supervised: boolean;
			startedAt: number;
			startupTimer: ReturnType<typeof setTimeout> | null;
		}
	>();

	function clearSession(sessionId: string): void {
		const session = activeSessions.get(sessionId);
		if (session?.startupTimer) {
			clearTimeout(session.startupTimer);
			session.startupTimer = null;
		}
		activeSessions.delete(sessionId);
	}

	function touchSession(sessionId: string): void {
		const session = activeSessions.get(sessionId);
		if (!session) return;
		if (session.startupTimer) {
			clearTimeout(session.startupTimer);
			session.startupTimer = null;
		}
	}

	function armStartupWatchdog(
		sessionId: string,
		session: {
			ext: IRExtensionManifest;
			cmd: IRCommandManifest;
			supervised: boolean;
			startedAt: number;
			startupTimer: ReturnType<typeof setTimeout> | null;
		}
	): void {
		session.startupTimer = setTimeout(() => {
			const live = activeSessions.get(sessionId);
			if (!live || live !== session) return;
			clearSession(sessionId);
			writeLine({ type: 'stop', sessionId });
			opts.callbacks.onToast({
				id: `ext-timeout-${Date.now()}`,
				style: 'failure',
				title: `${session.ext.title} timed out`,
				message: `No response from extension within 12 seconds (${session.cmd.name}).`
			});
		}, 12_000);
	}

	function extensionSignature(list: readonly IRExtensionManifest[]): string {
		return list
			.map((e) => `${e.id}:${e.dirPath}:${e.title}:${e.commands.map((c) => c.name).join(',')}`)
			.sort()
			.join('\n');
	}

	function refreshRuntime(notify = false): void {
		const previous = extensionSignature(extensions);
		extensions = discoverInstalledExtensions();
		vicinaeSettings = loadVicinaeSettings();
		watchExtensionDir(`${shellLauncherDir}/extensions`, shellLauncherDir);
		watchExtensionDir(`${vicinaeDataDir}/extensions`, vicinaeDataDir);
		for (const ext of extensions) {
			watchExtensionDir(ext.dirPath, ext.dirPath);
		}
		if (notify && extensionSignature(extensions) !== previous) {
			try {
				opts.callbacks.onExtensionsChanged?.();
			} catch {
				// ignore listener failure
			}
		}
	}

	function scheduleRefresh(): void {
		if (refreshDebounce) clearTimeout(refreshDebounce);
		refreshDebounce = setTimeout(() => {
			refreshDebounce = null;
			refreshRuntime(true);
		}, 120);
	}

	function watchExtensionDir(dirPath: string, parentDir: string): void {
		const watchTarget = existsSync(dirPath) ? dirPath : parentDir;
		if (!watchTarget || extensionWatchers.has(watchTarget)) return;
		try {
			const unsub = watch(watchTarget, (ev) => {
				const changed = `${ev.path ?? ''}\n${ev.otherPath ?? ''}`;
				if (!changed.includes(dirPath)) return;
				scheduleRefresh();
				if (!extensionWatchers.has(dirPath) && existsSync(dirPath)) {
					watchExtensionDir(dirPath, parentDir);
				}
			});
			if (typeof unsub === 'function') extensionWatchers.set(watchTarget, unsub);
		} catch {
			// Filesystem watches are best-effort (e.g. read-only/headless environments)
		}
	}

	const shellLauncherDir = getShellLauncherConfigDir();
	const vicinaeDataDir = getVicinaeDataDir();
	watchExtensionDir(`${shellLauncherDir}/extensions`, shellLauncherDir);
	watchExtensionDir(`${vicinaeDataDir}/extensions`, vicinaeDataDir);

	function usingSupervisedWorker(): boolean {
		return Boolean(opts.ctx.worker?.running);
	}

	function ensureWorkerBridgeBindings(): void {
		const bridge = opts.ctx.worker;
		if (!bridge || workerSubscribed) return;
		workerSubscribed = true;
		unsubWorkerEvents = bridge.subscribe('launcher', (msg) => {
			if (msg.topic === 'ext' && msg.payload && typeof msg.payload === 'object') {
				handleWorkerMessage(msg.payload as Record<string, unknown>);
			}
		});
		unsubWorkerRpc = bridge.registerRpcHandler('launcher', async (method, payload) => {
			if (method !== 'extRpc') return {};
			const rpcMethod = String(payload.method ?? '');
			const rpcPayload =
				payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)
					? (payload.payload as Record<string, unknown>)
					: {};
			return await executeRpcCall(rpcMethod, rpcPayload);
		});
	}

	function writeLine(payload: Record<string, unknown>, forceLocal = false): boolean {
		const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
		const session = sid ? activeSessions.get(sid) : undefined;
		const useWorker = !forceLocal && (session ? session.supervised : usingSupervisedWorker());
		if (useWorker && opts.ctx.worker?.running) {
			void opts.ctx.worker.call('launcher', 'extSend', payload).catch(() => {});
			return true;
		}
		const target = workerChild;
		if (!target) return false;
		const line = `${JSON.stringify(payload)}\n`;
		writeChain = writeChain.then(
			() => {
				if (workerChild !== target) return;
				return target.writeStdin(line).catch(() => {});
			},
			() => {
				if (workerChild !== target) return;
				return target.writeStdin(line).catch(() => {});
			}
		);
		return true;
	}

	function resolveExtIcon(ext: IRExtensionManifest, cmd?: IRCommandManifest): string | undefined {
		const raw = cmd?.icon ?? ext.icon;
		if (!raw) return 'Plug';
		if (raw.startsWith('/') || raw.startsWith('http://') || raw.startsWith('https://')) {
			return raw;
		}
		if (/\.(png|jpg|jpeg|webp|svg|gif|ico)$/i.test(raw)) {
			const assetPath = `${ext.dirPath}/assets/${raw}`;
			if (existsSync(assetPath)) {
				return assetPath;
			}
			const rootPath = `${ext.dirPath}/${raw}`;
			if (existsSync(rootPath)) {
				return rootPath;
			}
		}
		return raw;
	}

	function buildPreferencesForm(ext: IRExtensionManifest, cmd?: IRCommandManifest): IRFormView {
		const current = resolveExtensionPreferences(ext, cmd, vicinaeSettings);
		const defs = [...(ext.preferences ?? []), ...(cmd?.preferences ?? [])];
		const fields: IRFormField[] = defs.map((d) => {
			let kind: IRFormField['kind'] = 'textField';
			if (d.type === 'password') kind = 'passwordField';
			else if (d.type === 'checkbox') kind = 'checkbox';
			else if (d.type === 'dropdown') kind = 'dropdown';
			else if (d.type === 'file' || d.type === 'directory') kind = 'filePicker';

			const rawValue = current[d.name] ?? d.default ?? (kind === 'checkbox' ? false : undefined);
			const value =
				kind === 'dropdown' && (rawValue === undefined || rawValue === null || rawValue === '')
					? d.data?.[0]?.value
					: rawValue;
			return {
				kind,
				id: d.name,
				title: d.title ?? d.name,
				label: d.label ?? d.description,
				placeholder: d.placeholder,
				info: d.description,
				required: Boolean(d.required),
				value,
				defaultValue: d.default,
				options: d.data?.map((o) => ({ title: o.title, value: o.value }))
			};
		});

		return {
			type: 'form',
			id: `prefs:${ext.id}`,
			navigationTitle: `${ext.title} Preferences`,
			fields,
			actions: {
				title: 'Preferences',
				items: [
					{
						kind: 'action',
						id: 'save-prefs',
						title: 'Save Preferences',
						icon: 'CheckCircle',
						actionType: 'submitForm',
						onAction: () => {
							// handled by FormView submit callback
						}
					}
				]
			}
		};
	}

	async function executeRpcCall(
		method: string,
		payload: Record<string, unknown>
	): Promise<Record<string, unknown>> {
		if (method === 'confirmAlert') {
			const confirmed = await opts.callbacks.onConfirmAlert({
				title: String(payload.title ?? 'Confirm'),
				message: typeof payload.message === 'string' ? payload.message : undefined,
				icon: payload.icon as IRAlertOptions['icon'],
				primaryAction: payload.primaryAction as IRAlertOptions['primaryAction'],
				dismissAction: payload.dismissAction as IRAlertOptions['dismissAction']
			});
			return { confirmed };
		}
		if (method === 'clipboardReadText') {
			const clip = opts.ctx.useOptional<ClipboardContract>('clipboard');
			const offset = Number(payload.offset ?? 0);
			const entries = clip?.entries ?? [];
			const entry = entries[offset];
			return { text: entry?.text ?? '' };
		}
		if (method === 'clipboardReadHistory') {
			const clip = opts.ctx.useOptional<ClipboardContract>('clipboard');
			const entries = (clip?.entries ?? []).map((e) => ({
				id: e.id,
				text: e.text ?? '',
				imagePath: e.imagePath,
				timestamp: e.timestamp,
				pinned: Boolean(e.pinned)
			}));
			return { entries };
		}
		if (method === 'getWindows') {
			const comp = opts.ctx.useOptional<CompositorContract>('compositor');
			const wins = (comp?.windows ?? []).map((w) => ({
				id: String(w.id),
				title: w.title ?? '',
				application: { name: w.appId ?? '', path: '', bundleId: w.appId ?? '' },
				focused: Boolean(w.focused),
				workspaceId: w.workspaceId ?? null,
				output: w.output ?? null,
				floating: Boolean(w.floating),
				fullscreen: Boolean(w.fullscreen),
				urgent: Boolean(w.urgent),
				pid: w.pid
			}));
			return { windows: wins };
		}
		if (method === 'windowAction') {
			const comp = opts.ctx.useOptional<CompositorContract>('compositor');
			if (!comp) return { ok: false };
			const action = String(payload.action ?? '');
			const rawId = payload.windowId;
			const numericId = Number(rawId);
			const hasNumericId = rawId !== undefined && rawId !== null && Number.isFinite(numericId);
			const targetId = hasNumericId ? numericId : (rawId as any);
			const targetWindow =
				hasNumericId && action === 'getBounds'
					? (comp.windows ?? []).find((w) => String(w.id) === String(rawId))
					: undefined;
			switch (action) {
				case 'focus':
					if (hasNumericId) await comp.focusWindow?.(numericId);
					return { ok: true };
				case 'close':
					if (hasNumericId) await comp.closeWindow?.(numericId);
					return { ok: true };
				case 'toggleFullscreen':
					await comp.toggleWindowFullscreen?.(targetId);
					return { ok: true };
				case 'toggleFloating':
					await comp.toggleWindowFloating?.(targetId);
					return { ok: true };
				case 'moveToWorkspace':
					if (hasNumericId && payload.workspaceIdOrIdx !== undefined) {
						await comp.moveWindowToWorkspace?.(numericId, payload.workspaceIdOrIdx as any);
					}
					return { ok: true };
				case 'setBounds': {
					const bounds =
						payload.bounds && typeof payload.bounds === 'object'
							? (payload.bounds as Record<string, unknown>)
							: {};
					const optionalComp = comp as any;
					const apply =
						typeof optionalComp?.setWindowBounds === 'function'
							? optionalComp.setWindowBounds.bind(optionalComp)
							: typeof optionalComp?.moveResizeWindow === 'function'
								? optionalComp.moveResizeWindow.bind(optionalComp)
								: null;
					if (apply) {
						await apply(targetId, bounds);
						return { ok: true };
					}
					return { ok: false, unsupported: true };
				}
				case 'getBounds': {
					if (!targetWindow) return { ok: true, bounds: null };
					const geometry =
						(targetWindow as any).bounds ??
						(targetWindow as any).geometry ??
						(targetWindow as any).rect ??
						null;
					return { ok: true, bounds: geometry };
				}
				default:
					return { ok: false };
			}
		}
		if (method === 'getApplications') {
			const appEntries = apps.list().map((app) => ({
				name: app.name,
				path: app.executable,
				bundleId: app.id
			}));
			return { applications: appEntries };
		}
		if (method === 'getScreens') {
			let monitorList: readonly any[];
			try {
				monitorList = monitors.all;
			} catch {
				monitorList = [];
			}
			const screens = monitorList.map((m, idx) => {
				const geometry = m.geometry ?? { x: 0, y: 0, width: 1920, height: 1080 };
				const bounds = {
					x: Number(geometry.x ?? 0),
					y: Number(geometry.y ?? 0),
					width: Number(geometry.width ?? 1920),
					height: Number(geometry.height ?? 1080)
				};
				const name = m.connector || m.model || `Screen ${idx + 1}`;
				return {
					id: m.connector || m.id || String(idx + 1),
					name,
					bounds,
					workArea: { ...bounds },
					visibleBounds: { ...bounds },
					scaleFactor: Number(m.scaleFactor ?? 1),
					primary: idx === 0,
					mirroring: null
				};
			});
			return { screens };
		}
		if (method === 'getFrontmostApplication') {
			const comp = opts.ctx.useOptional<CompositorContract>('compositor');
			const focused = (comp?.windows ?? []).find((w) => w.focused);
			return {
				application: {
					name: focused?.appId ?? 'Desktop',
					path: ''
				}
			};
		}
		return {};
	}

	async function handleRpc(id: string, method: string, payload: Record<string, unknown>) {
		try {
			const result = await executeRpcCall(method, payload);
			writeLine({ type: 'rpcReply', id, result });
		} catch (err) {
			writeLine({
				type: 'rpcReply',
				id,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	function handleWorkerMessage(msg: Record<string, unknown>) {
		const type = String(msg.type ?? '');
		const incomingSid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
		if (incomingSid) touchSession(incomingSid);
		if (type === 'ready') {
			if (readyTimer) {
				clearTimeout(readyTimer);
				readyTimer = null;
			}
			resolveReady?.(true);
			resolveReady = null;
			return;
		}
		if (type === 'payload') {
			const id = typeof msg.id === 'string' ? msg.id : '';
			const value = typeof msg.value === 'string' ? msg.value : '';
			if (id) getRenderPayloadCache().set(id, value);
			return;
		}
		if (type === 'render') {
			const sid = String(msg.sessionId ?? '');
			const view = msg.view as IRViewNode | undefined;
			const depth = Number(msg.depth ?? 1);
			const meta = activeSessions.get(sid);
			const assetDir = meta ? `${meta.ext.dirPath}/assets` : undefined;
			if (sid && view) {
				opts.callbacks.onRender(sid, hydrateRenderPayloadStrings(view), depth, assetDir);
			}
			return;
		}
		if (type === 'pop') {
			opts.callbacks.onPop(String(msg.sessionId ?? ''));
			return;
		}
		if (type === 'popToRoot') {
			opts.callbacks.onPopToRoot(Boolean(msg.clearSearchBar));
			return;
		}
		if (type === 'toast' && msg.toast && typeof msg.toast === 'object') {
			opts.callbacks.onToast(msg.toast as IRToast);
			return;
		}
		if (type === 'toastHide') {
			opts.callbacks.onDismissToast?.(typeof msg.id === 'string' ? msg.id : undefined);
			return;
		}
		if (type === 'hud') {
			opts.callbacks.onHud(String(msg.title ?? ''));
			return;
		}
		if (type === 'closeMainWindow') {
			opts.callbacks.onCloseMainWindow(Boolean(msg.clearRootSearch));
			return;
		}
		if (type === 'clearSearchBar') {
			opts.callbacks.onClearSearchBar(String(msg.sessionId ?? ''));
			return;
		}
		if (type === 'launchCommand') {
			const rawOpts =
				msg.options && typeof msg.options === 'object'
					? (msg.options as Record<string, unknown>)
					: {};
			const name = String(rawOpts.name ?? '').trim();
			if (!name) return;
			const sourceSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
			const sourceExtName = sourceSessionId ? activeSessions.get(sourceSessionId)?.ext.name : undefined;
			const extensionName =
				typeof rawOpts.extensionName === 'string' && rawOpts.extensionName.trim()
					? rawOpts.extensionName.trim()
					: sourceExtName;
			const launchType =
				rawOpts.type === 'background' ? 'background' : 'userInitiated';
			let args: Record<string, string> | undefined;
			if (rawOpts.arguments && typeof rawOpts.arguments === 'object' && !Array.isArray(rawOpts.arguments)) {
				args = {};
				for (const [k, v] of Object.entries(rawOpts.arguments as Record<string, unknown>)) {
					if (v !== undefined && v !== null) args[k] = String(v);
				}
			}
			const context =
				rawOpts.context && typeof rawOpts.context === 'object' && !Array.isArray(rawOpts.context)
					? (rawOpts.context as Record<string, unknown>)
					: undefined;
			const fallbackText =
				typeof rawOpts.fallbackText === 'string' ? rawOpts.fallbackText : undefined;
			opts.callbacks.onLaunchCommand?.({
				name,
				extensionName,
				type: launchType,
				arguments: args,
				context,
				fallbackText,
				sourceSessionId
			});
			return;
		}
		if (type === 'updateCommandMetadata') {
			const sid = String(msg.sessionId ?? '');
			const rawMeta =
				msg.metadata && typeof msg.metadata === 'object'
					? (msg.metadata as Record<string, unknown>)
					: {};
			const subtitle =
				rawMeta.subtitle === null
					? null
					: typeof rawMeta.subtitle === 'string'
						? rawMeta.subtitle
						: undefined;
			opts.callbacks.onUpdateCommandMetadata?.(sid, { subtitle });
			return;
		}
		if (type === 'clipboard') {
			const op = String(msg.op ?? '');
			const text = String(msg.text ?? '');
			if (op === 'copy' || op === 'paste') {
				clipboard.writeText(text);
			} else if (op === 'clear') {
				const clip = opts.ctx.useOptional<ClipboardContract>('clipboard');
				void clip?.wipe?.();
			}
			return;
		}
		if (type === 'open') {
			const target = String(msg.target ?? '').trim();
			if (target) {
				openUriInAppScope(target);
			}
			return;
		}
		if (type === 'focusWindow') {
			const comp = opts.ctx.useOptional<CompositorContract>('compositor');
			const winId = Number(msg.id);
			if (comp && Number.isFinite(winId)) {
				comp.focusWindow?.(winId);
			}
			return;
		}
		if (type === 'openPreferences') {
			const extId = String(msg.extensionId ?? '');
			const cmdName = typeof msg.commandName === 'string' ? msg.commandName : undefined;
			const ext = extensions.find((e) => e.id === extId);
			if (ext) {
				const cmd = cmdName ? ext.commands.find((c) => c.name === cmdName) : undefined;
				const form = buildPreferencesForm(ext, cmd);
				opts.callbacks.onOpenPreferences(form, `${ext.title} Preferences`, resolveExtIcon(ext));
			}
			return;
		}
		if (type === 'rpc') {
			void handleRpc(
				String(msg.id ?? ''),
				String(msg.method ?? ''),
				(msg.payload as Record<string, unknown>) ?? {}
			);
			return;
		}
		if (type === 'done') {
			const sid = String(msg.sessionId ?? '');
			clearSession(sid);
			if (typeof msg.error === 'string' && msg.error) {
				opts.callbacks.onToast({
					id: `ext-err-${Date.now()}`,
					style: 'failure',
					title: 'Extension Error',
					message: msg.error
				});
			}
		}
	}

	async function pumpStdout(child: ChildProcess) {
		try {
			for await (const rawLine of child.stdoutLines) {
				if (workerChild !== child) break;
				const line = rawLine.trim();
				if (!line) continue;
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					handleWorkerMessage(parsed);
				} catch {
					// ignore non-JSON output
				}
			}
		} catch {
			// ignore stream error
		} finally {
			if (workerChild === child) {
				cleanupWorker();
			}
		}
	}

	function cleanupWorker() {
		if (readyTimer) {
			clearTimeout(readyTimer);
			readyTimer = null;
		}
		const child = workerChild;
		workerChild = null;
		if (child) {
			void child.closeStdin().catch(() => {});
			try {
				child.kill('SIGKILL');
			} catch {
				// ignore
			}
		}
		resolveReady?.(false);
		resolveReady = null;
		readyPromise = null;
		for (const session of activeSessions.values()) {
			if (session.startupTimer) clearTimeout(session.startupTimer);
		}
		activeSessions.clear();
	}

	async function ensureWorker(): Promise<boolean> {
		if (workerChild && readyPromise) return readyPromise;

		const nodeBin = which('node');
		const hostPath = resolveExtensionHostPath();
		if (!nodeBin || !hostPath) {
			opts.callbacks.onToast({
				id: `ext-missing-${Date.now()}`,
				style: 'failure',
				title: 'Extension Host Unavailable',
				message: !nodeBin
					? 'Node.js is required to run Raycast/Vicinae extensions.'
					: 'Could not locate runtime/extension-host.mjs.'
			});
			return false;
		}

		try {
			const child = spawn([nodeBin, hostPath], {
				stdout: 'pipe',
				stderr: 'ignore',
				isolate: 'background'
			});
			workerChild = child;

			readyPromise = new Promise<boolean>((resolve) => {
				resolveReady = resolve;
				readyTimer = setTimeout(() => {
					readyTimer = null;
					if (resolveReady) {
						cleanupWorker();
					}
				}, 4000);
			});

			void pumpStdout(child);
			return readyPromise;
		} catch {
			cleanupWorker();
			return false;
		}
	}

	async function launchExtensionCommand(
		ext: IRExtensionManifest,
		cmd: IRCommandManifest,
		launchOpts?: {
			args?: Record<string, string>;
			fallbackText?: string;
			launchType?: 'userInitiated' | 'background';
			context?: Record<string, unknown>;
		}
	): Promise<{ sessionId: string; mode: IRCommandManifest['mode'] } | null> {
		const dirName = ext.dirPath.split('/').pop() ?? ext.name;
		if (isExtensionDisabled(ext.id) || isExtensionDisabled(dirName)) {
			opts.callbacks.onToast({
				id: `ext-disabled-${Date.now()}`,
				style: 'failure',
				title: `${ext.title} is disabled`,
				message: 'Enable it from Installed Extensions to run its commands.'
			});
			return null;
		}
		const sessionId = `ext-s-${nextSessionSeq++}`;
		const commandFile = `${ext.dirPath}/${cmd.name}.js`;
		const preferences = resolveExtensionPreferences(ext, cmd, vicinaeSettings);
		const payload: Record<string, unknown> = {
			type: 'run',
			sessionId,
			extensionId: ext.id,
			extensionName: ext.name,
			extensionDir: ext.dirPath,
			ownerOrAuthorName: ext.author,
			commandFile,
			commandName: cmd.name,
			mode: cmd.mode,
			preferences,
			arguments: launchOpts?.args ?? {},
			fallbackText: launchOpts?.fallbackText,
			launchType: launchOpts?.launchType,
			launchContext: launchOpts?.context
		};

		while (activeSessions.size >= 12) {
			const oldest = [...activeSessions.entries()].sort(
				(a, b) => a[1].startedAt - b[1].startedAt
			)[0]?.[0];
			if (!oldest) break;
			writeLine({ type: 'stop', sessionId: oldest });
			clearSession(oldest);
		}

		if (usingSupervisedWorker()) {
			ensureWorkerBridgeBindings();
			const session = {
				ext,
				cmd,
				supervised: true,
				startedAt: Date.now(),
				startupTimer: null as ReturnType<typeof setTimeout> | null
			};
			activeSessions.set(sessionId, session);
			armStartupWatchdog(sessionId, session);
			const hostPath = resolveExtensionHostPath() ?? undefined;
			let timer: ReturnType<typeof setTimeout> | null = null;
			let ok: boolean;
			try {
				const workerCall = opts.ctx.worker!.call<boolean>('launcher', 'extLaunch', {
					hostPath,
					payload
				});
				const timeout = new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), 5000);
				});
				ok = Boolean(await Promise.race([workerCall, timeout]));
				if (!ok) {
					workerCall.catch(() => {});
				}
			} catch {
				ok = false;
			} finally {
				if (timer) clearTimeout(timer);
			}
			if (ok) {
				return { sessionId, mode: cmd.mode };
			}
			clearSession(sessionId);
		}

		const ok = await ensureWorker();
		if (!ok) return null;

		const session = {
			ext,
			cmd,
			supervised: false,
			startedAt: Date.now(),
			startupTimer: null as ReturnType<typeof setTimeout> | null
		};
		activeSessions.set(sessionId, session);
		armStartupWatchdog(sessionId, session);
		writeLine(payload, true);

		return { sessionId, mode: cmd.mode };
	}

	function findCommandByKey(
		key: string
	): { ext: IRExtensionManifest; cmd: IRCommandManifest } | null {
		const norm = key.trim();
		for (const ext of extensions) {
			const dirName = ext.dirPath.split('/').pop() ?? ext.name;
			if (isExtensionDisabled(ext.id) || isExtensionDisabled(dirName)) continue;
			for (const cmd of ext.commands) {
				const keys = getExtensionCommandKeys(ext, cmd);
				if (keys.includes(norm)) return { ext, cmd };
			}
		}
		return null;
	}

	const provider: SearchProvider = {
		id: 'extensions',
		name: 'Extensions',
		categories: ['extension', 'action'],
		priority: 85,
		search(text: string): SearchResult[] {
			const q = text.trim();
			const favorites = new Set(vicinaeSettings.favorites ?? []);
			const out: SearchResult[] = [];

			for (const ext of extensions) {
				for (const cmd of ext.commands) {
					if (cmd.mode === 'menu-bar') continue;
					if (!isExtensionEntrypointEnabled(ext, cmd, vicinaeSettings)) continue;

					const cmdKeys = getExtensionCommandKeys(ext, cmd);
					const isFav = cmdKeys.some((k) => favorites.has(k));

					const hay = [
						cmd.title,
						ext.title,
						cmd.subtitle ?? '',
						cmd.description ?? '',
						...(cmd.keywords ?? []),
						...(ext.keywords ?? [])
					]
						.filter(Boolean)
						.join(' ');

					let score: number;
					if (!q) {
						score = isFav ? 920 : 420;
					} else {
						const titleScore = opts.scoreText(q, cmd.title);
						const extScore = opts.scoreText(q, `${ext.title} ${cmd.title}`);
						const hayScore = Math.round(opts.scoreText(q, hay) * 0.78);
						score = Math.max(titleScore, extScore, hayScore);
						if (score <= 0) continue;
						if (isFav) score += 45;
					}

					const icon = resolveExtIcon(ext, cmd);
					const badge = ext.source === 'raycast' ? 'Raycast' : 'Extension';

					out.push({
						id: `ext:${ext.id}:${cmd.name}`,
						provider: 'extensions',
						title: cmd.title,
						subtitle: cmd.subtitle || ext.title,
						icon,
						irIcon: icon,
						score,
						category: 'extension',
						accessories: [
							...(isFav ? [{ icon: 'Star', tooltip: 'Favorite' }] : []),
							{ tag: badge }
						],
						arguments: cmd.arguments,
						actionPanel: {
							title: cmd.title,
							items: [
								{
									kind: 'action',
									id: `run-${ext.id}-${cmd.name}`,
									title: cmd.mode === 'no-view' ? 'Run Command' : 'Open Command',
									icon: 'Play',
									onAction: () => {
										void launchExtensionCommand(ext, cmd);
									}
								},
								{
									kind: 'action',
									id: `prefs-${ext.id}-${cmd.name}`,
									title: 'Configure Extension Preferences',
									icon: 'Gear',
									onAction: () => {
										const form = buildPreferencesForm(ext, cmd);
										opts.callbacks.onOpenPreferences(
											form,
											`${ext.title} Preferences`,
											resolveExtIcon(ext)
										);
									}
								}
							]
						},
						async activate(args) {
							await launchExtensionCommand(ext, cmd, { args });
						}
					});
				}
			}

			return out;
		}
	};

	return {
		provider,
		get extensions() {
			return extensions;
		},
		refresh: () => refreshRuntime(false),
		launchExtensionCommand,
		sendEvent(sessionId: string, handlerId: string, args: unknown[] = []) {
			writeLine({ type: 'event', sessionId, handlerId, args });
		},
		popSession(sessionId: string) {
			writeLine({ type: 'pop', sessionId });
		},
		stopSession(sessionId: string) {
			writeLine({ type: 'stop', sessionId });
			clearSession(sessionId);
		},
		openPreferencesView(extId: string, cmdName?: string): IRFormView | null {
			const ext = extensions.find((e) => e.id === extId);
			if (!ext) return null;
			const cmd = cmdName ? ext.commands.find((c) => c.name === cmdName) : undefined;
			return buildPreferencesForm(ext, cmd);
		},
		findCommandByKey,
		resolveIcon: resolveExtIcon,
		async restartHost(): Promise<boolean> {
			for (const [sid] of activeSessions) {
				clearSession(sid);
			}
			if (usingSupervisedWorker()) {
				try {
					return Boolean(await opts.ctx.worker!.call<boolean>('launcher', 'extRestart'));
				} catch {
					return false;
				}
			}
			if (workerChild) {
				writeLine({ type: 'shutdown' }, true);
				cleanupWorker();
			}
			return true;
		},
		async getHostLogs(): Promise<string[]> {
			if (usingSupervisedWorker()) {
				try {
					const logs = await opts.ctx.worker!.call<string[]>('launcher', 'extGetLogs');
					return Array.isArray(logs) ? logs.map(String) : [];
				} catch {
					return [];
				}
			}
			return [];
		},
		stop() {
			if (refreshDebounce) {
				clearTimeout(refreshDebounce);
				refreshDebounce = null;
			}
			for (const sid of [...activeSessions.keys()]) clearSession(sid);
			for (const unsub of extensionWatchers.values()) {
				try {
					unsub();
				} catch {
					// ignore cleanup errors
				}
			}
			extensionWatchers.clear();
			if (usingSupervisedWorker()) {
				void opts.ctx.worker!.call('launcher', 'extStopAll').catch(() => {});
			}
			if (workerChild) {
				writeLine({ type: 'shutdown' }, true);
				cleanupWorker();
			}
			unsubWorkerEvents?.();
			unsubWorkerEvents = null;
			unsubWorkerRpc?.();
			unsubWorkerRpc = null;
			workerSubscribed = false;
			activeSessions.clear();
		}
	};
}

export { saveShellPreferenceOverrides };
