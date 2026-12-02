/**
 * Generic Layer-1 Host Runtime Booter (`src/host/boot.ts`).
 *
 * Architectural guarantees:
 * - ZERO module names, ZERO provider names, ZERO eager feature imports.
 * - Registers GI namespaces, sanitizes `LD_PRELOAD` and temp `FONTCONFIG_FILE`.
 * - Installs the single shared runtime bridge (`globalThis.__SHELL_RUNTIME__`) typed against
 *   `ShellRuntimeBridgeSpecifier` so user modules & providers can never drift from esbuild.
 * - Parses `config.kdl` + generic CLI flags (`--check`, `--only`, `--without`, `--mode`, `--config`,
 *   `--profile`, `--auto-quit`) and optionally merges caller-supplied `defaultPresetKdl` when
 *   the user config declared zero modules.
 * - Starts hardened Unix socket IPC (`0600` + `SO_PEERCRED`), `HostThemeManager`, `HostHooksRunner`,
 *   config directory hot-reload watcher, systemd `sd_notify` (`READY=1` + `WATCHDOG=1`),
 *   and mounts `HostApp.svelte`.
 */

import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GioUnix from 'gi://GioUnix?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Graphene from 'gi://Graphene?version=1.0';
import Gtk4LayerShell from 'gi://Gtk4LayerShell?version=1.0';
import Gtk4SessionLock from 'gi://Gtk4SessionLock?version=1.0';
import Soup from 'gi://Soup?version=3.0';

import { registerGINamespace } from '../gtk/runtime/gi.ts';
import { runApp } from '../gtk/app.ts';
import { sanitizePreloadEnv } from '../gtk/layer-shell/index.ts';
import { createIpcServer, defaultRuntimeSocketPath, type IpcServer } from '../gtk/ipc/index.ts';
import { SignalScope } from '../gtk/runtime/signal-scope.ts';
import { writeJsonAtomicAsync } from '../gtk/storage/index.ts';
import {
	applyA11yGlobally,
	applyPersistedA11yOnStartup,
	getA11yStore,
	setA11yBaseFontSize
} from '../ui/lib/a11y-state.ts';
import { evictThumbnailCache } from '../ui/lib/thumbnail-cache.ts';
import { createDefaultThemeSyncTargets } from '../ui/lib/theme-sync-targets.ts';
import * as HostModule from './index.ts';

import tokensCss from '../styles/tokens.css';
import primitivesCss from '../styles/primitives.css';
import a11yCss from '../styles/a11y.css';

import HostApp from '../HostApp.svelte';

const {
	ShellHost,
	ModuleLoader,
	HostThemeManager,
	HostHooksRunner,
	applyCliOverrides,
	formatCheckerReport,
	getDefaultHostConfigPath,
	installRuntimeBridge,
	loadHostConfig,
	parseCliArgs,
	parseHostConfig,
	runHostChecker
} = HostModule;

let runtimeBridgePromise: Promise<void> | null = null;

/**
 * Lazily populates `globalThis.__SHELL_RUNTIME__` ONLY when an external (`from=` or user)
 * module is about to be imported. Built-in modules are bundled and never pay the parse cost
 * of `#gtk/*` / `#ui` barrels at startup.
 */
function ensureRuntimeBridge(): Promise<void> {
	if (runtimeBridgePromise) return runtimeBridgePromise;
	runtimeBridgePromise = (async () => {
		const [
			SvelteRuntime,
			SvelteInternalClient,
			SvelteReactivity,
			SvelteStore,
			GtkRuntime,
			GtkRenderer,
			GtkCss,
			GtkMotion,
			GtkDnd,
			GtkDbus,
			GtkStorage,
			GtkTheme,
			GtkGestures,
			GtkAttachments,
			GtkLayerShell,
			GtkSessionLock,
			GtkIpc,
			GtkDialogs,
			GtkVirtualList,
			HostStateStore,
			HostBinaries,
			HostNative,
			UiRuntime
		] = await Promise.all([
			import('svelte'),
			// eslint-disable-next-line svelte/no-svelte-internal -- host runtime bridge exposes Svelte 5 internal client to user modules
			import('svelte/internal/client'),
			import('svelte/reactivity'),
			import('svelte/store'),
			import('../gtk/index.ts'),
			import('../gtk/renderer/index.ts'),
			import('../gtk/css/index.ts'),
			import('../gtk/motion/index.ts'),
			import('../gtk/dnd/index.ts'),
			import('../gtk/dbus/index.ts'),
			import('../gtk/storage/index.ts'),
			import('../gtk/theme/index.ts'),
			import('../gtk/gestures/index.ts'),
			import('../gtk/attachments/index.ts'),
			import('../gtk/layer-shell/index.ts'),
			import('../gtk/session-lock/index.ts'),
			import('../gtk/ipc/index.ts'),
			import('../gtk/dialogs/index.ts'),
			import('../gtk/virtual-list/index.ts'),
			import('./state-store.ts'),
			import('./binaries.ts'),
			import('./native.ts'),
			import('../ui/index.ts')
		]);

		const canonicalBridge: Record<HostModule.ShellRuntimeBridgeSpecifier, unknown> = {
			svelte: SvelteRuntime,
			'svelte/internal/client': SvelteInternalClient,
			'svelte/reactivity': SvelteReactivity,
			'svelte/store': SvelteStore,
			'#gtk': GtkRuntime,
			'#gtk/renderer': GtkRenderer,
			'#gtk/css': GtkCss,
			'#gtk/motion': GtkMotion,
			'#gtk/dnd': GtkDnd,
			'#gtk/dbus': GtkDbus,
			'#gtk/storage': GtkStorage,
			'#gtk/theme': GtkTheme,
			'#gtk/gestures': GtkGestures,
			'#gtk/attachments': GtkAttachments,
			'#gtk/layer-shell': GtkLayerShell,
			'#gtk/session-lock': GtkSessionLock,
			'#gtk/ipc': GtkIpc,
			'#gtk/dialogs': GtkDialogs,
			'#gtk/virtual-list': GtkVirtualList,
			'#host': HostModule,
			'#host/state-store': HostStateStore,
			'#host/binaries': HostBinaries,
			'#host/native': HostNative,
			'#ui': UiRuntime
		};
		installRuntimeBridge({
			...canonicalBridge,
			bridgeVersion: HostModule.SHELL_RUNTIME_BRIDGE_VERSION,
			svelteAbi: HostModule.SHELL_RUNTIME_SVELTE_ABI,
			abiStamp: HostModule.SHELL_RUNTIME_ABI_STAMP,
			gtk: GtkRuntime,
			host: HostModule,
			ui: UiRuntime,
			'svelte-gjs': GtkRuntime,
			'svelte-gjs/renderer': GtkRenderer,
			'svelte-gjs/css': GtkCss,
			'svelte-gjs/motion': GtkMotion,
			'svelte-gjs/dnd': GtkDnd,
			'svelte-gjs/dbus': GtkDbus,
			'svelte-gjs/storage': GtkStorage,
			'svelte-gjs/theme': GtkTheme,
			'svelte-gjs/gestures': GtkGestures,
			'svelte-gjs/attachments': GtkAttachments,
			'svelte-gjs/layer-shell': GtkLayerShell,
			'svelte-gjs/session-lock': GtkSessionLock,
			'svelte-gjs/ipc': GtkIpc,
			'svelte-gjs/dialogs': GtkDialogs,
			'svelte-gjs/virtual-list': GtkVirtualList
		});
	})();
	return runtimeBridgePromise;
}

export interface BootShellOptions {
	applicationId: string;
	argv?: readonly string[];
	socketName?: string;
	enableIpc?: boolean;
	/** Optional strict `{ [target]: methods[] }` allowlist for hardened sockets. */
	allowedIpcEndpoints?: Record<string, readonly string[]>;
	forceCliArgs?: readonly string[];
	/** Optional fallback JSON preset merged when `mode === 'desktop'` and user settings declare no modules. */
	defaultPresetConfig?: Record<string, unknown> | string;
	/** Optional initial blur radius override (defaults to `13`). */
	blurRadius?: number;
	registerLoaders: (loader: HostModule.ModuleLoader) => void;
}

function registerCoreGINamespaces(): void {
	registerGINamespace('Gtk', Gtk);
	registerGINamespace('Gdk', Gdk);
	registerGINamespace('Gsk', Gsk);
	registerGINamespace('GObject', GObject);
	registerGINamespace('GLib', GLib);
	registerGINamespace('Gio', Gio);
	registerGINamespace('GioUnix', GioUnix);
	registerGINamespace('Pango', Pango);
	registerGINamespace('PangoCairo', PangoCairo);
	registerGINamespace('GdkPixbuf', GdkPixbuf);
	registerGINamespace('Graphene', Graphene);
	registerGINamespace('Gtk4LayerShell', Gtk4LayerShell);
	registerGINamespace('Gtk4SessionLock', Gtk4SessionLock);
	registerGINamespace('Soup', Soup);
}

/** Lazy built-in theme loader — unified Glass stylesheet (dark, light, and high-contrast). */
export function createBuiltinThemeLoaders(): Record<string, () => Promise<string>> {
	return {
		glass: () => import('../styles/themes/glass.css').then((m) => m.default)
	};
}

function sendSdNotify(state: string): boolean {
	const notifySocket = GLib.getenv('NOTIFY_SOCKET');
	if (!notifySocket) return false;
	try {
		const socket = Gio.Socket.new(
			Gio.SocketFamily.UNIX,
			Gio.SocketType.DATAGRAM,
			Gio.SocketProtocol.DEFAULT
		);
		socket.set_blocking(false);
		const addr = notifySocket.startsWith('@')
			? Gio.UnixSocketAddress.new_with_type(
					notifySocket.slice(1),
					Gio.UnixSocketAddressType.ABSTRACT
				)
			: Gio.UnixSocketAddress.new(notifySocket);
		const payload = new TextEncoder().encode(state);
		socket.send_to(addr, payload, null);
		socket.close();
		return true;
	} catch {
		return false;
	}
}

function startSystemdWatchdog(scope: SignalScope): void {
	const usecRaw = GLib.getenv('WATCHDOG_USEC');
	const usec = usecRaw ? Number(usecRaw) : 0;
	if (!Number.isFinite(usec) || usec <= 0) return;
	// Ping at 1/3 WatchdogSec (~10s for 30s limit) at high priority so frame bursts never starve heartbeats
	const intervalSec = Math.max(1, Math.floor(usec / 3_000_000));
	sendSdNotify('WATCHDOG=1');
	scope.timeoutSeconds(
		intervalSec,
		() => {
			sendSdNotify('WATCHDOG=1');
			return true;
		},
		GLib.PRIORITY_HIGH
	);
}

function getBundledFontsDir(): string {
	try {
		const prog = (globalThis as any).imports?.system?.programPath;
		if (!prog) return '';
		const dir = GLib.path_get_dirname(prog);
		return `${GLib.path_get_dirname(dir)}/assets/fonts`;
	} catch {
		return '';
	}
}

function mergeDefaultPresetIfNeeded(
	loadedConfig: HostModule.HostConfig,
	cli: HostModule.HostCliOptions,
	defaultPresetConfig?: Record<string, unknown> | string
): HostModule.HostConfig {
	if (!defaultPresetConfig || loadedConfig.mode !== 'desktop' || cli.only) {
		return loadedConfig;
	}
	// Pure generic rule: only apply default preset when the user config declared zero modules
	if (Object.keys(loadedConfig.modules).length > 0) {
		return loadedConfig;
	}

	const preset = parseHostConfig(defaultPresetConfig, {
		filePath: 'preset.json',
		readFile: () => null
	}).config;

	const mergedModules: HostModule.HostConfig['modules'] = { ...preset.modules };
	for (const [id, userMod] of Object.entries(loadedConfig.modules)) {
		const baseMod = preset.modules[id];
		mergedModules[id] = baseMod
			? {
					...baseMod,
					...userMod,
					options: { ...(baseMod.options ?? {}), ...(userMod.options ?? {}) }
				}
			: userMod;
	}
	const mergedDisabledCaps = [
		...new Set([
			...(preset.disabledCapabilities ?? []),
			...(loadedConfig.disabledCapabilities ?? [])
		])
	];
	return {
		...preset,
		...loadedConfig,
		theme: { ...preset.theme, ...loadedConfig.theme },
		modules: mergedModules,
		disabledCapabilities: mergedDisabledCaps,
		focusModes: { ...preset.focusModes, ...loadedConfig.focusModes },
		profiles: { ...preset.profiles, ...loadedConfig.profiles },
		hooks: { ...preset.hooks, ...loadedConfig.hooks }
	};
}

/**
 * Pure generic IPC dispatcher: forwards `shell` -> `host` (`ping` -> `'pong'`) and
 * dispatches every other target directly through `host.ipc`. Zero hardcoded module aliases.
 */
async function dispatchHostIpc(
	host: HostModule.ShellHost,
	raw: HostModule.HostIpcRequest | string
): Promise<HostModule.HostIpcResponse> {
	let req: HostModule.HostIpcRequest;
	if (typeof raw === 'string') {
		try {
			req = JSON.parse(raw) as HostModule.HostIpcRequest;
		} catch {
			return host.ipc.dispatch(raw);
		}
	} else {
		req = raw;
	}

	if (!req || typeof req !== 'object') {
		return host.ipc.dispatch(req);
	}

	const id = req.id;
	let target = typeof req.target === 'string' ? req.target.trim() : '';
	let fn =
		typeof req.fn === 'string'
			? req.fn.trim()
			: typeof req.method === 'string'
				? req.method.trim()
				: '';

	if (!target && fn.includes('.')) {
		const dot = fn.indexOf('.');
		target = fn.slice(0, dot).trim();
		fn = fn.slice(dot + 1).trim();
	}

	if (target === 'shell' && !host.ipc.hasTarget('shell')) {
		if (fn === 'ping') {
			return id === undefined ? { ok: true, result: 'pong' } : { id, ok: true, result: 'pong' };
		}
		const args = Array.isArray(req.args)
			? req.args
			: Array.isArray(req.params)
				? req.params
				: [];
		return host.ipc.dispatch({
			...(id !== undefined ? { id } : {}),
			target: 'host',
			fn,
			args
		});
	}

	return host.ipc.dispatch(req);
}

function canonicalizeConfigPath(filePath: string): string {
	if (!filePath) return '';
	try {
		if (typeof GLib.canonicalize_filename === 'function') {
			return GLib.canonicalize_filename(filePath, null);
		}
	} catch {
		// fall back to simple normalization
	}
	return filePath.replace(/\/+$/, '');
}

function watchHostConfigDir(
	configPath: string,
	initialIncludedFiles: readonly string[],
	cliOpts: HostModule.HostCliOptions,
	defaultPresetConfig: Record<string, unknown> | string | undefined,
	host: HostModule.ShellHost,
	scope: SignalScope,
	shouldIgnore?: () => boolean
): (includedFiles: readonly string[]) => void {
	const rootCanonical = canonicalizeConfigPath(configPath);
	if (!rootCanonical) return () => {};

	let debounceId = 0;
	let watchedPaths = new Set<string>([
		rootCanonical,
		...initialIncludedFiles.map(canonicalizeConfigPath).filter(Boolean)
	]);
	const dirMonitors = new Map<string, { monitor: any; sigId: number }>();

	const disposeMonitor = (entry: { monitor: any; sigId: number }) => {
		try {
			entry.monitor.disconnect(entry.sigId);
			entry.monitor.cancel();
		} catch {
			// Ignore
		}
	};

	const triggerReload = () => {
		if (shouldIgnore?.()) return;
		if (debounceId) {
			GLib.Source.remove(debounceId);
			debounceId = 0;
		}
		debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 150, () => {
			debounceId = 0;
			try {
				const loaded = loadHostConfig(configPath);
				if (loaded.errors.length > 0) {
					const first = loaded.errors[0];
					const msg = `config.kdl error${first.line ? ` (line ${first.line})` : ''}: ${first.message}`;
					console.error(`[shell] ${msg} — keeping previous config.`);
					host.emit('host:config-error', { message: msg, errors: loaded.errors });
					return GLib.SOURCE_REMOVE;
				}
				updateWatchedFiles(loaded.includedFiles);
				const nextCfg = applyCliOverrides(
					mergeDefaultPresetIfNeeded(loaded.config, cliOpts, defaultPresetConfig),
					cliOpts
				);
				void host.applyConfig(nextCfg).catch((err) => {
					console.error('[shell] Failed to hot-apply config.kdl:', err);
				});
			} catch (err) {
				console.error('[shell] Config reload exception:', err);
			}
			return GLib.SOURCE_REMOVE;
		});
	};

	const syncDirMonitors = () => {
		const desiredDirs = new Set<string>();
		for (const filePath of watchedPaths) {
			const parentDir = GLib.path_get_dirname(filePath);
			if (parentDir && parentDir !== '.') {
				desiredDirs.add(canonicalizeConfigPath(parentDir));
			}
		}

		for (const [dir, entry] of [...dirMonitors.entries()]) {
			if (!desiredDirs.has(dir)) {
				dirMonitors.delete(dir);
				disposeMonitor(entry);
			}
		}

		for (const dirPath of desiredDirs) {
			if (dirMonitors.has(dirPath)) continue;
			try {
				const dirFile = Gio.File.new_for_path(dirPath);
				if (!dirFile.query_exists(null)) continue;
				const monitor = dirFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
				const sigId = monitor.connect(
					'changed',
					(_mon: any, file: any, otherFile: any, eventType: number) => {
						if (
							eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT &&
							eventType !== Gio.FileMonitorEvent.RENAMED &&
							eventType !== Gio.FileMonitorEvent.MOVED_IN &&
							eventType !== Gio.FileMonitorEvent.CREATED &&
							eventType !== Gio.FileMonitorEvent.DELETED
						) {
							return;
						}
						const p1 = file?.get_path?.() ? canonicalizeConfigPath(file.get_path()) : '';
						const p2 = otherFile?.get_path?.() ? canonicalizeConfigPath(otherFile.get_path()) : '';
						if ((p1 && watchedPaths.has(p1)) || (p2 && watchedPaths.has(p2))) {
							triggerReload();
						}
					}
				);
				dirMonitors.set(dirPath, { monitor, sigId });
			} catch {
				// Directory watching optional
			}
		}
	};

	const updateWatchedFiles = (includedFiles: readonly string[]) => {
		watchedPaths = new Set<string>([
			rootCanonical,
			...includedFiles.map(canonicalizeConfigPath).filter(Boolean)
		]);
		syncDirMonitors();
	};

	syncDirMonitors();
	scope.add(() => {
		if (debounceId) {
			GLib.Source.remove(debounceId);
			debounceId = 0;
		}
		for (const entry of dirMonitors.values()) {
			disposeMonitor(entry);
		}
		dirMonitors.clear();
	});

	return updateWatchedFiles;
}

export async function bootShellHost(options: BootShellOptions): Promise<void> {
	// 1. Register GI namespaces & immediately strip LD_PRELOAD / temp FONTCONFIG_FILE
	registerCoreGINamespaces();
	sanitizePreloadEnv();

	// 2. Runtime bridge is installed lazily via `beforeExternalImport` only when an external/user module loads

	// 3. Parse CLI arguments & host config.kdl BEFORE loading any module or provider
	const rawArgv = [
		...(options.forceCliArgs ?? []),
		...(options.argv ?? ((globalThis as any).ARGV as string[] | undefined) ?? [])
	];
	const cli = parseCliArgs(rawArgv);
	const configPath = cli.configPath ?? getDefaultHostConfigPath();
	const loaded = loadHostConfig(configPath);
	const baseConfig = mergeDefaultPresetIfNeeded(loaded.config, cli, options.defaultPresetConfig);
	const config = applyCliOverrides(baseConfig, cli);

	if (loaded.errors.length > 0) {
		for (const diag of loaded.errors) {
			console.error(
				`[shell] config.kdl${diag.line ? `:${diag.line}` : ''}: ${diag.message}`
			);
		}
	}

	// 4. Handle offline `--check` / `--doctor` without opening any GTK windows
	if (cli.check || cli.doctor) {
		const report = await runHostChecker({
			configPath,
			activeConfig: config
		});
		console.log(cli.json ? JSON.stringify(report) : formatCheckerReport(report));
		const sys = (globalThis as any).imports?.system;
		if (sys?.exit) sys.exit(report.ok ? 0 : 1);
		return;
	}

	// 5. Assemble lazy Layer-1 ShellHost
	const loader = new ModuleLoader({
		beforeExternalImport: ensureRuntimeBridge,
		onWarn: (msg) => console.warn(`[shell] ${msg}`)
	});
	options.registerLoaders(loader);

	const builtinThemes = createBuiltinThemeLoaders();

	let shippedStylesDir: string | undefined;
	if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file://')) {
		try {
			const scriptDir = GLib.path_get_dirname(decodeURIComponent(import.meta.url.slice(7)));
			const repoStyles = `${GLib.path_get_dirname(scriptDir)}/src/styles`;
			if (GLib.file_test(repoStyles, GLib.FileTest.IS_DIR)) {
				shippedStylesDir = repoStyles;
			}
		} catch {
			// ignore
		}
	}

	const host = new ShellHost({
		config,
		loader,
		baseCss: {
			tokens: tokensCss,
			primitives: primitivesCss,
			a11y: a11yCss
		},
		cssOptions: {
			builtinThemes,
			configuredStylesDir: config.theme.stylesDir ?? undefined,
			shippedStylesDir
		},
		checkerOptions: {
			configPath
		}
	});

	const lifecycleScope = new SignalScope();

	if (options.allowedIpcEndpoints) {
		host.ipc.setAllowedEndpoints(options.allowedIpcEndpoints);
	}

	const themeManager = new HostThemeManager({
		host,
		builtinThemes,
		mode: config.mode,
		syncTargets: createDefaultThemeSyncTargets()
	});
	const hooksRunner = new HostHooksRunner({ host });
	hooksRunner.start();
	lifecycleScope.add(() => hooksRunner.dispose());
	lifecycleScope.add(() => themeManager.dispose());

	// Built-in generic `popouts` (emits opaque `surface:close-all`) & `config` IPC targets
	const restrictedIpc = Boolean(options.allowedIpcEndpoints);
	if (!restrictedIpc || options.allowedIpcEndpoints?.popouts) {
		const disposePopoutsIpc = host.ipc.registerTarget('popouts', {
			closeAll: () => {
				host.emit('surface:close-all');
				return 'closed';
			}
		});
		lifecycleScope.add(disposePopoutsIpc);
	}

	let suppressConfigWatchUntil = 0;
	// 7. Watch settings.json for external edits (ignoring our own debounced writes)
	const updateWatchedConfigFiles = watchHostConfigDir(
		loaded.filePath || configPath,
		loaded.includedFiles,
		cli,
		options.defaultPresetConfig,
		host,
		lifecycleScope,
		() => Date.now() < suppressConfigWatchUntil
	);

	if (!restrictedIpc || options.allowedIpcEndpoints?.config) {
		const disposeConfigIpc = host.ipc.registerTarget('config', {
			path: () => configPath,
			validate: () => {
				const res = loadHostConfig(configPath);
				return {
					ok: res.ok,
					path: configPath,
					includedFiles: res.includedFiles,
					errors: res.errors,
					warnings: res.warnings
				};
			},
			reload: async () => {
				const res = loadHostConfig(configPath);
				if (res.errors.length === 0) {
					updateWatchedConfigFiles(res.includedFiles);
					const nextCfg = applyCliOverrides(
						mergeDefaultPresetIfNeeded(res.config, cli, options.defaultPresetConfig),
						cli
					);
					await host.applyConfig(nextCfg);
				}
				return {
					ok: res.ok,
					applied: res.errors.length === 0,
					path: configPath,
					includedFiles: res.includedFiles,
					errors: res.errors,
					warnings: res.warnings
				};
			}
		});
		lifecycleScope.add(disposeConfigIpc);
	}

	// 6. Start hardened Unix socket IPC server (0600 + SO_PEERCRED + FIFO async write queue)
	const enableIpc = options.enableIpc ?? true;
	let ipcServer: IpcServer | null = null;
	if (enableIpc) {
		const socketPath =
			GLib.getenv('SHELL_IPC_SOCK') || defaultRuntimeSocketPath(options.socketName ?? 'shell');
		ipcServer = createIpcServer({
			socketPath,
			dispatcher: {
				dispatch: (req: any) => dispatchHostIpc(host, req) as any,
				list: () => host.ipc.listTargets() as any,
				status: () => ({
					running: host.running,
					mode: host.config.mode,
					modules: host.getActiveModules().map((m) => m.id),
					capabilities: host.registry.listCapabilities()
				})
			} as any
		});
		ipcServer.start();
		const unsubIpcBroadcast = host.ipc.subscribe('*', (frame) => {
			ipcServer?.broadcast(frame.event, frame.data);
		});
		lifecycleScope.add(unsubIpcBroadcast);
		lifecycleScope.add(() => {
			try {
				ipcServer?.stop();
			} catch {
				// Ignore
			}
		});
	}

	// Register built-in Host Look & Feel settings (Theme, Typography, Motion & mirrored A11y controls)
	const disposeHostThemeSettings = host.settings.register(
		HostModule.defineSettings({
			moduleId: 'theme',
			page: 'look-and-feel/theme',
			pageSummary: () => {
				const t = host.config.theme;
				const modeLabel = t.mode === 'light' ? 'Light' : 'Dark';
				return `${t.style} · ${modeLabel}${t.font ? ` · ${t.font}` : ''}`;
			},
			groups: [
				{
					id: 'appearance',
					page: 'look-and-feel/theme',
					title: 'Appearance & Glass',
					order: 10,
					fields: [
						HostModule.owned.select(
							'mode',
							'dark',
							[
								{ value: 'dark', label: 'Dark' },
								{ value: 'light', label: 'Light' }
							],
							{
								label: 'Color Polarity',
								description: 'Switch between dark and light frosted glass surfaces',
								icon: 'dark_mode',
								keywords: ['dark', 'light', 'polarity', 'theme', 'daylight'],
								set: async (next) => {
									await themeManager.setDarkMode(next !== 'light');
								}
							}
						),
						HostModule.owned.color('accent', '#60a5fa', {
							label: 'Accent Color',
							description: 'Override dynamic OKLCH accent color (clear to follow wallpaper)',
							icon: 'palette',
							keywords: ['accent', 'color', 'primary', 'oklch', 'tint']
						}),
						HostModule.owned.slider('radius', 14, {
							label: 'Corner Radius',
							description: 'Base rounding for windows, popovers, cards, and pills',
							icon: 'rounded_corner',
							min: 0,
							max: 24,
							step: 1,
							unit: 'px',
							keywords: ['radius', 'corners', 'rounded', 'sharp']
						}),
						HostModule.owned.toggle('reduceTransparency', false, {
							label: 'Reduce Transparency',
							description: 'Use higher-opacity opaque surfaces instead of frosted glass',
							icon: 'opacity',
							keywords: ['transparency', 'blur', 'glass', 'opaque', 'accessibility'],
							alsoIn: ['accessibility/vision']
						}),
						HostModule.owned.toggle('highContrast', false, {
							label: 'High Contrast (WCAG AAA)',
							description: 'Maximum foreground/background contrast with crisp borders and focus rings',
							icon: 'contrast',
							keywords: ['contrast', 'wcag', 'aaa', 'accessibility'],
							alsoIn: ['accessibility/vision']
						}),
						HostModule.owned.toggle('syncExternalApps', false, {
							label: 'Sync External Apps (GTK & Qt)',
							description:
								'Auto-wire GTK 3/4 CSS imports and generate Qt/KDE palette files from the active theme',
							icon: 'sync',
							keywords: ['gtk', 'qt', 'kde', 'kdeglobals', 'external', 'sync', 'apps'],
							get: () => themeManager.externalAppSync,
							set: async (next) => {
								await themeManager.setExternalAppSync(Boolean(next));
							}
						})
					]
				},
				{
					id: 'typography',
					page: 'look-and-feel/theme',
					title: 'Typography',
					order: 20,
					fields: [
						HostModule.owned.font('font', 'Adwaita Sans', {
							label: 'Interface Font',
							description: 'Primary proportional UI typeface across all surfaces',
							icon: 'font_download',
							placeholder: 'Adwaita Sans',
							keywords: ['font', 'typeface', 'typography', 'sans']
						}),
						HostModule.owned.slider('fontSize', 12, {
							label: 'Base Font Size',
							description: 'Global UI text scale anchor across all shell surfaces',
							icon: 'format_size',
							min: 10,
							max: 20,
							step: 1,
							unit: 'px',
							keywords: ['font', 'size', 'text', 'scale', 'accessibility'],
							alsoIn: ['accessibility/vision']
						})
					]
				},
				{
					id: 'motion',
					page: 'look-and-feel/animations',
					title: 'Motion & Animations',
					order: 10,
					fields: [
						HostModule.owned.toggle('reduceMotion', false, {
							label: 'Reduce Motion',
							description: 'Disable springs, slides, and non-essential UI animations globally',
							icon: 'motion_photos_off',
							keywords: ['motion', 'animation', 'reduce', 'accessibility'],
							alsoIn: ['accessibility/vision']
						}),
						HostModule.owned.slider('animationScale', 1, {
							label: 'Animation Speed Scale',
							description: 'Multiply animation durations (0 = instant, 1 = normal, 2 = slow)',
							icon: 'speed',
							min: 0,
							max: 2,
							step: 0.1,
							unit: 'x',
							keywords: ['animation', 'speed', 'duration', 'spring'],
							disabled: (vals) => Boolean(vals.reduceMotion)
						})
					]
				}
			]
		})
	);
	lifecycleScope.add(disposeHostThemeSettings);

	let persistTimer: ReturnType<typeof setTimeout> | null = null;
	let themeApplyTimer: ReturnType<typeof setTimeout> | null = null;

	const schedulePersistSettings = () => {
		if (cli.only) return; // never overwrite desktop settings.json from isolated `--only` entries (e.g. shell lock)
		if (persistTimer) clearTimeout(persistTimer);
		persistTimer = setTimeout(() => {
			persistTimer = null;
			suppressConfigWatchUntil = Date.now() + 2000;
			void writeJsonAtomicAsync(configPath, host.config).catch((err) => {
				console.warn('[shell] Failed persisting settings.json:', err);
			});
		}, 350);
	};

	lifecycleScope.add(() => {
		if (persistTimer) {
			clearTimeout(persistTimer);
			persistTimer = null;
			// Flush pending settings synchronously on shutdown so edits within 350ms of exit are never lost
			if (!cli.only) {
				try {
					const text = `${JSON.stringify(host.config, null, 2)}\n`;
					const dir = GLib.path_get_dirname(configPath);
					GLib.mkdir_with_parents(dir, 0o755);
					const tmpPath = `${configPath}.tmp.${Date.now()}`;
					GLib.file_set_contents(tmpPath, text);
					const tmpFile = Gio.File.new_for_path(tmpPath);
					const dstFile = Gio.File.new_for_path(configPath);
					tmpFile.move(dstFile, Gio.FileCopyFlags.OVERWRITE, null, null);
				} catch (err) {
					console.warn('[shell] Failed flushing settings.json on shutdown:', err);
				}
			}
		}
		if (themeApplyTimer) {
			clearTimeout(themeApplyTimer);
			themeApplyTimer = null;
		}
	});

	const unsubSettingChanged = host.on('host:setting-changed', (ev) => {
		if (ev.moduleId === 'theme') {
			if (
				ev.key === 'reduceMotion' ||
				ev.key === 'animationScale' ||
				ev.key === 'reduceTransparency' ||
				ev.key === 'highContrast'
			) {
				try {
					const store = getA11yStore();
					const cfgScale =
						typeof host.config.theme.animationScale === 'number' &&
						Number.isFinite(host.config.theme.animationScale)
							? Math.max(0, Math.min(5, host.config.theme.animationScale))
							: store.current.animationSpeed;
					const nextState = {
						...store.current,
						reduceMotion: host.config.theme.reduceMotion || cfgScale <= 0,
						animationSpeed: host.config.theme.reduceMotion ? 0 : cfgScale,
						reduceTransparency: host.config.theme.reduceTransparency,
						highContrast: host.config.theme.highContrast
					};
					store.set(nextState);
					applyA11yGlobally(nextState);
				} catch {
					// ignore
				}
			}
			if (ev.key === 'fontSize') {
				try {
					setA11yBaseFontSize(host.config.theme.fontSize);
				} catch {
					// ignore
				}
			}
			if (themeApplyTimer) clearTimeout(themeApplyTimer);
			themeApplyTimer = setTimeout(() => {
				themeApplyTimer = null;
				void host.css.applyTheme(host.config.theme).catch((err) => {
					console.warn('[shell] Failed live-applying theme setting:', err);
				});
			}, 90);
		}
		schedulePersistSettings();
	});
	lifecycleScope.add(unsubSettingChanged);
	lifecycleScope.add(host.on('host:module-enabled', schedulePersistSettings));
	lifecycleScope.add(host.on('host:module-disabled', schedulePersistSettings));

	// 8. Start Theme Manager once host starts, apply persisted A11y settings, notify systemd READY=1
	let readyNotified = false;
	const unsubStarted = host.on('host:started', () => {
		try {
			const persisted = applyPersistedA11yOnStartup({ baseFontSizePx: host.config.theme.fontSize });
			const cfgTheme = host.config.theme;
			const cfgScale =
				typeof cfgTheme.animationScale === 'number' && Number.isFinite(cfgTheme.animationScale)
					? Math.max(0, Math.min(5, cfgTheme.animationScale))
					: 1;
			if (
				(cfgTheme.reduceMotion && !persisted.reduceMotion) ||
				(Math.abs(cfgScale - 1) > 0.01 && Math.abs(persisted.animationSpeed - 1) <= 0.01)
			) {
				applyA11yGlobally({
					...persisted,
					reduceMotion: persisted.reduceMotion || cfgTheme.reduceMotion || cfgScale <= 0,
					animationSpeed: cfgTheme.reduceMotion ? 0 : cfgScale
				});
			}
		} catch (err) {
			console.warn('[shell] Failed to apply persisted A11y settings on startup:', err);
		}
		void themeManager
			.start()
			.catch((err) => {
				console.error('[shell] HostThemeManager failed to start:', err);
			})
			.finally(() => {
				if (!readyNotified) {
					readyNotified = true;
					sendSdNotify('READY=1');
					startSystemdWatchdog(lifecycleScope);
				}
			});
	});
	lifecycleScope.add(unsubStarted);

	lifecycleScope.add(
		host.on('suspend', () => {
			evictThumbnailCache();
		})
	);
	lifecycleScope.add(
		host.on('dpms', (payload: any) => {
			if (payload?.off || payload?.state === 'off') evictThumbnailCache();
		})
	);
	lifecycleScope.add(
		host.on('memory-pressure', () => {
			evictThumbnailCache();
		})
	);

	const unsubConfigApplied = host.on('host:config-applied', () => {
		try {
			setA11yBaseFontSize(host.config.theme.fontSize);
		} catch {
			// ignore
		}
	});
	lifecycleScope.add(unsubConfigApplied);

	const bundledFontsDir = getBundledFontsDir();

	// 9. Launch GTK4 Application hosting only the active modules' overlay surfaces
	runApp(HostApp, {
		applicationId: options.applicationId,
		flags: Gio.ApplicationFlags.NON_UNIQUE,
		hold: true,
		layerShell: true,
		blur: !config.theme.reduceTransparency,
		blurRadius: options.blurRadius ?? 13,
		popoverBlurRadius: 16,
		fontDirs: bundledFontsDir ? [bundledFontsDir] : [],
		props: {
			host,
			onShutdown: () => {
				sendSdNotify('STOPPING=1');
				lifecycleScope.dispose();
			}
		},
		argv: [],
		autoQuitMs: cli.autoQuitMs,
		onError(err) {
			console.error('[shell] Unhandled runtime error:', err);
		},
		transformError(err) {
			const message = err instanceof Error ? err.message : String(err);
			console.error('[shell] Boundary caught render error:', err);
			return { message };
		}
	});
}
