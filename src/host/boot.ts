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
import Adw from 'gi://Adw?version=1';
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
import { desktopStyle } from '../gtk/reactivity/desktop.ts';
import { sanitizePreloadEnv } from '../gtk/layer-shell/index.ts';
import { createIpcServer, defaultRuntimeSocketPath, type IpcServer } from '../gtk/ipc/index.ts';
import { safeRemoveSource, SignalScope } from '../gtk/runtime/signal-scope.ts';
import { writeJsonAtomicAsync } from '../sys/storage.ts';
import { spawn as sysSpawn, which as sysWhich } from '../sys/process.ts';
import {
	applyA11yGlobally,
	applyPersistedA11yOnStartup,
	getA11yStore,
	setA11yBaseFontSize
} from '../ui/lib/a11y-state.ts';
import { evictBlurCache } from '../ui/lib/blurred-backdrop-cache.ts';
import { evictThumbnailCache } from '../ui/lib/thumbnail-cache.ts';
import * as HostModule from './index.ts';
import { logHostError, logHostWarn, watchHostPath } from './env.ts';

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
			HostEnv,
			HostBinaries,
			HostNative,
			SysRuntime,
			SysFs,
			SysProcess,
			SysDesktop,
			SysDbus,
			SysDmabuf,
			SysSocket,
			SysStorage,
			SysDialog,
			SysUtil,
			SysColor,
			SysAppIdentity,
			SysSearch,
			UiRuntime,
			UiImage,
			UiMotion,
			UiCanvasText,
			UiTheme,
			UiGestures,
			UiA11y,
			UiSurface,
			UiCompositorBase,
			UiStandardLinuxHardware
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
			import('./env.ts'),
			import('./binaries.ts'),
			import('./native.ts'),
			import('../sys/index.ts'),
			import('../sys/fs.ts'),
			import('../sys/process.ts'),
			import('../sys/desktop.ts'),
			import('../sys/dbus.ts'),
			import('../sys/dmabuf.ts'),
			import('../sys/socket.ts'),
			import('../sys/storage.ts'),
			import('../sys/dialog.ts'),
			import('../sys/util.ts'),
			import('../sys/color.ts'),
			import('../sys/app-identity.ts'),
			import('../sys/search.ts'),
			import('../ui/index.ts'),
			import('../ui/lib/image.ts'),
			import('../ui/lib/motion.ts'),
			import('../ui/lib/canvas-text.ts'),
			import('../ui/lib/theme.ts'),
			import('../ui/lib/gestures.ts'),
			import('../ui/lib/a11y.ts'),
			import('../ui/lib/surface.ts'),
			import('../ui/lib/compositor-base.ts'),
			import('../ui/lib/standard-linux-hardware.svelte.ts')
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
			'#host/env': HostEnv,
			'#host/state-store': HostStateStore,
			'#host/binaries': HostBinaries,
			'#host/native': HostNative,
			'#sys': SysRuntime,
			'#sys/fs': SysFs,
			'#sys/process': SysProcess,
			'#sys/desktop': SysDesktop,
			'#sys/dbus': SysDbus,
			'#sys/dmabuf': SysDmabuf,
			'#sys/socket': SysSocket,
			'#sys/storage': SysStorage,
			'#sys/dialog': SysDialog,
			'#sys/util': SysUtil,
			'#sys/color': SysColor,
			'#sys/app-identity': SysAppIdentity,
			'#sys/search': SysSearch,
			'#ui': UiRuntime,
			'#ui/image': UiImage,
			'#ui/motion': UiMotion,
			'#ui/canvas-text': UiCanvasText,
			'#ui/theme': UiTheme,
			'#ui/gestures': UiGestures,
			'#ui/a11y': UiA11y,
			'#ui/surface': UiSurface,
			'#ui/lib/compositor-base.ts': UiCompositorBase,
			'#ui/lib/standard-linux-hardware.svelte.ts': UiStandardLinuxHardware
		};
		installRuntimeBridge({
			...canonicalBridge,
			bridgeVersion: HostModule.SHELL_RUNTIME_BRIDGE_VERSION,
			svelteAbi: HostModule.SHELL_RUNTIME_SVELTE_ABI,
			abiStamp: HostModule.SHELL_RUNTIME_ABI_STAMP,
			gtk: GtkRuntime,
			host: HostModule,
			sys: SysRuntime,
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
	})().catch((err) => {
		runtimeBridgePromise = null;
		throw err;
	});
	return runtimeBridgePromise;
}

export interface BootShellOptions {
	applicationId: string;
	argv?: readonly string[];
	socketName?: string;
	enableIpc?: boolean;
	/** Optional strict `{ [target]: methods[] }` allowlist for hardened sockets. */
	allowedIpcEndpoints?: Record<string, readonly string[]>;
	/** Explicit root module allowlist for standalone entrypoints (e.g. `['lock']`, `['lock', 'greeter']`). */
	modules?: readonly string[];
	/** Optional module exclusions for standalone entrypoints. */
	without?: readonly string[];
	/** Optional fallback JSON preset merged when `mode === 'desktop'` and user settings declare no modules. */
	defaultPresetConfig?: Record<string, unknown> | string;
	/** Optional initial blur radius override (defaults to `13`). */
	blurRadius?: number;
	registerLoaders?: (loader: HostModule.ModuleLoader) => void;
}

function registerCoreGINamespaces(): void {
	registerGINamespace('Gtk', Gtk);
	registerGINamespace('Adw', Adw);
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
	// Probe event-loop lag every 1s (high priority) and send WATCHDOG=1 once per `intervalSec`
	// ticks (1/3 WatchdogSec, ~10s for a 30s limit) so frame bursts never starve heartbeats while
	// stalls > LAG_WARN_MS are still logged promptly with the last IPC handler for attribution.
	const intervalSec = Math.max(1, Math.floor(usec / 3_000_000));
	const LAG_WARN_MS = 250;
	let lastTickUs = GLib.get_monotonic_time();
	let ticksSincePing = 0;
	sendSdNotify('WATCHDOG=1');
	scope.timeoutSeconds(
		1,
		() => {
			const nowUs = GLib.get_monotonic_time();
			const elapsedMs = Math.round((nowUs - lastTickUs) / 1000);
			lastTickUs = nowUs;
			const lagMs = elapsedMs - 1000;
			if (lagMs > LAG_WARN_MS) {
				const recent = lastSlowIpc && nowUs - lastSlowIpc.atUs < 5_000_000 ? lastSlowIpc : null;
				logHostWarn(
					'shell',
					`Event loop stall detected: ${elapsedMs}ms between 1s lag probes (lag ~${lagMs}ms)` +
						(recent ? ` (last slow IPC: ${recent.label} took ${recent.ms}ms)` : '')
				);
			}
			ticksSincePing += 1;
			if (ticksSincePing >= intervalSec) {
				ticksSincePing = 0;
				sendSdNotify('WATCHDOG=1');
			}
			return true;
		},
		GLib.PRIORITY_HIGH
	);
}

const SLOW_IPC_WARN_MS = 150;
let lastSlowIpc: { label: string; ms: number; atUs: number } | null = null;

function describeIpcRequest(raw: HostModule.HostIpcRequest | string): string {
	try {
		const req =
			typeof raw === 'string' ? (JSON.parse(raw) as Partial<HostModule.HostIpcRequest>) : raw;
		const r = (req ?? {}) as Record<string, unknown>;
		const fn =
			typeof r.fn === 'string' ? r.fn : typeof r.method === 'string' ? r.method : '';
		const target = typeof r.target === 'string' ? r.target : '';
		return target ? `${target}.${fn}` : fn || 'unknown';
	} catch {
		return 'unparseable';
	}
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
	const startUs = GLib.get_monotonic_time();
	try {
		return await dispatchHostIpcInner(host, raw);
	} finally {
		const nowUs = GLib.get_monotonic_time();
		const ms = Math.round((nowUs - startUs) / 1000);
		if (ms > SLOW_IPC_WARN_MS) {
			const label = describeIpcRequest(raw);
			lastSlowIpc = { label, ms, atUs: nowUs };
			logHostWarn('shell', `Slow IPC handler: ${label} took ${ms}ms (> ${SLOW_IPC_WARN_MS}ms)`);
		}
	}
}

async function dispatchHostIpcInner(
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

	let watchedPaths = new Set<string>([
		rootCanonical,
		...initialIncludedFiles.map(canonicalizeConfigPath).filter(Boolean)
	]);
	const dirMonitors = new Map<string, () => void>();

	const reloadConfig = () => {
		try {
			const loaded = loadHostConfig(configPath);
			if (loaded.errors.length > 0) {
				const first = loaded.errors[0];
				const msg = `config.kdl error${first.line ? ` (line ${first.line})` : ''}: ${first.message}`;
				logHostError('shell', `${msg} — keeping previous config.`);
				host.emit('host:config-error', { message: msg, errors: loaded.errors });
				return;
			}
			updateWatchedFiles(loaded.includedFiles);
			const nextCfg = applyCliOverrides(
				mergeDefaultPresetIfNeeded(loaded.config, cliOpts, defaultPresetConfig),
				cliOpts
			);
			void host.applyConfig(nextCfg).catch((err) => {
				logHostError('shell', 'Failed to hot-apply config.kdl:', err);
			});
		} catch (err) {
			logHostError('shell', 'Config reload exception:', err);
		}
	};

	const syncDirMonitors = () => {
		const desiredDirs = new Set<string>();
		for (const filePath of watchedPaths) {
			const parentDir = GLib.path_get_dirname(filePath);
			if (parentDir && parentDir !== '.') {
				desiredDirs.add(canonicalizeConfigPath(parentDir));
			}
		}

		for (const [dir, dispose] of [...dirMonitors.entries()]) {
			if (!desiredDirs.has(dir)) {
				dirMonitors.delete(dir);
				dispose();
			}
		}

		for (const dirPath of desiredDirs) {
			if (dirMonitors.has(dirPath)) continue;
			const dispose = watchHostPath(dirPath, reloadConfig, {
				kind: 'dir',
				debounceMs: 150,
				events: ['changes-done', 'renamed', 'moved-in', 'created', 'deleted'],
				filter: (ev) => {
					if (shouldIgnore?.()) return false;
					const p1 = ev.path ? canonicalizeConfigPath(ev.path) : '';
					const p2 = ev.otherPath ? canonicalizeConfigPath(ev.otherPath) : '';
					return Boolean((p1 && watchedPaths.has(p1)) || (p2 && watchedPaths.has(p2)));
				}
			});
			if (dispose) dirMonitors.set(dirPath, dispose);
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
		for (const dispose of dirMonitors.values()) dispose();
		dirMonitors.clear();
	});

	return updateWatchedFiles;
}

export async function bootShellHost(options: BootShellOptions): Promise<void> {
	// 1. Register GI namespaces & immediately strip LD_PRELOAD / temp FONTCONFIG_FILE
	registerCoreGINamespaces();
	sanitizePreloadEnv();

	// 2. Runtime bridge is installed lazily via `beforeExternalImport` only when an external/user module loads

	// 3. Parse CLI arguments & host config BEFORE loading any module or provider
	const rawArgv = [
		...(options.argv ?? ((globalThis as any).ARGV as string[] | undefined) ?? [])
	];
	const cli = parseCliArgs(rawArgv);
	if (options.modules && options.modules.length > 0 && (!cli.only || cli.only.length === 0)) {
		cli.only = [...options.modules];
	}
	if (options.without && options.without.length > 0) {
		const nextWithout = [...(cli.without ?? [])];
		for (const id of options.without) {
			if (!nextWithout.includes(id)) nextWithout.push(id);
		}
		cli.without = nextWithout;
	}
	const configPath = cli.configPath ?? getDefaultHostConfigPath();
	const loaded = loadHostConfig(configPath);
	const baseConfig = mergeDefaultPresetIfNeeded(loaded.config, cli, options.defaultPresetConfig);
	const config = applyCliOverrides(baseConfig, cli);

	if (loaded.errors.length > 0) {
		for (const diag of loaded.errors) {
			logHostError(
				'sauce',
				`settings.json${diag.line ? `:${diag.line}` : ''}: ${diag.message}`
			);
		}
	}

	// 4. Handle offline `--check` / `--doctor` without opening any GTK windows
	if (cli.check || cli.doctor) {
		const report = await runHostChecker({
			configPath,
			activeConfig: config
		});
		// sauce-lint-allow core/no-console-or-print: CLI --check/--doctor report stdout output
		console.log(cli.json ? JSON.stringify(report) : formatCheckerReport(report));
		const sys = (globalThis as any).imports?.system;
		if (sys?.exit) sys.exit(report.ok ? 0 : 1);
		return;
	}

	// 5. Assemble lazy Layer-1 ShellHost (with zero-cost-until-used in-GJS drop-in `.svelte`/`.ts` compiler)
	let distDir = '';
	if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file://')) {
		try {
			const selfDir = GLib.path_get_dirname(decodeURIComponent(import.meta.url.slice(7)));
			distDir =
				GLib.path_get_basename(selfDir) === 'chunks'
					? GLib.path_get_dirname(selfDir)
					: selfDir;
		} catch {
			// ignore
		}
	}

	let svelteCompilerPromise: Promise<HostModule.RuntimeSvelteCompiler> | null = null;
	const loadSvelteCompiler = (): Promise<HostModule.RuntimeSvelteCompiler> => {
		if (!svelteCompilerPromise) {
			const localPath = distDir ? `${distDir}/svelte-compiler.js` : '';
			const compilerUrl =
				localPath && GLib.file_test(localPath, GLib.FileTest.EXISTS)
					? GLib.filename_to_uri(localPath, null)
					: './svelte-compiler.js';
			svelteCompilerPromise = (
				HostModule.dynamicImport(compilerUrl) as Promise<HostModule.RuntimeSvelteCompiler>
			).catch((err) => {
				svelteCompilerPromise = null;
				throw err;
			});
		}
		return svelteCompilerPromise;
	};
	const compiledCacheDir = `${HostModule.getUserCacheDir().replace(/\/+$/, '')}/sauce/compiled-modules`;
	const envModuleRoots = HostModule.getEnvModuleRoots().filter((dir) =>
		GLib.file_test(dir, GLib.FileTest.IS_DIR)
	);
	const userConfigModulesDir = `${HostModule.getUserConfigDir().replace(/\/+$/, '')}/sauce/modules`;
	const userDataModulesDir = `${HostModule.getUserDataDir().replace(/\/+$/, '')}/sauce/modules`;
	const shippedModulesDir =
		distDir && GLib.file_test(`${distDir}/modules`, GLib.FileTest.IS_DIR)
			? `${distDir}/modules`
			: undefined;
	const moduleRoots = [
		...envModuleRoots,
		userConfigModulesDir,
		userDataModulesDir,
		'/usr/share/sauce/modules',
		...(shippedModulesDir ? [shippedModulesDir] : [])
	];
	const trustedModuleRoots = [
		...envModuleRoots,
		'/usr/share/sauce/modules',
		...(shippedModulesDir ? [shippedModulesDir] : [])
	].filter((dir) => dir !== userConfigModulesDir && dir !== userDataModulesDir);

	const loader = new ModuleLoader({
		moduleRoots,
		trustedModuleRoots,
		beforeExternalImport: ensureRuntimeBridge,
		compileExternalModule: async (moduleDir, id, bustCache) => {
			const { compileUserspaceModule } = await import('./runtime-compiler.ts');
			const res = await compileUserspaceModule({
				moduleId: id,
				moduleDir,
				cacheDir: compiledCacheDir,
				loadCompiler: loadSvelteCompiler,
				forceRecompile: bustCache,
				beforeBridgeResolve: ensureRuntimeBridge
			});
			const ver = res.importToken ?? res.fingerprint;
			return ver
				? `${res.entryPath}?v=${encodeURIComponent(ver)}`
				: res.entryPath;
		},
		onWarn: (msg) => logHostWarn('shell', msg)
	});
	options.registerLoaders?.(loader);

	let shippedStylesDir: string | undefined;
	if (distDir) {
		try {
			const repoStyles = `${GLib.path_get_dirname(distDir)}/src/styles`;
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
		distDir: distDir || undefined,
		workerProcess: { spawn: sysSpawn, which: sysWhich },
		baseCss: {
			tokens: tokensCss,
			primitives: primitivesCss,
			a11y: a11yCss
		},
		deferInitialThemeApply: true,
		cssOptions: {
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
		mode: config.mode
	});
	if (!cli.only) {
		const hooksRunner = new HostHooksRunner({ host });
		hooksRunner.start();
		lifecycleScope.add(() => hooksRunner.dispose());
	}
	lifecycleScope.add(() => themeManager.dispose());

	// Built-in generic `popouts` (emits opaque `surface:close-all`) & `config` IPC targets
	const restrictedIpc = Boolean(options.allowedIpcEndpoints);
	if (!restrictedIpc || options.allowedIpcEndpoints?.popouts) {
		const disposePopoutsIpc = host.ipc.registerTarget(
			'popouts',
			{
				closeAll: () => {
					host.emit('surface:close-all');
					return 'closed';
				}
			},
			{
				closeAll: {
					label: 'Close All Popouts',
					description: 'Dismiss all open popout surfaces and menus',
					phrases: ['close popouts', 'close all popouts', 'dismiss popouts']
				}
			}
		);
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

	// 7b. Live hot-reload watcher for drop-in userspace modules (`$SAUCE_MODULES_DIR`, `~/.config/shell/modules/`, `~/.local/share/sauce/modules/`)
	if (!cli.only) {
		let watcherDisposed = false;
		let userModWatcher: { dispose(): void } | null = null;
		lifecycleScope.add(() => {
			watcherDisposed = true;
			userModWatcher?.dispose();
			userModWatcher = null;
		});
		void import('./module-watcher.ts').then(({ watchUserspaceModules }) => {
			if (watcherDisposed) return;
			userModWatcher = watchUserspaceModules({
				host,
				roots: [...envModuleRoots, userConfigModulesDir, userDataModulesDir],
				onWarn: (msg) => logHostWarn('', msg)
			});
		}).catch((err) => {
			logHostWarn('shell', 'Failed to start userspace module watcher:', err);
		});
	}

	if (!restrictedIpc || options.allowedIpcEndpoints?.config) {
		const disposeConfigIpc = host.ipc.registerTarget(
			'config',
			{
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
			},
			{
				path: {
					label: 'Config File Path',
					description: 'Return the active settings.json path',
					bindable: false
				},
				validate: {
					label: 'Validate Settings File',
					description: 'Parse and validate settings.json without applying changes',
					bindable: false
				},
				reload: {
					label: 'Reload Settings File',
					description: 'Reload and hot-apply settings.json from disk',
					bindable: false
				}
			}
		);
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

	// Register built-in Host Look & Feel settings (Theme, Typography & Motion)
	const disposeHostThemeSettings = host.settings.register(
		HostModule.defineSettings({
			moduleId: 'theme',
			page: 'look-and-feel/theme',
			pages: [
				{
					id: 'look-and-feel/theme',
					category: 'look-and-feel',
					label: 'Theme & Style',
					description: 'Theme presets, dark/light polarity, surface material, typography, icons, cursors, and motion',
					icon: 'palette',
					order: 10
				}
			],
			panes: [
				{
					id: 'theme-search-index',
					page: 'look-and-feel/theme',
					title: 'Theme & Style',
					order: 1,
					searchEntries: [
						{ id: 'theme-preset', title: 'Theme Preset & Color Mode', description: 'Switch saved presets and Dark/Light polarity', keywords: ['theme', 'preset', 'dark', 'light', 'mode', 'style', 'glass', 'paper', 'ink', 'slate'] },
						{ id: 'surface-finish', title: 'Surface Finish, Blur & Opacity', description: 'Glass, matte, tonal, or flat surfaces and backdrop blur', keywords: ['surface', 'blur', 'opacity', 'transparency', 'glass', 'matte', 'flat'] },
						{ id: 'accent-color', title: 'Accent Color & Dynamic Wallpaper Palette', description: 'Static accent color or dynamic OKLCH wallpaper palette', keywords: ['accent', 'color', 'primary', 'palette', 'wallpaper', 'oklch', 'matugen', 'scheme'] },
						{ id: 'geometry-controls', title: 'Corner Style, Radius, Borders & Controls', description: 'Corner geometry, border width, sliders, meters, tabs, and density', keywords: ['corner', 'radius', 'sharp', 'rounded', 'border', 'stroke', 'slider', 'meter', 'density', 'elevation'] },
						{ id: 'typography', title: 'Interface & Monospace Fonts', description: 'System UI typeface, monospace font, and base font size', keywords: ['font', 'typeface', 'typography', 'sans', 'monospace', 'size'] },
						{ id: 'icons-cursors', title: 'Icon Theme, Cursor Theme & Cursor Size', description: 'XDG icon pack, pointer cursor theme/size, and shell glyph style', keywords: ['icon', 'icons', 'cursor', 'pointer', 'mouse', 'xcursor', 'glyph', 'weight'] },
						{ id: 'motion-feel', title: 'Motion Feel & Animation Speed', description: 'Spring physics (instant, snappy, smooth, bouncy) and animation speed', keywords: ['motion', 'animation', 'spring', 'speed', 'bouncy', 'instant'] }
					],
					load: () => Promise.resolve({ default: () => null })
				}
			],
			pageSummary: () => {
				const snap = themeManager.getSnapshot();
				const modeLabel = snap.isLight ? 'Light' : 'Dark';
				const font = snap.manifest?.typography?.sans;
				return `${snap.label || snap.style} · ${modeLabel}${font ? ` · ${font}` : ''}`;
			}
		})
	);
	lifecycleScope.add(disposeHostThemeSettings);

	let persistTimer: ReturnType<typeof setTimeout> | null = null;
	let themeApplyTimer: ReturnType<typeof setTimeout> | null = null;

	const schedulePersistSettings = () => {
		if (cli.only) return; // never overwrite desktop settings.json from isolated `--only` entries (e.g. shell lock)
		if (persistTimer) clearTimeout(persistTimer);
		// sauce-lint-allow core/no-raw-js-timers: debounced settings persist timer cleared and flushed on lifecycleScope disposal
		persistTimer = setTimeout(() => {
			persistTimer = null;
			suppressConfigWatchUntil = Date.now() + 2000;
			void writeJsonAtomicAsync(configPath, host.config).catch((err) => {
				logHostWarn('shell', 'Failed persisting settings.json:', err);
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
					logHostWarn('shell', 'Failed flushing settings.json on shutdown:', err);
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
					if (ev.key === 'reduceMotion' || ev.key === 'animationScale') {
						// Sync GtkSettings `gtk-enable-animations` for internal GTK4 widgets
						try {
							const gtkSettings = Gtk.Settings?.get_default?.();
							if (gtkSettings) {
								gtkSettings.gtk_enable_animations = !nextState.reduceMotion;
							}
						} catch {
							// ignore
						}
						// Sync compositor animations via normalized event bus
						host.emit('compositor:set-animations', {
							off: nextState.reduceMotion,
							slowdown: nextState.reduceMotion ? 1 : cfgScale
						});
					}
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
			// sauce-lint-allow core/no-raw-js-timers: debounced theme apply timer cleared in lifecycleScope disposal
			themeApplyTimer = setTimeout(() => {
				themeApplyTimer = null;
				void host.css.applyTheme(host.config.theme).catch((err) => {
					logHostWarn('shell', 'Failed live-applying theme setting:', err);
				});
				if (
					ev.key === 'accent' ||
					ev.key === 'secondary' ||
					ev.key === 'radius' ||
					ev.key === 'style' ||
					ev.key === 'mode'
				) {
					host.emit('compositor:sync-theme', {
						style: host.config.theme.style,
						primary: host.config.theme.accent || undefined,
						secondary: host.config.theme.secondary || host.config.theme.accent || undefined,
						radius: host.config.theme.radius ?? undefined,
						isLight:
							themeManager.isLight ||
							host.config.theme.mode === 'light' ||
							host.config.theme.style.endsWith('-light')
					});
				}
			}, 90);
		}
		schedulePersistSettings();
	});
	lifecycleScope.add(unsubSettingChanged);
	lifecycleScope.add(
		host.on('xdg:typography', (payload: { font?: string; monoFont?: string; fontSize?: number } | null) => {
			if (!payload) return;
			let changed = false;
			if (typeof payload.font === 'string' && payload.font.trim() && payload.font !== host.config.theme.font) {
				host.config.theme.font = payload.font.trim();
				changed = true;
			}
			if (
				typeof payload.monoFont === 'string' &&
				payload.monoFont.trim() &&
				(host.config.theme as any).monoFont !== payload.monoFont.trim()
			) {
				(host.config.theme as any).monoFont = payload.monoFont.trim();
				changed = true;
			}
			if (
				typeof payload.fontSize === 'number' &&
				Number.isFinite(payload.fontSize) &&
				payload.fontSize !== host.config.theme.fontSize
			) {
				host.config.theme.fontSize = payload.fontSize;
				changed = true;
				try {
					setA11yBaseFontSize(host.config.theme.fontSize);
				} catch {
					// ignore
				}
			}
			if (changed) {
				if (themeApplyTimer) clearTimeout(themeApplyTimer);
				// sauce-lint-allow core/no-raw-js-timers: debounced XDG typography timer cleared in lifecycleScope disposal
				themeApplyTimer = setTimeout(() => {
					themeApplyTimer = null;
					void host.css.applyTheme(host.config.theme).catch((err) => {
						logHostWarn('shell', 'Failed live-applying XDG typography:', err);
					});
				}, 60);
			}
		})
	);
	lifecycleScope.add(host.on('host:module-enabled', schedulePersistSettings));
	lifecycleScope.add(host.on('host:module-disabled', schedulePersistSettings));

	// 8. Start Theme Manager once host starts, apply persisted A11y settings, notify systemd READY=1
	let idleGcTimerId = 0;
	let idleGcFireAt = 0;
	// Cached `System.gc()` (`imports.system` is undefined under `gjs -m` ESM; resolve via `import('system')`).
	let systemGc: (() => void) | null = null;
	void import('system')
		.then((m: any) => {
			const sys = m?.default ?? m;
			if (typeof sys?.gc === 'function') systemGc = () => sys.gc();
		})
		.catch(() => {});
	const scheduleIdleGc = (delayMs = 1500): void => {
		const delay = Math.max(50, Math.round(delayMs));
		const targetAt = Date.now() + delay;
		if (idleGcTimerId !== 0) {
			if (targetAt >= idleGcFireAt) {
				return;
			}
			safeRemoveSource(GLib, idleGcTimerId);
			idleGcTimerId = 0;
		}
		idleGcFireAt = targetAt;
		if (typeof GLib?.timeout_add !== 'function') return;
		// sauce-lint-allow core/no-raw-glib-timers: coalesced idle GC timer tracked in idleGcTimerId and removed in lifecycleScope disposal
		idleGcTimerId = GLib.timeout_add(GLib.PRIORITY_LOW ?? 300, delay, () => {
			idleGcTimerId = 0;
			idleGcFireAt = 0;
			try {
				if (systemGc) {
					systemGc();
				} else {
					void import('system')
						.then((m: any) => {
							const sys = m?.default ?? m;
							if (typeof sys?.gc === 'function') {
								systemGc = () => sys.gc();
								systemGc();
							}
						})
						.catch(() => {});
				}
			} catch {
				// ignore GC failures outside GJS
			}
			return GLib.SOURCE_REMOVE ?? false;
		});
	};
	lifecycleScope.add(() => {
		if (idleGcTimerId !== 0) {
			safeRemoveSource(GLib, idleGcTimerId);
			idleGcTimerId = 0;
			idleGcFireAt = 0;
		}
	});

	let readyNotified = false;
	let shuttingDown = false;
	let stoppingNotified = false;
	const beginShutdown = () => {
		shuttingDown = true;
		if (!stoppingNotified) {
			stoppingNotified = true;
			sendSdNotify('STOPPING=1');
		}
	};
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
			logHostWarn('shell', 'Failed to apply persisted A11y settings on startup:', err);
		}
		void themeManager
			.start()
			.catch((err) => {
				logHostError('shell', 'HostThemeManager failed to start:', err);
				void host.css.applyTheme(host.config.theme).catch(() => {});
			})
			.finally(() => {
				if (shuttingDown || lifecycleScope.disposed) return;
				if (!readyNotified) {
					readyNotified = true;
					sendSdNotify('READY=1');
					startSystemdWatchdog(lifecycleScope);
				}
				scheduleIdleGc(4000);
			});
	});
	lifecycleScope.add(unsubStarted);

	lifecycleScope.add(
		host.on('suspend', () => {
			evictThumbnailCache();
			evictBlurCache();
			scheduleIdleGc(250);
		})
	);
	lifecycleScope.add(
		host.on('dpms', (payload: any) => {
			if (payload?.off || payload?.state === 'off') {
				evictThumbnailCache();
				evictBlurCache();
				scheduleIdleGc(250);
			}
		})
	);
	lifecycleScope.add(
		host.on('memory-pressure', () => {
			evictThumbnailCache();
			evictBlurCache();
			scheduleIdleGc(250);
		})
	);
	lifecycleScope.add(
		host.on('host:module-dehydrated', () => {
			scheduleIdleGc(1500);
		})
	);
	lifecycleScope.add(
		host.on('host:memory-trim', () => {
			scheduleIdleGc(1000);
		})
	);
	lifecycleScope.add(
		host.on('wallpaper:changed', () => {
			evictBlurCache();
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

	// Sync Libadwaita StyleManager dark/light polarity with shell theme
	const syncAdwColorScheme = () => {
		try {
			const mgr = Adw?.StyleManager?.get_default?.();
			if (mgr && Adw?.ColorScheme) {
				mgr.set_color_scheme(
					themeManager.isLight || host.config.theme.mode === 'light'
						? Adw.ColorScheme.FORCE_LIGHT
						: Adw.ColorScheme.FORCE_DARK
				);
			}
		} catch {
			// ignore when running headless without Adw
		}
	};
	lifecycleScope.add(
		host.on('host:theme-changed', (ev: any) => {
			evictBlurCache();
			syncAdwColorScheme();
			if (ev && typeof ev === 'object' && ev.tokens && typeof ev.tokens === 'object') {
				desktopStyle.setThemeTokens(ev.tokens as Record<string, unknown>);
			} else {
				desktopStyle.setThemeTokens({});
			}
			const mot = ev?.motion;
			if (mot && typeof mot === 'object') {
				const isInstant = Boolean(mot.reduceMotion) || mot.feel === 'instant' || Number(mot.animationScale) <= 0;
				const scale = isInstant
					? 0
					: typeof mot.animationScale === 'number'
						? mot.animationScale
						: 1.0;
				desktopStyle.animationDurationFactor = scale;
				host.emit('compositor:set-animations', {
					off: isInstant,
					slowdown: scale
				});
			}
		})
	);
	lifecycleScope.add(host.on('host:started', syncAdwColorScheme));

	// 9. Launch GTK4/Libadwaita Application hosting only the active modules' overlay surfaces
	runApp(HostApp, {
		applicationId: options.applicationId,
		flags: Gio.ApplicationFlags.NON_UNIQUE,
		adwaita: true,
		hold: true,
		layerShell: true,
		blur: !config.theme.reduceTransparency,
		blurRadius: options.blurRadius ?? 13,
		popoverBlurRadius: 16,
		fontDirs: bundledFontsDir ? [bundledFontsDir] : [],
		props: {
			host,
			onShutdown: () => {
				beginShutdown();
				lifecycleScope.dispose();
			}
		},
		argv: [],
		autoQuitMs: cli.autoQuitMs,
		shutdownTimeoutMs: 4000,
		async beforeQuit() {
			beginShutdown();
			await host.stop();
			lifecycleScope.dispose();
		},
		onError(err) {
			logHostError('shell', 'Unhandled runtime error:', err);
		},
		transformError(err) {
			const message = err instanceof Error ? err.message : String(err);
			logHostError('shell', 'Boundary caught render error:', err);
			return { message };
		}
	});
}
