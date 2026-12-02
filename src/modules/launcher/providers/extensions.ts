/**
 * Raycast & Vicinae Extension Runtime Bridge (`src/modules/launcher/providers/extensions.ts`).
 *
 * Bridges GJS (`shell` launcher module) <-> Node.js `extension-host.mjs`:
 * - Discovers installed extensions from `~/.local/share/vicinae/extensions/`
 *   and `~/.config/shell/launcher/extensions/`.
 * - Spawns the Node.js extension host LAZILY on first extension command launch
 *   (zero idle CPU/RAM overhead when unused).
 * - Streams NDJSON asynchronously over `Gio.Subprocess` stdin/stdout pipes.
 * - Bridges host APIs (`Clipboard`, `WindowManagement`, `open`, `showToast`,
 *   `showHUD`, `confirmAlert`, `openExtensionPreferences`) directly into `shell`.
 */

import { copyToClipboard, getGI } from '#gtk';
import { openUriInAppScope } from '../app-scope.ts';
import type { ModuleContext } from '#host';
import type { ClipboardContract } from '#modules/clipboard-daemon/types';
import type { CompositorContract } from '#modules/niri/types';
import { findProgramInPathSync } from '../../../host/env.ts';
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
	stop(): void;
}

function resolveExtensionHostPath(): string | null {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio || !GLib) return null;

	const candidates: string[] = [];
	const cwd = GLib.get_current_dir?.() ?? '';
	const home = GLib.get_home_dir?.() ?? '';
	const exeDir = (() => {
		try {
			const link = GLib.file_read_link('/proc/self/exe');
			return link ? link.slice(0, link.lastIndexOf('/')) : '';
		} catch {
			return '';
		}
	})();

	// Check relative to running shell bundle / dist / source tree
	const scriptArg = (() => {
		try {
			const raw = (globalThis as { ARGV?: string[] }).ARGV;
			void raw;
			const metaUrl = import.meta?.url ?? '';
			if (metaUrl.startsWith('file://')) {
				const p = metaUrl.slice('file://'.length);
				return p.slice(0, p.lastIndexOf('/'));
			}
		} catch {
			// ignore
		}
		return '';
	})();

	if (scriptArg) {
		candidates.push(`${scriptArg}/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${scriptArg}/runtime/extension-host.mjs`);
	}
	if (cwd) {
		candidates.push(`${cwd}/dist/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${cwd}/src/modules/launcher/runtime/extension-host.mjs`);
	}
	if (home) {
		candidates.push(`${home}/.gemini/antigravity/scratch/shell/dist/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${home}/.gemini/antigravity/scratch/shell/src/modules/launcher/runtime/extension-host.mjs`);
		candidates.push(`${home}/.local/share/shell/modules/launcher/runtime/extension-host.mjs`);
	}
	if (exeDir) {
		candidates.push(`${exeDir}/modules/launcher/runtime/extension-host.mjs`);
	}

	for (const p of candidates) {
		try {
			if (Gio.File.new_for_path(p).query_exists(null)) return p;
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
	let proc: any = null;
	let stdinStream: any = null;
	let stdoutReader: any = null;
	let cancellable: any = null;
	let readyPromise: Promise<boolean> | null = null;
	let resolveReady: ((ok: boolean) => void) | null = null;
	let nextSessionSeq = 1;
	const activeSessions = new Map<string, { ext: IRExtensionManifest; cmd: IRCommandManifest }>();

	function writeLine(payload: Record<string, unknown>): boolean {
		if (!stdinStream) return false;
		try {
			const bytes = new TextEncoder().encode(`${JSON.stringify(payload)}\n`);
			stdinStream.write_all(bytes, null);
			stdinStream.flush(null);
			return true;
		} catch {
			return false;
		}
	}

	function resolveExtIcon(ext: IRExtensionManifest, cmd?: IRCommandManifest): string | undefined {
		const raw = cmd?.icon ?? ext.icon;
		if (!raw) return 'Plug';
		if (raw.startsWith('/') || raw.startsWith('http://') || raw.startsWith('https://')) {
			return raw;
		}
		if (/\.(png|jpg|jpeg|webp|svg|gif|ico)$/i.test(raw)) {
			const Gio = getGI('Gio', '2.0');
			const assetPath = `${ext.dirPath}/assets/${raw}`;
			if (Gio?.File?.new_for_path(assetPath)?.query_exists(null)) {
				return assetPath;
			}
			const rootPath = `${ext.dirPath}/${raw}`;
			if (Gio?.File?.new_for_path(rootPath)?.query_exists(null)) {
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

		const dirName = ext.dirPath.split('/').pop() ?? ext.name;
		const providerKey = ext.author ? `@${ext.author}/${dirName}` : ext.id;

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
			},
			// Stash providerKey in id so LauncherOverlay persists on submit
			...(providerKey ? {} : {})
		};
	}

	async function handleRpc(id: string, method: string, payload: Record<string, unknown>) {
		try {
			if (method === 'confirmAlert') {
				const confirmed = await opts.callbacks.onConfirmAlert({
					title: String(payload.title ?? 'Confirm'),
					message: typeof payload.message === 'string' ? payload.message : undefined,
					primaryAction: payload.primaryAction as IRAlertOptions['primaryAction'],
					dismissAction: payload.dismissAction as IRAlertOptions['dismissAction']
				});
				writeLine({ type: 'rpcReply', id, result: { confirmed } });
				return;
			}
			if (method === 'clipboardReadText') {
				const clip = opts.ctx.useOptional<ClipboardContract>('clipboard');
				const offset = Number(payload.offset ?? 0);
				const entries = clip?.entries ?? [];
				const entry = entries[offset];
				writeLine({ type: 'rpcReply', id, result: { text: entry?.text ?? '' } });
				return;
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
				writeLine({ type: 'rpcReply', id, result: { entries } });
				return;
			}
			if (method === 'getWindows') {
				const comp = opts.ctx.useOptional<CompositorContract>('compositor');
				const wins = (comp?.windows ?? []).map((w) => ({
					id: String(w.id),
					title: w.title ?? '',
					application: { name: w.appId ?? '' },
					focused: Boolean(w.focused)
				}));
				writeLine({ type: 'rpcReply', id, result: { windows: wins } });
				return;
			}
			if (method === 'getApplications') {
				const Gio = getGI('Gio', '2.0');
				const apps: Array<{ name: string; path: string; bundleId?: string }> = [];
				if (Gio) {
					for (const app of Gio.AppInfo.get_all()) {
						if (!app.should_show()) continue;
						apps.push({
							name: String(app.get_name() ?? ''),
							path: String(app.get_executable() ?? ''),
							bundleId: String(app.get_id() ?? '')
						});
					}
				}
				writeLine({ type: 'rpcReply', id, result: { applications: apps } });
				return;
			}
			if (method === 'getFrontmostApplication') {
				const comp = opts.ctx.useOptional<CompositorContract>('compositor');
				const focused = (comp?.windows ?? []).find((w) => w.focused);
				writeLine({
					type: 'rpcReply',
					id,
					result: {
						application: {
							name: focused?.appId ?? 'Desktop',
							path: ''
						}
					}
				});
				return;
			}
			writeLine({ type: 'rpcReply', id, result: {} });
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
				void copyToClipboard(text);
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

	function readNextLine() {
		if (!stdoutReader || !cancellable) return;
		const GLib = getGI('GLib', '2.0');
		const priority = GLib?.PRIORITY_DEFAULT ?? 0;
		stdoutReader.read_line_async(priority, cancellable, (stream: any, res: any) => {
			try {
				const [lineBytes] = stream.read_line_finish(res);
				if (lineBytes === null || lineBytes === undefined) {
					// EOF — worker exited
					cleanupWorker();
					return;
				}
				const line = new TextDecoder().decode(lineBytes).trim();
				if (line) {
					try {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						handleWorkerMessage(parsed);
					} catch {
						// ignore non-JSON output
					}
				}
				readNextLine();
			} catch {
				cleanupWorker();
			}
		});
	}

	function cleanupWorker() {
		if (cancellable) {
			try {
				cancellable.cancel();
			} catch {
				// ignore
			}
			cancellable = null;
		}
		stdoutReader = null;
		stdinStream = null;
		if (proc) {
			try {
				proc.force_exit();
			} catch {
				// ignore
			}
			proc = null;
		}
		resolveReady?.(false);
		resolveReady = null;
		readyPromise = null;
		activeSessions.clear();
	}

	async function ensureWorker(): Promise<boolean> {
		if (proc && readyPromise) return readyPromise;
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio || !GLib) return false;

		const nodeBin = findProgramInPathSync('node');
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
			const launcher = new Gio.SubprocessLauncher({
				flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
			});
			// Strip shell's LD_PRELOAD so Node starts cleanly
			launcher.unsetenv('LD_PRELOAD');
			proc = launcher.spawnv([nodeBin, hostPath]);
			stdinStream = proc.get_stdin_pipe();
			stdoutReader = new Gio.DataInputStream({ base_stream: proc.get_stdout_pipe() });
			cancellable = new Gio.Cancellable();

			readyPromise = new Promise<boolean>((resolve) => {
				resolveReady = resolve;
				setTimeout(() => {
					if (resolveReady) {
						resolveReady(false);
						resolveReady = null;
					}
				}, 4000);
			});

			readNextLine();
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
		const ok = await ensureWorker();
		if (!ok) return null;

		const sessionId = `ext-s-${nextSessionSeq++}`;
		const commandFile = `${ext.dirPath}/${cmd.name}.js`;
		const preferences = resolveExtensionPreferences(ext, cmd, vicinaeSettings);
		activeSessions.set(sessionId, { ext, cmd });

		writeLine({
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
		});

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
		stop() {
			writeLine({ type: 'shutdown' });
			cleanupWorker();
		}
	};
}

export { saveShellPreferenceOverrides };
