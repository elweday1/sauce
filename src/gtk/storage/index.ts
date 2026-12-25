/**
 * Reactive Persistent Storage for Desktop Apps & Shells (`svelte-gjs/storage`).
 *
 * - `JsonStore<T>`: Svelte 5 `createSubscriber`-backed reactive JSON store with atomic
 *   temp-file-and-rename writes, schema versioning + migrations, debounced disk flush,
 *   and live `Gio.FileMonitor` external sync.
 * - `KeyringStore`: Async `libsecret` (`Secret-1`) secret storage with graceful fallback.
 * - `SchemaStore<T>`: Typed multi-key wrapper over `Gio.Settings`.
 * - XDG path helpers: `getConfigDir`, `getDataDir`, `getStateDir`, `getCacheDir`.
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import { logGtkWarn } from '../runtime/log.js';
import { SignalScope } from '../runtime/signal-scope.js';
import { GioSetting, type GioSettingKind } from '../reactivity/desktop.js';

export interface StorageFsAdapter {
	readText(path: string): string | null;
	writeAtomic(path: string, text: string): boolean;
	/** Optional non-blocking atomic write (e.g. `Gio.File.replace_contents_async`). */
	writeAtomicAsync?(path: string, text: string, cancellable?: any): Promise<boolean>;
	watch?(path: string, onChange: () => void): () => void;
}

export interface JsonStoreOptions<T> {
	/** Absolute file path for persistence (e.g. `${getConfigDir('my-app')}/settings.json`). */
	path: string;
	/** Default value used when the file does not exist or cannot be parsed. */
	defaults: T;
	/** Schema version (default `1`). Triggers `migrate` when stored `$version < version`. */
	version?: number;
	/** Migration hook converting older persisted payloads to the current schema `T`. */
	migrate?: (oldData: any, fromVersion: number) => T;
	/** Debounce delay in ms before flushing writes to disk (default `0` = immediate atomic write). */
	debounceMs?: number;
	/** Watch the file externally via `Gio.FileMonitor` and reactively reload on edits (default `false`). */
	watch?: boolean;
	/** Optional custom filesystem adapter (useful for testing or in-memory backends). */
	fs?: StorageFsAdapter;
}

function resolveEnv(key: string): string {
	const GLib = getGI('GLib', '2.0');
	const fromGlib = GLib?.getenv?.(key);
	if (fromGlib) return String(fromGlib);
	if (typeof process !== 'undefined' && process.env?.[key]) return process.env[key]!;
	return '';
}

function getHome(): string {
	const GLib = getGI('GLib', '2.0');
	return GLib?.get_home_dir?.() || resolveEnv('HOME') || '/tmp';
}

export function getConfigDir(appName: string): string {
	const GLib = getGI('GLib', '2.0');
	const base = GLib?.get_user_config_dir?.() || resolveEnv('XDG_CONFIG_HOME') || `${getHome()}/.config`;
	return `${base}/${appName}`;
}

export function getDataDir(appName: string): string {
	const GLib = getGI('GLib', '2.0');
	const base = GLib?.get_user_data_dir?.() || resolveEnv('XDG_DATA_HOME') || `${getHome()}/.local/share`;
	return `${base}/${appName}`;
}

export function getStateDir(appName: string): string {
	const GLib = getGI('GLib', '2.0');
	const base = GLib?.get_user_state_dir?.() || resolveEnv('XDG_STATE_HOME') || `${getHome()}/.local/state`;
	return `${base}/${appName}`;
}

export function getCacheDir(appName: string): string {
	const GLib = getGI('GLib', '2.0');
	const base = GLib?.get_user_cache_dir?.() || resolveEnv('XDG_CACHE_HOME') || `${getHome()}/.cache`;
	return `${base}/${appName}`;
}

function ensurePrivateParentDir(GLib: any, Gio: any, filePath: string): void {
	const slash = filePath.lastIndexOf('/');
	if (slash <= 0) return;
	const parentDir = filePath.slice(0, slash);
	GLib?.mkdir_with_parents?.(parentDir, 0o700);
	const home = getHome();
	if (
		parentDir !== '/' &&
		parentDir !== '/tmp' &&
		parentDir !== '/var/tmp' &&
		parentDir !== home &&
		Gio?.File
	) {
		try {
			const dirFile = Gio.File.new_for_path(parentDir);
			dirFile.set_attribute_uint32?.(
				'unix::mode',
				0o700,
				Gio.FileQueryInfoFlags?.NONE ?? 0,
				null
			);
		} catch {
			// ignore on filesystems without unix::mode
		}
	}
}

function enforcePrivateFileMode(Gio: any, file: any): void {
	try {
		file?.set_attribute_uint32?.(
			'unix::mode',
			0o600,
			Gio?.FileQueryInfoFlags?.NONE ?? 0,
			null
		);
	} catch {
		// ignore on filesystems without unix::mode
	}
}

function createGioFsAdapter(): StorageFsAdapter {
	return {
		readText(filePath: string): string | null {
			const GLib = getGI('GLib', '2.0');
			if (!GLib?.file_get_contents) return null;
			try {
				const [ok, bytes] = GLib.file_get_contents(filePath);
				if (!ok || !bytes) return null;
				return new TextDecoder('utf-8').decode(bytes);
			} catch {
				return null;
			}
		},

		writeAtomic(filePath: string, text: string): boolean {
			const GLib = getGI('GLib', '2.0');
			const Gio = getGI('Gio', '2.0');
			if (!GLib) return false;
			try {
				ensurePrivateParentDir(GLib, Gio, filePath);
				const encoded = new TextEncoder().encode(text);
				if (Gio?.File) {
					const dst = Gio.File.new_for_path(filePath);
					const flags =
						(Gio.FileCreateFlags?.PRIVATE ?? 1) |
						(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
					if (typeof dst.replace_contents === 'function') {
						// sauce-lint-allow core/no-sync-io-or-subprocess: synchronous StorageFsAdapter.writeAtomic API (async callers use writeAtomicAsync)
						dst.replace_contents(encoded, null, false, flags, null);
						enforcePrivateFileMode(Gio, dst);
						return true;
					}
					const tmpPath = `${filePath}.tmp.${Math.random().toString(36).slice(2, 8)}`;
					GLib.file_set_contents(tmpPath, encoded);
					const src = Gio.File.new_for_path(tmpPath);
					enforcePrivateFileMode(Gio, src);
					src.move(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
					enforcePrivateFileMode(Gio, dst);
					return true;
				}
				GLib.file_set_contents(filePath, encoded);
				return true;
			} catch {
				return false;
			}
		},

		writeAtomicAsync(filePath: string, text: string, cancellable: any = null): Promise<boolean> {
			const GLib = getGI('GLib', '2.0');
			const Gio = getGI('Gio', '2.0');
			if (!GLib || !Gio?.File) {
				return Promise.resolve(this.writeAtomic(filePath, text));
			}
			try {
				ensurePrivateParentDir(GLib, Gio, filePath);
				const encoded = new TextEncoder().encode(text);
				const file = Gio.File.new_for_path(filePath);
				const flags =
					(Gio.FileCreateFlags?.PRIVATE ?? 1) |
					(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);

				return new Promise<boolean>((resolve) => {
					const onDone = (f: any, res: any) => {
						try {
							f.replace_contents_finish(res);
							enforcePrivateFileMode(Gio, f);
							resolve(true);
						} catch {
							resolve(false);
						}
					};

					try {
						if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
							file.replace_contents_bytes_async(
								new GLib.Bytes(encoded),
								null,
								false,
								flags,
								cancellable,
								onDone
							);
						} else if (typeof file.replace_contents_async === 'function') {
							file.replace_contents_async(
								encoded,
								null,
								false,
								flags,
								cancellable,
								onDone
							);
						} else {
							resolve(this.writeAtomic(filePath, text));
						}
					} catch {
						resolve(false);
					}
				});
			} catch {
				return Promise.resolve(false);
			}
		},

		watch(filePath: string, onChange: () => void): () => void {
			const Gio = getGI('Gio', '2.0');
			if (!Gio?.File) return () => {};
			try {
				const file = Gio.File.new_for_path(filePath);
				const monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
				const id = monitor.connect('changed', (_m: any, _f: any, _o: any, ev: number) => {
					if (
						ev === Gio.FileMonitorEvent.CHANGED ||
						ev === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
						ev === Gio.FileMonitorEvent.CREATED ||
						ev === Gio.FileMonitorEvent.RENAMED
					) {
						onChange();
					}
				});
				return () => {
					try {
						monitor.disconnect(id);
						monitor.cancel();
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};
}

/**
 * Non-blocking atomic write of a versioned `JsonStore` envelope (`{ $version, data }`)
 * with `0600` private permissions (`Gio.File.replace_contents_async`). Never blocks the GTK main thread.
 */
export function writeJsonAtomicAsync<T = unknown>(
	filePath: string,
	value: T,
	version = 1,
	cancellable: any = null
): Promise<boolean> {
	const fsAdapter = createGioFsAdapter();
	const text = JSON.stringify({ $version: version, data: value }, null, 2) + '\n';
	if (fsAdapter.writeAtomicAsync) {
		return fsAdapter.writeAtomicAsync(filePath, text, cancellable).catch(() => false);
	}
	return Promise.resolve(fsAdapter.writeAtomic(filePath, text));
}

function deepClone<T>(val: T): T {
	if (val === null || typeof val !== 'object') return val;
	try {
		return structuredClone(val);
	} catch {
		return JSON.parse(JSON.stringify(val));
	}
}

function mergeDefaults<T>(defaults: T, loaded: any): T {
	if (
		defaults !== null &&
		typeof defaults === 'object' &&
		!Array.isArray(defaults) &&
		loaded !== null &&
		typeof loaded === 'object' &&
		!Array.isArray(loaded)
	) {
		return { ...deepClone(defaults), ...loaded };
	}
	return loaded as T;
}

/**
 * Reactive persistent JSON store with atomic writes, versioned migrations, debounced flush,
 * and optional live file watching.
 */
export class JsonStore<T> {
	readonly path: string;
	readonly version: number;

	private _defaults: T;
	private _migrate?: (oldData: any, fromVersion: number) => T;
	private _debounceMs: number;
	private _fs: StorageFsAdapter;
	private _value: T;
	private _dirty = false;
	private _writing = false;
	private _pendingWriteText: string | null = null;
	private _activeWritePromise: Promise<boolean> | null = null;
	private _writeCancellable: any = null;
	private _timerScope = new SignalScope();
	private _flushTimer: (() => void) | null = null;
	private _notify: (() => void) | null = null;
	private _subscribe: () => void;
	private _unwatch: (() => void) | null = null;
	private _lastWrittenJson = '';

	constructor(options: JsonStoreOptions<T>) {
		this.path = options.path;
		this.version = options.version ?? 1;
		this._defaults = deepClone(options.defaults);
		this._migrate = options.migrate;
		this._fs = options.fs ?? createGioFsAdapter();
		const defaultDebounce = this._fs.writeAtomicAsync ? 100 : 0;
		this._debounceMs = Math.max(0, options.debounceMs ?? defaultDebounce);
		this._value = this._loadFromDisk();

		this._subscribe = createSubscriber((update) => {
			this._notify = update;
			if (options.watch && !this._unwatch && this._fs.watch) {
				this._unwatch = this._fs.watch(this.path, () => {
					this.reload();
				});
			}
			return () => {
				this._notify = null;
				if (this._unwatch) {
					this._unwatch();
					this._unwatch = null;
				}
			};
		});
	}

	private _quarantineCorruptFile(raw: string, err: unknown): void {
		const backupPath = `${this.path}.corrupt`;
		try {
			logGtkWarn(
				'svelte-gjs/storage',
				`Corrupt JSON in "${this.path}"; preserving backup at "${backupPath}" before resetting to defaults:`,
				err
			);
			if (this._fs.writeAtomicAsync) {
				void this._fs.writeAtomicAsync(backupPath, raw).catch(() => {});
			} else {
				this._fs.writeAtomic(backupPath, raw);
			}
		} catch {
			// Best-effort quarantine — never throw while recovering corrupt state
		}
	}

	private _parseRaw(raw: string): T {
		try {
			const parsed = JSON.parse(raw);
			const hasEnvelope =
				parsed &&
				typeof parsed === 'object' &&
				typeof parsed.$version === 'number' &&
				'data' in parsed;

			const storedVersion = hasEnvelope ? parsed.$version : 0;
			let payload = hasEnvelope ? parsed.data : parsed;

			if (storedVersion < this.version && this._migrate) {
				payload = this._migrate(payload, storedVersion);
				const merged = mergeDefaults(this._defaults, payload);
				this._persistAsync(merged);
				return merged;
			}

			return mergeDefaults(this._defaults, payload);
		} catch (err) {
			this._quarantineCorruptFile(raw, err);
			return deepClone(this._defaults);
		}
	}

	private _loadFromDisk(): T {
		const raw = this._fs.readText(this.path);
		if (!raw) return deepClone(this._defaults);
		return this._parseRaw(raw);
	}

	private _serialize(val: T): string {
		return JSON.stringify({ $version: this.version, data: val }, null, 2) + '\n';
	}

	private _persistNow(val: T): boolean {
		const text = this._serialize(val);
		this._lastWrittenJson = text;
		this._pendingWriteText = null;
		this._dirty = false;
		return this._fs.writeAtomic(this.path, text);
	}

	private _persistAsync(val: T): Promise<boolean> {
		const text = this._serialize(val);
		this._lastWrittenJson = text;

		if (!this._fs.writeAtomicAsync) {
			this._dirty = false;
			return Promise.resolve(this._fs.writeAtomic(this.path, text));
		}

		if (this._writing) {
			this._pendingWriteText = text;
			return this._activeWritePromise ?? Promise.resolve(true);
		}

		const runWrite = (payload: string): Promise<boolean> => {
			this._writing = true;
			const Gio = getGI('Gio', '2.0');
			const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
			this._writeCancellable = cancellable;

			return this._fs
				.writeAtomicAsync!(this.path, payload, cancellable)
				.catch(() => false)
				.then((ok) => {
					if (this._writeCancellable === cancellable) {
						this._writeCancellable = null;
					}
					if (this._pendingWriteText !== null) {
						const nextPayload = this._pendingWriteText;
						this._pendingWriteText = null;
						return runWrite(nextPayload);
					}
					this._writing = false;
					this._activeWritePromise = null;
					if (this._flushTimer === null) {
						this._dirty = false;
					}
					return ok;
				});
		};

		this._activeWritePromise = runWrite(text);
		return this._activeWritePromise;
	}

	private _schedulePersist(): void {
		this._dirty = true;
		if (this._flushTimer !== null) {
			this._flushTimer();
			this._flushTimer = null;
		}
		if (this._debounceMs <= 0) {
			void this._persistAsync(this._value);
		} else {
			this._flushTimer = this._timerScope.timeout(this._debounceMs, () => {
				this._flushTimer = null;
				void this._persistAsync(this._value);
			});
		}
	}

	get current(): T {
		this._subscribe();
		return this._value;
	}

	get dirty(): boolean {
		return this._dirty;
	}

	set(next: T): void {
		this._value = next;
		this._notify?.();
		this._schedulePersist();
	}

	update(updater: (prev: T) => T): void {
		this.set(updater(this._value));
	}

	patch(partial: T extends Record<string, any> ? Partial<T> : never): void {
		if (this._value !== null && typeof this._value === 'object' && !Array.isArray(this._value)) {
			this.set({ ...(this._value as any), ...(partial as any) });
		}
	}

	reset(): void {
		this.set(deepClone(this._defaults));
	}

	reload(): boolean {
		const raw = this._fs.readText(this.path);
		if (!raw || raw === this._lastWrittenJson) return false;
		this._lastWrittenJson = raw;
		this._value = this._parseRaw(raw);
		this._notify?.();
		return true;
	}

	flush(): boolean {
		if (this._flushTimer !== null) {
			this._flushTimer();
			this._flushTimer = null;
		}
		try {
			this._writeCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this._writeCancellable = null;
		return this._persistNow(this._value);
	}

	flushAsync(): Promise<boolean> {
		if (this._flushTimer !== null) {
			this._flushTimer();
			this._flushTimer = null;
		}
		return this._persistAsync(this._value);
	}

	destroy(): void {
		if (this._dirty || this._writing || this._pendingWriteText !== null) {
			this.flush();
		}
		if (this._flushTimer !== null) {
			this._flushTimer();
			this._flushTimer = null;
		}
		this._timerScope.dispose();
		if (this._unwatch) {
			this._unwatch();
			this._unwatch = null;
		}
		this._notify = null;
	}
}

export interface KeyringStoreOptions {
	/** Application namespace stored as a Secret schema attribute (e.g. `'dev.myapp'`). */
	namespace: string;
}

/**
 * Async secret storage backed by `libsecret` (`Secret-1` / Freedesktop Secret Service) with an
 * automatic in-memory fallback ONLY when `Secret-1` is unavailable (never retains plaintext
 * secrets in JS memory when native libsecret is active).
 */
export class KeyringStore {
	readonly namespace: string;
	private _memory = new Map<string, string>();
	private _schema: any = null;

	constructor(options: KeyringStoreOptions) {
		this.namespace = options.namespace;
	}

	private _getSecretLib(): { Secret: any; schema: any } | null {
		const Secret = getGI('Secret', '1');
		if (!Secret?.Schema) return null;
		if (!this._schema) {
			this._schema = Secret.Schema.new(
				`${this.namespace}.credentials`,
				Secret.SchemaFlags?.NONE ?? 0,
				{
					namespace: Secret.SchemaAttributeType.STRING,
					key: Secret.SchemaAttributeType.STRING
				}
			);
		}
		return { Secret, schema: this._schema };
	}

	get isNativeKeyringAvailable(): boolean {
		return this._getSecretLib() !== null;
	}

	async set(key: string, secret: string, label?: string): Promise<void> {
		const ctx = this._getSecretLib();
		if (!ctx) {
			this._memory.set(key, secret);
			return;
		}
		// Never mirror secrets in JS heap when native Secret-1 is available
		this._memory.delete(key);

		await new Promise<void>((resolve, reject) => {
			ctx.Secret.password_store(
				ctx.schema,
				{ namespace: this.namespace, key },
				ctx.Secret.COLLECTION_DEFAULT,
				label ?? `${this.namespace}:${key}`,
				secret,
				null,
				(_src: any, res: any) => {
					try {
						ctx.Secret.password_store_finish(res);
						resolve();
					} catch (err) {
						reject(err);
					}
				}
			);
		});
	}

	async get(key: string): Promise<string | null> {
		const ctx = this._getSecretLib();
		if (!ctx) return this._memory.get(key) ?? null;

		return new Promise<string | null>((resolve, reject) => {
			ctx.Secret.password_lookup(
				ctx.schema,
				{ namespace: this.namespace, key },
				null,
				(_src: any, res: any) => {
					try {
						const val = ctx.Secret.password_lookup_finish(res);
						resolve(val !== null && val !== undefined ? String(val) : null);
					} catch (err) {
						reject(err);
					}
				}
			);
		});
	}

	async remove(key: string): Promise<boolean> {
		const ctx = this._getSecretLib();
		if (!ctx) return this._memory.delete(key);
		this._memory.delete(key);

		return new Promise<boolean>((resolve, reject) => {
			ctx.Secret.password_clear(
				ctx.schema,
				{ namespace: this.namespace, key },
				null,
				(_src: any, res: any) => {
					try {
						resolve(Boolean(ctx.Secret.password_clear_finish(res)));
					} catch (err) {
						reject(err);
					}
				}
			);
		});
	}
}

export type SchemaKeyDef<T = any> = {
	kind: GioSettingKind;
	default: T;
};

export type SchemaStoreFields<TSpec extends Record<string, SchemaKeyDef>> = {
	[K in keyof TSpec]: GioSetting<TSpec[K]['default']>;
};

/**
 * Creates a typed bundle of reactive `GioSetting` handles for a single GSettings schema ID.
 */
export function createSchemaStore<TSpec extends Record<string, SchemaKeyDef>>(
	schemaId: string,
	spec: TSpec
): SchemaStoreFields<TSpec> {
	const out = {} as Record<string, GioSetting<any>>;
	for (const [key, def] of Object.entries(spec)) {
		out[key] = new GioSetting(schemaId, key, def.kind, def.default);
	}
	return out as SchemaStoreFields<TSpec>;
}
