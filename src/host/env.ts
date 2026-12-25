/**
 * Minimal dual-runtime (GJS + Node.js) platform helpers for Layer-1 Host Runtime.
 *
 * ZERO desktop features, ZERO D-Bus daemons, ZERO static `gi://` or `node:*` imports.
 * Every helper degrades cleanly in headless Node unit tests and in GJS bundles.
 */

const SHELL_RUNTIME_KEY = '__SHELL_RUNTIME__';

/**
 * Safely removes a GLib main-loop source ID only if it still exists on the default MainContext,
 * preventing `GLib-CRITICAL: Source ID ... was not found when attempting to remove it` warnings.
 */
export function safeRemoveSource(GLib: any, id: number): void {
	if (!GLib || !Number.isFinite(id) || id <= 0) return;
	try {
		const ctx = GLib.MainContext?.default?.();
		if (typeof ctx?.find_source_by_id === 'function') {
			if (!ctx.find_source_by_id(id)) return;
		}
		if (typeof GLib.Source?.remove === 'function') {
			// sauce-lint-allow core/no-raw-glib-source-remove: Layer-1 Node-safe safeRemoveSource primitive
			GLib.Source.remove(id);
		} else if (typeof GLib.source_remove === 'function') {
			// sauce-lint-allow core/no-raw-glib-source-remove: Layer-1 Node-safe safeRemoveSource primitive
			GLib.source_remove(id);
		}
	} catch {
		// ignore already-removed source
	}
}

/**
 * Safely retrieves a GObject Introspection namespace if running in GJS (or via the
 * shared runtime bridge), returning `null` in Node.js or when the typelib is absent.
 */
export function getHostGI(name: string, version?: string): any | null {
	const g = globalThis as Record<string, any>;

	// Prefer the shared runtime bridge if installed by the host entry point
	const bridgeGetGI = g[SHELL_RUNTIME_KEY]?.gtk?.getGI;
	if (typeof bridgeGetGI === 'function') {
		try {
			const mod = bridgeGetGI(name, version);
			if (mod) return mod;
		} catch {
			// Fall through to global imports.gi
		}
	}

	const importsObj = g.imports;
	if (!importsObj?.gi) {
		return null;
	}

	try {
		if (version && importsObj.gi.versions && !importsObj.gi.versions[name]) {
			importsObj.gi.versions[name] = version;
		}
		return importsObj.gi[name] ?? null;
	} catch {
		return null;
	}
}

/**
 * Safely retrieves a Node.js built-in module without creating a static bundler dependency
 * (so `esbuild` targeting GJS with `platform: 'neutral'` never attempts to bundle `node:*`).
 */
export function getNodeBuiltin<T = any>(specifier: string): T | null {
	const proc = (globalThis as Record<string, any>).process;
	if (typeof proc?.getBuiltinModule === 'function') {
		try {
			return (proc.getBuiltinModule(specifier) as T) ?? null;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Performs an indirect dynamic `import()` that esbuild will not rewrite or fail to resolve
 * statically at bundle time (used for runtime `file://` module/provider loading).
 */
export function dynamicImport(specifier: string): Promise<any> {
	// Variable specifier prevents static bundler resolution while staying valid ESM in GJS & Node.
	const target = String(specifier);
	return import(/* @vite-ignore */ target);
}

/**
 * Reads an environment variable in either GJS (`GLib.getenv`) or Node.js (`process.env`).
 */
export function getEnv(key: string): string | undefined {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.getenv === 'function') {
		try {
			const val = GLib.getenv(key);
			return val === null || val === undefined ? undefined : String(val);
		} catch {
			// Fall through
		}
	}
	const proc = (globalThis as Record<string, any>).process;
	const val = proc?.env?.[key];
	return typeof val === 'string' ? val : undefined;
}

/**
 * Sets an environment variable in either GJS (`GLib.setenv`) or Node.js (`process.env`).
 */
export function setEnv(key: string, value: string, overwrite = true): boolean {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.setenv === 'function') {
		try {
			return Boolean(GLib.setenv(key, value, overwrite));
		} catch {
			return false;
		}
	}
	const proc = (globalThis as Record<string, any>).process;
	if (proc?.env && typeof proc.env === 'object') {
		if (!overwrite && proc.env[key] !== undefined) return false;
		proc.env[key] = String(value);
		return true;
	}
	return false;
}

/**
 * Returns the user's home directory path.
 */
export function getHomeDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_home_dir === 'function') {
		try {
			const dir = GLib.get_home_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('HOME') ?? '/home';
}

/**
 * Returns the XDG user config directory (`$XDG_CONFIG_HOME` or `~/.config`).
 */
export function getUserConfigDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_config_dir === 'function') {
		try {
			const dir = GLib.get_user_config_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_CONFIG_HOME') ?? `${getHomeDir()}/.config`;
}

/**
 * Returns the XDG user data directory (`$XDG_DATA_HOME` or `~/.local/share`).
 */
export function getUserDataDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_data_dir === 'function') {
		try {
			const dir = GLib.get_user_data_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_DATA_HOME') ?? `${getHomeDir()}/.local/share`;
}

/**
 * Returns the XDG user cache directory (`$XDG_CACHE_HOME` or `~/.cache`).
 */
export function getUserCacheDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_cache_dir === 'function') {
		try {
			const dir = GLib.get_user_cache_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_CACHE_HOME') ?? `${getHomeDir()}/.cache`;
}

/** Returns the XDG user state directory (`$XDG_STATE_HOME` or `~/.local/state`). */
export function getUserStateDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_state_dir === 'function') {
		try {
			const dir = GLib.get_user_state_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_STATE_HOME') ?? `${getHomeDir()}/.local/state`;
}

/** Reads and parses a UTF-8 JSON file synchronously, returning `null` on missing or invalid JSON. */
export function readJsonFileSync<T>(filePath: string): T | null {
	const text = readTextFileSync(filePath);
	if (!text) return null;
	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

/** Non-blocking atomic UTF-8 file writer (GJS `Gio.File` or Node `fs/promises`, zero `#gtk` deps). */
export async function writeTextFileAsync(
	filePath: string,
	content: string,
	options: { private?: boolean; cancellable?: any } = {}
): Promise<boolean> {
	const isPrivate = Boolean(options.private);
	const dirMode = isPrivate ? 0o700 : 0o755;
	const fileMode = isPrivate ? 0o600 : 0o644;
	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	if (Gio?.File && GLib) {
		try {
			const dir = GLib.path_get_dirname?.(filePath) ?? filePath.slice(0, filePath.lastIndexOf('/'));
			if (dir) GLib.mkdir_with_parents?.(dir, dirMode);
			if (dir && isPrivate) {
				try {
					Gio.File.new_for_path(dir).set_attribute_uint32?.('unix::mode', 0o700, 0, null);
				} catch {
					// Best-effort permission tightening on filesystems without unix::mode support
				}
			}
			const encoded = new TextEncoder().encode(content);
			const file = Gio.File.new_for_path(filePath);
			const flags = (isPrivate ? (Gio.FileCreateFlags?.PRIVATE ?? 1) : 0) | (Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
			return await new Promise<boolean>((resolve) => {
				const onDone = (f: any, res: any) => {
					try {
						f.replace_contents_finish(res);
						if (isPrivate) {
							try {
								f.set_attribute_uint32?.('unix::mode', 0o600, 0, null);
							} catch {
								// Best-effort permission tightening on filesystems without unix::mode support
							}
						}
						resolve(true);
					} catch {
						resolve(false);
					}
				};
				if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
					file.replace_contents_bytes_async(new GLib.Bytes(encoded), null, false, flags, options.cancellable ?? null, onDone);
				} else if (typeof file.replace_contents_async === 'function') {
					file.replace_contents_async(encoded, null, false, flags, options.cancellable ?? null, onDone);
				} else {
					resolve(false);
				}
			});
		} catch {
			return false;
		}
	}
	const fsPromises = getNodeBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
	if (!fsPromises) return false;
	try {
		const slash = filePath.lastIndexOf('/');
		if (slash > 0) await fsPromises.mkdir(filePath.slice(0, slash), { recursive: true, mode: dirMode });
		await fsPromises.writeFile(filePath, content, { encoding: 'utf8', mode: fileMode });
		if (isPrivate) await fsPromises.chmod(filePath, 0o600).catch(() => {});
		return true;
	} catch {
		return false;
	}
}

/**
 * Returns the XDG user runtime directory (`GLib.get_user_runtime_dir()` or `$XDG_RUNTIME_DIR`).
 */
export function getUserRuntimeDir(): string | undefined {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_runtime_dir === 'function') {
		try {
			const dir = GLib.get_user_runtime_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_RUNTIME_DIR');
}

/**
 * Parses colon-separated module directory overrides from `$SAUCE_MODULES_DIR`
 * and `$SHELL_MODULES_DIR` (with `~` expansion and deduplication, preserving order).
 */
export function getEnvModuleRoots(): string[] {
	const seen = new Set<string>();
	const roots: string[] = [];
	const home = getHomeDir();
	for (const key of ['SAUCE_MODULES_DIR', 'SHELL_MODULES_DIR'] as const) {
		const raw = getEnv(key);
		if (!raw) continue;
		for (const part of raw.split(':')) {
			const trimmed = part.trim();
			if (!trimmed) continue;
			const resolved = normalizePosixPath(expandTilde(trimmed, home));
			if (!resolved || resolved === '.' || seen.has(resolved)) continue;
			seen.add(resolved);
			roots.push(resolved);
		}
	}
	return roots;
}

/**
 * Synchronously reads a UTF-8 text file in GJS or Node.js, returning `null` if missing/unreadable.
 */
export function readTextFileSync(filePath: string): string | null {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.file_get_contents === 'function') {
		try {
			const [ok, bytes] = GLib.file_get_contents(filePath);
			if (!ok || !bytes) return null;
			return new TextDecoder('utf-8').decode(bytes);
		} catch {
			return null;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			return fs.readFileSync(filePath, 'utf8');
		} catch {
			return null;
		}
	}

	return null;
}

/**
 * Synchronously checks whether a filesystem path exists.
 */
export function fileExistsSync(filePath: string): boolean {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.file_test === 'function') {
		try {
			return Boolean(GLib.file_test(filePath, GLib.FileTest.EXISTS));
		} catch {
			return false;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			return fs.existsSync(filePath);
		} catch {
			return false;
		}
	}

	return false;
}

/**
 * Synchronously checks whether a filesystem path exists and is executable.
 */
export function isExecutableSync(filePath: string): boolean {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.file_test === 'function') {
		try {
			return Boolean(
				GLib.file_test(filePath, GLib.FileTest.IS_EXECUTABLE) &&
					!GLib.file_test(filePath, GLib.FileTest.IS_DIR)
			);
		} catch {
			return false;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			const st = fs.statSync(filePath);
			if (st.isDirectory()) return false;
			fs.accessSync(filePath, fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	}

	return false;
}

/**
 * Returns the POSIX permission bits (`mode & 0o777`) for a file/socket, or `null` if unavailable.
 */
export function statModeSync(filePath: string): number | null {
	const Gio = getHostGI('Gio', '2.0');
	if (Gio?.File) {
		try {
			const file = Gio.File.new_for_path(filePath);
			if (!file.query_exists(null)) return null;
			const info = file.query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
			const mode = info.get_attribute_uint32('unix::mode');
			return typeof mode === 'number' ? mode & 0o777 : null;
		} catch {
			return null;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			const st = fs.statSync(filePath);
			return st.mode & 0o777;
		} catch {
			return null;
		}
	}

	return null;
}

/**
 * Searches `$PATH` for an executable binary, returning its absolute path or `null`.
 */
export function findProgramInPathSync(name: string): string | null {
	if (!name) return null;
	if (name.includes('/')) {
		return isExecutableSync(name) ? name : null;
	}

	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.find_program_in_path === 'function') {
		try {
			const found = GLib.find_program_in_path(name);
			return found ? String(found) : null;
		} catch {
			// Fall through
		}
	}

	const pathEnv = getEnv('PATH') ?? '';
	for (const dir of pathEnv.split(':')) {
		if (!dir) continue;
		const candidate = `${dir.replace(/\/+$/, '')}/${name}`;
		if (isExecutableSync(candidate)) return candidate;
	}
	return null;
}

/**
 * Expands a leading `~` or `~/` using `homeDir`.
 */
export function expandTilde(input: string, homeDir = getHomeDir()): string {
	if (!input) return input;
	if (input === '~') return homeDir;
	if (input.startsWith('~/')) return `${homeDir.replace(/\/+$/, '')}/${input.slice(2)}`;
	return input;
}

/**
 * Normalizes POSIX path segments (resolving `.` and `..` without touching the filesystem).
 */
export function normalizePosixPath(input: string): string {
	const isAbs = input.startsWith('/');
	const parts = input.split('/');
	const stack: string[] = [];
	for (const part of parts) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (stack.length > 0 && stack[stack.length - 1] !== '..') {
				stack.pop();
			} else if (!isAbs) {
				stack.push('..');
			}
		} else {
			stack.push(part);
		}
	}
	const joined = stack.join('/');
	return isAbs ? `/${joined}` : joined || '.';
}

/**
 * Resolves `target` relative to `baseFile` (with `~` expansion).
 */
export function resolveRelativePath(
	baseFile: string,
	target: string,
	homeDir = getHomeDir()
): string {
	const expanded = expandTilde(target, homeDir);
	if (expanded.startsWith('/')) return normalizePosixPath(expanded);
	const slash = baseFile.lastIndexOf('/');
	const dir = slash >= 0 ? baseFile.slice(0, slash) : '.';
	return normalizePosixPath(`${dir}/${expanded}`);
}

/**
 * Converts a local filesystem path into a `file://` URL suitable for ESM dynamic `import()`.
 */
export function toFileUrl(filePath: string): string {
	if (filePath.startsWith('file://')) return filePath;
	const normalized = normalizePosixPath(filePath);
	const encoded = normalized
		.split('/')
		.map((seg) => encodeURIComponent(seg))
		.join('/');
	return normalized.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/**
 * Unrefs a Node.js `Timeout` handle so long idle timers do not keep Node processes alive.
 *
 * In GJS, `setTimeout()` returns a `GLib.Source` boxed wrapper whose `.unref()` invokes
 * C `g_source_unref()` prematurely while the boxed wrapper still owns a reference, causing
 * a double-unref `SIGSEGV` on the next SpiderMonkey GC sweep.
 */
export function unrefNodeTimer(timer: unknown): void {
	if (!timer || typeof timer !== 'object') return;
	const g = globalThis as { imports?: { gi?: unknown }; process?: { versions?: { node?: string } } };
	if (g.imports?.gi || typeof g.process?.versions?.node !== 'string') return;
	const nodeTimer = timer as { hasRef?: unknown; unref?: unknown };
	if (typeof nodeTimer.hasRef === 'function' && typeof nodeTimer.unref === 'function') {
		(nodeTimer.unref as () => void)();
	}
}

export type HostPathEventKind =
	| 'changed'
	| 'changes-done'
	| 'created'
	| 'deleted'
	| 'renamed'
	| 'moved-in'
	| 'moved-out';

export interface HostPathChangeEvent {
	readonly event: HostPathEventKind;
	readonly path: string;
	readonly otherPath: string;
	readonly basename: string;
	readonly otherBasename: string;
}

export interface WatchHostPathOptions {
	/** Whether to monitor a single file (`monitor_file`) or a directory (`monitor_directory`, default `'dir'`). */
	readonly kind?: 'file' | 'dir';
	/** Optional trailing debounce delay in milliseconds (default `0` for immediate delivery). */
	readonly debounceMs?: number;
	/** Optional subset of normalized monitor events to accept (defaults to all change/create/delete/move events). */
	readonly events?: readonly HostPathEventKind[];
	/** Optional predicate evaluated immediately on raw events before debouncing/invoking `onChange`. */
	readonly filter?: (ev: HostPathChangeEvent) => boolean;
	/** When `kind === 'dir'` and `true`, creates missing directory parents (`0o755`) before watching. */
	readonly createDir?: boolean;
}

/**
 * Watches a filesystem file or directory via `Gio.File.monitor_file`/`monitor_directory` with
 * optional trailing debounce (`GLib.timeout_add` or `setTimeout`). Returns a disposer or `null`
 * when GI monitoring is unavailable or the target directory does not exist.
 */
export function watchHostPath(
	targetPath: string,
	onChange: (ev: HostPathChangeEvent) => void,
	options: WatchHostPathOptions = {}
): (() => void) | null {
	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	if (!Gio?.File || !targetPath) return null;

	const kind = options.kind ?? 'dir';
	const debounceMs =
		typeof options.debounceMs === 'number' && options.debounceMs > 0 ? options.debounceMs : 0;
	const allowedEvents = options.events ? new Set<HostPathEventKind>(options.events) : null;

	try {
		if (kind === 'dir' && options.createDir && GLib?.mkdir_with_parents) {
			GLib.mkdir_with_parents(targetPath, 0o755);
		}
		const target = Gio.File.new_for_path(targetPath);
		if (kind === 'dir' && !target.query_exists(null)) return null;

		const flags = Gio.FileMonitorFlags?.NONE ?? 0;
		const monitor =
			kind === 'file'
				? target.monitor_file?.(flags, null)
				: target.monitor_directory?.(flags, null);
		if (!monitor || typeof monitor.connect !== 'function') return null;

		const EV = Gio.FileMonitorEvent;
		const mapEvent = (eventType: number): HostPathEventKind | null => {
			if (eventType === EV?.CHANGED) return 'changed';
			if (eventType === EV?.CHANGES_DONE_HINT) return 'changes-done';
			if (eventType === EV?.CREATED) return 'created';
			if (eventType === EV?.DELETED) return 'deleted';
			if (eventType === EV?.RENAMED) return 'renamed';
			if (eventType === EV?.MOVED_IN) return 'moved-in';
			if (eventType === EV?.MOVED_OUT) return 'moved-out';
			return null;
		};

		let disposed = false;
		let timerId: number | ReturnType<typeof setTimeout> | null = null;
		let timerIsGlib = false;

		const clearTimer = () => {
			if (timerId === null) return;
			if (timerIsGlib) {
				safeRemoveSource(GLib, timerId as number);
			} else {
				clearTimeout(timerId as ReturnType<typeof setTimeout>);
			}
			timerId = null;
			timerIsGlib = false;
		};

		const schedule = (ev: HostPathChangeEvent) => {
			clearTimer();
			if (GLib && typeof GLib.timeout_add === 'function') {
				timerIsGlib = true;
				// sauce-lint-allow core/no-raw-glib-timers: file-monitor debounce timer tracked in timerId and cleared in clearTimer() on dispose
				timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, debounceMs, () => {
					timerId = null;
					timerIsGlib = false;
					if (!disposed) onChange(ev);
					return GLib.SOURCE_REMOVE ?? false;
				});
				return;
			}
			timerIsGlib = false;
			// sauce-lint-allow core/no-raw-js-timers: Node file-monitor debounce timer tracked in timerId and cleared in clearTimer() on dispose
			const t = setTimeout(() => {
				timerId = null;
				if (!disposed) onChange(ev);
			}, debounceMs);
			unrefNodeTimer(t);
			timerId = t;
		};

		const sigId = monitor.connect(
			'changed',
			(_mon: any, file: any, otherFile: any, eventType: number) => {
				if (disposed) return;
				const event = mapEvent(eventType);
				if (!event || (allowedEvents && !allowedEvents.has(event))) return;

				const ev: HostPathChangeEvent = {
					event,
					path: String(file?.get_path?.() ?? ''),
					otherPath: String(otherFile?.get_path?.() ?? ''),
					basename: String(file?.get_basename?.() ?? ''),
					otherBasename: String(otherFile?.get_basename?.() ?? '')
				};
				if (options.filter && !options.filter(ev)) return;

				if (debounceMs > 0) {
					schedule(ev);
				} else {
					onChange(ev);
				}
			}
		);

		return () => {
			if (disposed) return;
			disposed = true;
			clearTimer();
			try {
				if (sigId) monitor.disconnect(sigId);
				monitor.cancel();
			} catch {
				// Ignore disposal races
			}
		};
	} catch {
		return null;
	}
}

/**
 * Structured host logger helpers for Layer-1 (`src/host`).
 *
 * Routes errors through GJS `globalThis.logError` when available (preserving GError
 * stack traces in journald) and falls back cleanly to `console.*` in Node.js / test runs.
 */
export function logHostError(tag: string, message: string, err?: unknown): void {
	const prefix = tag ? `[${tag}] ${message}` : message;
	const g = globalThis as Record<string, unknown>;
	if (err !== undefined && typeof g.logError === 'function') {
		try {
			(g.logError as (error: unknown, msg: string) => void)(err, prefix);
			return;
		} catch {
			// Fall back to console.error if logError rejects the payload
		}
	}
	if (err !== undefined) {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.error(prefix, err);
	} else {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.error(prefix);
	}
}

export function logHostWarn(tag: string, message: string, detail?: unknown): void {
	const prefix = tag ? `[${tag}] ${message}` : message;
	if (detail !== undefined) {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.warn(prefix, detail);
	} else {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.warn(prefix);
	}
}

export function logHostInfo(tag: string, message: string, ...args: unknown[]): void {
	const prefix = tag ? `[${tag}] ${message}` : message;
	if (args.length > 0) {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.log(prefix, ...args);
	} else {
		// sauce-lint-allow core/no-console-or-print: Layer-1 structured host logger sink
		console.log(prefix);
	}
}
