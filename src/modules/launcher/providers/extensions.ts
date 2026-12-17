/**
 * Raycast & Vicinae Extension Runtime Bridge (`src/modules/launcher/providers/extensions.ts`).
 *
 * Bridges GJS (`shell` launcher module) <-> Node.js `extension-host.mjs`:
 * - Discovers installed extensions from `~/.local/share/vicinae/extensions/`
 *   and `~/.config/shell/launcher/extensions/`.
 * - Spawns the Node.js extension host LAZILY on first extension command launch
 *   (zero idle CPU/RAM overhead when unused).
 * - Streams NDJSON asynchronously over `#sys/process` `spawn()` stdin/stdout pipes.
 * - Bridges host APIs (`Clipboard`, `WindowManagement`, `open`, `showToast`,
 *   `showHUD`, `confirmAlert`, `openExtensionPreferences`) directly into `shell`.
 */

import { apps, clipboard, env, paths } from '#sys/desktop';
import { existsSync } from '#sys/fs';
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
	isExtensionEntrypointEnabled,
	loadVicinaeSettings,
	resolveExtensionPreferences,
	saveShellPreferenceOverrides,
	type VicinaeSettings
} from '../vicinae-compat.ts';

export interface ExtensionHostCallbacks {
	onRender(sessionId: string, view: IRViewNode, depth: number, assetDir?: string): void;
	onPop(sessionId: string): void;
	onPopToRoot(): void;
	onToast(toast: IRToast): void;
	onDismissToast?(id?: string): void;
	onHud(title: string): void;
	onCloseMainWindow(): void;
	onOpenPreferences(view: IRFormView, title: string, icon?: string): void;
	onConfirmAlert(opts: IRAlertOptions): Promise<boolean>;
	onClearSearchBar(sessionId: string): void;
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
		}
	): Promise<{ sessionId: string; mode: IRCommandManifest['mode'] } | null>;
	sendEvent(sessionId: string, handlerId: string, args?: unknown[]): void;
	popSession(sessionId: string): void;
	stopSession(sessionId: string): void;
	openPreferencesView(extId: string, cmdName?: string): IRFormView | null;
	findCommandByKey(key: string): { ext: IRExtensionManifest; cmd: IRCommandManifest } | null;
	resolveIcon?: (ext: IRExtensionManifest, cmd?: IRCommandManifest) => string | undefined;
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
	const activeSessions = new Map<string, { ext: IRExtensionManifest; cmd: IRCommandManifest }>();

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

	function writeLine(payload: Record<string, unknown>): boolean {
		if (usingSupervisedWorker()) {
			void opts.ctx.worker!.call('launcher', 'extSend', payload).catch(() => {});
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

			return {
				kind,
				id: d.name,
				title: d.title ?? d.name,
				label: d.label ?? d.description,
				placeholder: d.placeholder,
				info: d.description,
				value: current[d.name] ?? d.default,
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
				application: { name: w.appId ?? '' },
				focused: Boolean(w.focused)
			}));
			return { windows: wins };
		}
		if (method === 'getApplications') {
			const appEntries = apps.list().map((app) => ({
				name: app.name,
				path: app.executable,
				bundleId: app.id
			}));
			return { applications: appEntries };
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
		if (type === 'ready') {
			if (readyTimer) {
				clearTimeout(readyTimer);
				readyTimer = null;
			}
			resolveReady?.(true);
			resolveReady = null;
			return;
		}
		if (type === 'render') {
			const sid = String(msg.sessionId ?? '');
			const view = msg.view as IRViewNode | undefined;
			const depth = Number(msg.depth ?? 1);
			const meta = activeSessions.get(sid);
			const assetDir = meta ? `${meta.ext.dirPath}/assets` : undefined;
			if (sid && view) opts.callbacks.onRender(sid, view, depth, assetDir);
			return;
		}
		if (type === 'pop') {
			opts.callbacks.onPop(String(msg.sessionId ?? ''));
			return;
		}
		if (type === 'popToRoot') {
			opts.callbacks.onPopToRoot();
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
			opts.callbacks.onCloseMainWindow();
			return;
		}
		if (type === 'clearSearchBar') {
			opts.callbacks.onClearSearchBar(String(msg.sessionId ?? ''));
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
			activeSessions.delete(sid);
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
		launchOpts?: { args?: Record<string, string>; fallbackText?: string }
	): Promise<{ sessionId: string; mode: IRCommandManifest['mode'] } | null> {
		const sessionId = `ext-s-${nextSessionSeq++}`;
		const commandFile = `${ext.dirPath}/${cmd.name}.js`;
		const preferences = resolveExtensionPreferences(ext, cmd, vicinaeSettings);
		const payload: Record<string, unknown> = {
			type: 'run',
			sessionId,
			extensionId: ext.id,
			extensionName: ext.name,
			extensionDir: ext.dirPath,
			commandFile,
			commandName: cmd.name,
			mode: cmd.mode,
			preferences,
			arguments: launchOpts?.args ?? {},
			fallbackText: launchOpts?.fallbackText
		};

		if (usingSupervisedWorker()) {
			ensureWorkerBridgeBindings();
			activeSessions.set(sessionId, { ext, cmd });
			const hostPath = resolveExtensionHostPath() ?? undefined;
			const ok = await opts.ctx.worker!
				.call<boolean>('launcher', 'extLaunch', { hostPath, payload })
				.catch(() => false);
			if (!ok) {
				activeSessions.delete(sessionId);
				return null;
			}
			return { sessionId, mode: cmd.mode };
		}

		const ok = await ensureWorker();
		if (!ok) return null;

		activeSessions.set(sessionId, { ext, cmd });
		writeLine(payload);

		return { sessionId, mode: cmd.mode };
	}

	function findCommandByKey(
		key: string
	): { ext: IRExtensionManifest; cmd: IRCommandManifest } | null {
		const norm = key.trim();
		for (const ext of extensions) {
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
		refresh() {
			extensions = discoverInstalledExtensions();
			vicinaeSettings = loadVicinaeSettings();
		},
		launchExtensionCommand,
		sendEvent(sessionId: string, handlerId: string, args: unknown[] = []) {
			writeLine({ type: 'event', sessionId, handlerId, args });
		},
		popSession(sessionId: string) {
			writeLine({ type: 'pop', sessionId });
		},
		stopSession(sessionId: string) {
			activeSessions.delete(sessionId);
			writeLine({ type: 'stop', sessionId });
		},
		openPreferencesView(extId: string, cmdName?: string): IRFormView | null {
			const ext = extensions.find((e) => e.id === extId);
			if (!ext) return null;
			const cmd = cmdName ? ext.commands.find((c) => c.name === cmdName) : undefined;
			return buildPreferencesForm(ext, cmd);
		},
		findCommandByKey,
		resolveIcon: resolveExtIcon,
		stop() {
			if (usingSupervisedWorker()) {
				void opts.ctx.worker!.call('launcher', 'extStopAll').catch(() => {});
			} else {
				writeLine({ type: 'shutdown' });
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
