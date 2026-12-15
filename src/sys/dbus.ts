import {
	buildInterfaceXml,
	callDbusMethod,
	createDbusProxy,
	exportDbusService,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	getGI,
	isGjsEnvironment,
	packVariant,
	setDbusProperty,
	unpackVariant,
	watchDbusName,
	watchObjectManager as gtkWatchObjectManager,
	type DbusArgSpec,
	type DbusBusKind,
	type DbusCallOptions,
	type DbusInterfaceSpec,
	type DbusMethodSpec,
	type DbusPropertySpec,
	type DbusProxy,
	type DbusSignalSpec,
	type DbusTarget as GtkDbusTarget,
	type ExportedDbusService,
	type ManagedInterfacesMap,
	type ManagedObjectsMap,
	type ObjectManagerHandlers,
	type WatchDbusNameCallbacks
} from '#gtk';
import { bindAbortToCancellable } from './abort.ts';
import type { Unsubscribe } from './types.ts';

export type DbusBus = DbusBusKind;

/** Phantom-typed D-Bus type codec carrying GLib signature without exposing `GLib.Variant`. */
export interface DbusCodec<T> {
	readonly sig: string;
	readonly _type?: T;
}

export const t = {
	str: { sig: 's' } as DbusCodec<string>,
	bool: { sig: 'b' } as DbusCodec<boolean>,
	byte: { sig: 'y' } as DbusCodec<number>,
	i16: { sig: 'n' } as DbusCodec<number>,
	u16: { sig: 'q' } as DbusCodec<number>,
	i32: { sig: 'i' } as DbusCodec<number>,
	u32: { sig: 'u' } as DbusCodec<number>,
	i64: { sig: 'x' } as DbusCodec<bigint | number>,
	u64: { sig: 't' } as DbusCodec<bigint | number>,
	f64: { sig: 'd' } as DbusCodec<number>,
	objPath: { sig: 'o' } as DbusCodec<string>,
	bytes: { sig: 'ay' } as DbusCodec<Uint8Array>,
	variant: { sig: 'v' } as DbusCodec<unknown>,
	array: <T>(item: DbusCodec<T>): DbusCodec<T[]> => ({ sig: `a${item.sig}` }),
	dict: <V>(val: DbusCodec<V>): DbusCodec<Record<string, V>> => ({ sig: `a{s${val.sig}}` }),
	struct: <F extends readonly DbusCodec<any>[]>(
		...fields: F
	): DbusCodec<{ -readonly [K in keyof F]: F[K] extends DbusCodec<infer U> ? U : never }> => ({
		sig: `(${fields.map((f) => f.sig).join('')})`
	})
} as const;

export interface DbusMethodSchema {
	readonly args?: readonly DbusCodec<any>[];
	readonly returns?: readonly DbusCodec<any>[];
}

export interface DbusPropertySchema {
	readonly type: DbusCodec<any>;
	readonly writable?: boolean;
}

export interface DbusInterfaceSchema {
	readonly methods?: Record<string, DbusMethodSchema>;
	readonly properties?: Record<string, DbusPropertySchema>;
	readonly signals?: Record<string, readonly DbusCodec<any>[]>;
}

type CodecTuple<T extends readonly DbusCodec<any>[]> = {
	-readonly [K in keyof T]: T[K] extends DbusCodec<infer U> ? U : never;
};

type MethodArgs<M extends DbusMethodSchema> = M['args'] extends readonly DbusCodec<any>[]
	? CodecTuple<M['args']>
	: [];

type MethodReturn<M extends DbusMethodSchema> = M['returns'] extends readonly []
	? void
	: M['returns'] extends readonly [DbusCodec<infer One>]
		? One
		: M['returns'] extends readonly DbusCodec<any>[]
			? CodecTuple<M['returns']>
			: unknown;

type PropValue<P extends DbusPropertySchema> = P['type'] extends DbusCodec<infer V> ? V : unknown;

export interface DbusTarget {
	bus?: DbusBus;
	name: string;
	path: string;
	iface: string;
}

export interface DbusClient<S extends DbusInterfaceSchema = DbusInterfaceSchema> {
	call<M extends keyof NonNullable<S['methods']> & string>(
		method: M,
		...args: MethodArgs<NonNullable<S['methods']>[M]>
	): Promise<MethodReturn<NonNullable<S['methods']>[M]>>;
	getProp<P extends keyof NonNullable<S['properties']> & string>(
		prop: P,
		signal?: AbortSignal
	): Promise<PropValue<NonNullable<S['properties']>[P]>>;
	setProp<P extends keyof NonNullable<S['properties']> & string>(
		prop: P,
		value: PropValue<NonNullable<S['properties']>[P]>,
		signal?: AbortSignal
	): Promise<void>;
	getAllProps(signal?: AbortSignal): Promise<Record<string, unknown>>;
	watchProps(cb: (changed: Record<string, unknown>, invalidated: string[]) => void): Unsubscribe;
	watchSignal<K extends keyof NonNullable<S['signals']> & string>(
		signalName: K,
		cb: (...args: CodecTuple<NonNullable<S['signals']>[K]>) => void
	): Unsubscribe;
	dispose(): void;
}

export interface DbusExportOptions<S extends DbusInterfaceSchema = DbusInterfaceSchema> {
	bus?: DbusBus;
	ownName?: string;
	replace?: boolean;
	path: string;
	iface: string;
	schema: S;
	implementation: Record<string, any>;
	onNameAcquired?: (name: string) => void;
	onNameLost?: (name: string) => void;
}

export interface DbusExportHandle<S extends DbusInterfaceSchema = DbusInterfaceSchema> {
	emit<K extends keyof NonNullable<S['signals']> & string>(
		signalName: K,
		...args: CodecTuple<NonNullable<S['signals']>[K]>
	): void;
	propsChanged(changed: Record<string, { type: DbusCodec<any>; value: unknown }>, invalidated?: string[]): void;
	dispose(): void;
}

export interface DbusAdapter {
	createClient<S extends DbusInterfaceSchema>(target: DbusTarget, schema?: S): DbusClient<S>;
	call<T = unknown>(
		target: DbusTarget,
		method: string,
		args?: readonly unknown[],
		codecs?: readonly DbusCodec<any>[],
		signal?: AbortSignal
	): Promise<T>;
	getProp<T = unknown>(target: DbusTarget, property: string, signal?: AbortSignal): Promise<T>;
	setProp(
		target: DbusTarget,
		property: string,
		codec: DbusCodec<any>,
		value: unknown,
		signal?: AbortSignal
	): Promise<void>;
	getAllProps(target: DbusTarget, signal?: AbortSignal): Promise<Record<string, unknown>>;
	watchName(
		bus: DbusBus,
		name: string,
		cb: { onAppear?: (owner: string) => void; onVanish?: () => void }
	): Unsubscribe;
	watchObjectManager(
		bus: DbusBus,
		busName: string,
		objectPath: string,
		handlers: ObjectManagerHandlers
	): Unsubscribe;
	exportService<S extends DbusInterfaceSchema>(opts: DbusExportOptions<S>): DbusExportHandle<S>;
}

function schemaToGtkSpec(ifaceName: string, schema: DbusInterfaceSchema): DbusInterfaceSpec {
	const toArgs = (codecs: readonly DbusCodec<any>[] | undefined, dir?: 'in' | 'out'): DbusArgSpec[] =>
		(codecs ?? []).map((c, idx) => ({
			name: `arg${idx}`,
			type: c.sig,
			...(dir ? { direction: dir } : {})
		}));

	const methods: DbusMethodSpec[] = Object.entries(schema.methods ?? {}).map(([mName, mDef]) => ({
		name: mName,
		args: [...toArgs(mDef.args, 'in'), ...toArgs(mDef.returns, 'out')]
	}));

	const properties: DbusPropertySpec[] = Object.entries(schema.properties ?? {}).map(([pName, pDef]) => ({
		name: pName,
		type: pDef.type.sig,
		access: pDef.writable ? 'readwrite' : 'read'
	}));

	const signals: DbusSignalSpec[] = Object.entries(schema.signals ?? {}).map(([sName, sCodecs]) => ({
		name: sName,
		args: toArgs(sCodecs)
	}));

	return { name: ifaceName, methods, properties, signals };
}

function wrapSig(codecs?: readonly DbusCodec<any>[]): string | undefined {
	if (!codecs || codecs.length === 0) return undefined;
	return `(${codecs.map((c) => c.sig).join('')})`;
}

function createGjsDbusAdapter(): DbusAdapter {
	return {
		createClient<S extends DbusInterfaceSchema>(target: DbusTarget, schema?: S): DbusClient<S> {
			const gtkTarget: GtkDbusTarget = {
				bus: target.bus ?? 'session',
				name: target.name,
				path: target.path,
				iface: target.iface
			};
			const proxy: DbusProxy = createDbusProxy(gtkTarget);

			return {
				async call(method, ...args) {
					const mSchema = schema?.methods?.[method];
					const sig = wrapSig(mSchema?.args);
					const res = await proxy.call(method, sig, args);
					if (mSchema?.returns && mSchema.returns.length > 1 && !Array.isArray(res)) {
						return res;
					}
					return res as any;
				},
				async getProp(prop, signal) {
					const { cancellable, dispose } = bindAbortToCancellable(signal);
					try {
						return await proxy.getProperty(prop, cancellable);
					} finally {
						dispose();
					}
				},
				async setProp(prop, value, signal) {
					const pSchema = schema?.properties?.[prop];
					const sig = pSchema?.type.sig ?? 's';
					const { cancellable, dispose } = bindAbortToCancellable(signal);
					try {
						await proxy.setProperty(prop, sig, value, cancellable);
					} finally {
						dispose();
					}
				},
				async getAllProps(signal) {
					const { cancellable, dispose } = bindAbortToCancellable(signal);
					try {
						return await proxy.getAll(cancellable);
					} finally {
						dispose();
					}
				},
				watchProps(cb) {
					return proxy.onPropertiesChanged(cb);
				},
				watchSignal(signalName, cb) {
					return proxy.onSignal(signalName, cb as (...args: any[]) => void);
				},
				dispose() {
					proxy.destroy();
				}
			};
		},

		async call(target, method, args, codecs, signal) {
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			try {
				return await callDbusMethod({
					bus: target.bus ?? 'session',
					name: target.name,
					path: target.path,
					iface: target.iface,
					method,
					signature: wrapSig(codecs),
					args,
					cancellable
				});
			} finally {
				dispose();
			}
		},

		async getProp(target, property, signal) {
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			try {
				return await getDbusProperty(
					{
						bus: target.bus ?? 'session',
						name: target.name,
						path: target.path,
						iface: target.iface
					},
					property,
					cancellable
				);
			} finally {
				dispose();
			}
		},

		async setProp(target, property, codec, value, signal) {
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			try {
				await setDbusProperty(
					{
						bus: target.bus ?? 'session',
						name: target.name,
						path: target.path,
						iface: target.iface
					},
					property,
					codec.sig,
					value,
					cancellable
				);
			} finally {
				dispose();
			}
		},

		async getAllProps(target, signal) {
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			try {
				return await getAllDbusProperties(
					{
						bus: target.bus ?? 'session',
						name: target.name,
						path: target.path,
						iface: target.iface
					},
					cancellable
				);
			} finally {
				dispose();
			}
		},

		watchName(bus, name, cb) {
			return watchDbusName(
				name,
				{
					onAppeared: (_n: string, owner: string) => cb.onAppear?.(owner),
					onVanished: () => cb.onVanish?.()
				},
				bus
			);
		},

		watchObjectManager(bus, busName, objectPath, handlers) {
			return gtkWatchObjectManager(bus, busName, objectPath, handlers);
		},

		exportService<S extends DbusInterfaceSchema>(opts: DbusExportOptions<S>): DbusExportHandle<S> {
			const exported: ExportedDbusService = exportDbusService({
				bus: opts.bus ?? 'session',
				ownName: opts.ownName,
				replace: opts.replace,
				path: opts.path,
				interfaceSpec: schemaToGtkSpec(opts.iface, opts.schema),
				implementation: opts.implementation,
				onNameAcquired: opts.onNameAcquired,
				onNameLost: opts.onNameLost
			});

			return {
				emit(signalName, ...args) {
					const sCodecs = opts.schema.signals?.[signalName];
					exported.emitSignal(signalName, wrapSig(sCodecs), args);
				},
				propsChanged(changed, invalidated) {
					const mapped: Record<string, { signature: string; value: unknown }> = {};
					for (const [k, entry] of Object.entries(changed)) {
						mapped[k] = { signature: entry.type.sig, value: entry.value };
					}
					exported.notifyPropertiesChanged(mapped, invalidated);
				},
				dispose() {
					exported.unexport();
				}
			};
		}
	};
}

function createNoopDbusAdapter(): DbusAdapter {
	const unavail = () => Promise.reject(new Error('[#sys/dbus] D-Bus adapter unavailable outside GJS'));
	const noop = () => () => {};
	return {
		createClient: () => ({
			call: unavail,
			getProp: unavail,
			setProp: unavail,
			getAllProps: unavail,
			watchProps: noop,
			watchSignal: noop,
			dispose: () => {}
		}),
		call: unavail,
		getProp: unavail,
		setProp: unavail,
		getAllProps: unavail,
		watchName: noop,
		watchObjectManager: noop,
		exportService: () => ({
			emit: () => {},
			propsChanged: () => {},
			dispose: () => {}
		})
	};
}

let customAdapter: DbusAdapter | null = null;
let defaultAdapter: DbusAdapter | null = null;

function getAdapter(): DbusAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsDbusAdapter() : createNoopDbusAdapter();
	}
	return defaultAdapter;
}

export function setDbusAdapter(adapter: DbusAdapter): void {
	customAdapter = adapter;
}

export function resetDbusAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const createDbusClient = <S extends DbusInterfaceSchema>(
	target: DbusTarget,
	schema?: S
): DbusClient<S> => getAdapter().createClient(target, schema);

export const call = <T = unknown>(
	target: DbusTarget,
	method: string,
	args?: readonly unknown[],
	codecs?: readonly DbusCodec<any>[],
	signal?: AbortSignal
): Promise<T> => getAdapter().call<T>(target, method, args, codecs, signal);

export const getProp = <T = unknown>(
	target: DbusTarget,
	property: string,
	signal?: AbortSignal
): Promise<T> => getAdapter().getProp<T>(target, property, signal);

export const setProp = (
	target: DbusTarget,
	property: string,
	codec: DbusCodec<any>,
	value: unknown,
	signal?: AbortSignal
): Promise<void> => getAdapter().setProp(target, property, codec, value, signal);

export const getAllProps = (
	target: DbusTarget,
	signal?: AbortSignal
): Promise<Record<string, unknown>> => getAdapter().getAllProps(target, signal);

export const watchName = (
	bus: DbusBus,
	name: string,
	cb: { onAppear?: (owner: string) => void; onVanish?: () => void }
): Unsubscribe => getAdapter().watchName(bus, name, cb);

export const watchObjectManager = (
	bus: DbusBus,
	busName: string,
	objectPath: string,
	handlers: ObjectManagerHandlers
): Unsubscribe => getAdapter().watchObjectManager(bus, busName, objectPath, handlers);

export const exportService = <S extends DbusInterfaceSchema>(
	opts: DbusExportOptions<S>
): DbusExportHandle<S> => getAdapter().exportService(opts);

export interface DbusSignalFilter {
	sender?: string | null;
	interfaceName?: string | null;
	member?: string | null;
	objectPath?: string | null;
	arg0?: string | null;
	/** Optional pre-unpack filter evaluated against signal metadata before unpacking `GLib.Variant` params. */
	match?: (meta: DbusSignalMeta) => boolean;
}

export interface DbusSignalMeta {
	readonly sender: string;
	readonly path: string;
	readonly iface: string;
	readonly member: string;
}

/** Returns `true` when the requested D-Bus bus connection is available in this runtime. */
export function hasDbusBus(bus: DbusBus): boolean {
	return Boolean(getDbusConnection(bus));
}

export interface UnixFdHandle {
	readonly fd: number;
	close(): void;
}

export interface UnixFdCallOptions {
	bus?: DbusBus;
	name: string;
	path: string;
	iface: string;
	method: string;
	args?: readonly unknown[];
	codecs?: readonly DbusCodec<any>[];
	timeoutMs?: number;
	signal?: AbortSignal;
}

/**
 * Invokes a D-Bus method returning a Unix file descriptor and wraps the returned FD
 * in an owned `UnixFdHandle` (closes cleanly on `handle.close()`, returns `null` outside GJS).
 */
export async function acquireUnixFdCall(opts: UnixFdCallOptions): Promise<UnixFdHandle | null> {
	if (opts.signal?.aborted) return null;
	const conn = getDbusConnection(opts.bus ?? 'system');
	const Gio = getGI('Gio', '2.0');
	const GioUnix = getGI('GioUnix', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!conn || typeof conn.call_with_unix_fd_list !== 'function' || !GLib?.Variant) {
		return null;
	}
	const InputStreamCtor = GioUnix?.InputStream ?? Gio?.UnixInputStream;
	if (!InputStreamCtor) return null;

	const { cancellable, dispose } = bindAbortToCancellable(opts.signal);
	const closeStreamSafe = (stream: any) => {
		if (!stream) return;
		try {
			if (!stream.is_closed?.()) stream.close?.(null);
		} catch {
			// ignore
		}
	};

	const sig = wrapSig(opts.codecs);
	const params =
		sig && opts.args ? new GLib.Variant(sig, [...opts.args]) : null;

	return new Promise<UnixFdHandle | null>((resolve) => {
		try {
			conn.call_with_unix_fd_list(
				opts.name,
				opts.path,
				opts.iface,
				opts.method,
				params,
				null,
				Gio?.DBusCallFlags?.NONE ?? 0,
				opts.timeoutMs ?? 5000,
				null,
				cancellable,
				(source: any, res: any) => {
					dispose();
					try {
						const [reply, outFdList] = source.call_with_unix_fd_list_finish(res);
						const unpacked = unpackVariant(reply);
						const fdIdx = Array.isArray(unpacked) ? Number(unpacked[0] ?? 0) : Number(unpacked ?? 0);
						const fds: number[] = outFdList?.steal_fds?.() ?? [];
						let keptStream: any = null;
						let keptFd = -1;

						for (let i = 0; i < fds.length; i++) {
							const fd = fds[i];
							if (typeof fd !== 'number' || fd < 0) continue;
							const stream = new InputStreamCtor({ fd, close_fd: true });
							if (i === fdIdx && !keptStream) {
								keptStream = stream;
								keptFd = fd;
							} else {
								closeStreamSafe(stream);
							}
						}

						if (!keptStream || opts.signal?.aborted || cancellable?.is_cancelled?.()) {
							closeStreamSafe(keptStream);
							resolve(null);
							return;
						}

						let closed = false;
						resolve({
							fd: keptFd,
							close() {
								if (closed) return;
								closed = true;
								closeStreamSafe(keptStream);
								keptStream = null;
							}
						});
					} catch {
						resolve(null);
					}
				}
			);
		} catch {
			dispose();
			resolve(null);
		}
	});
}

/** Subscribes to a raw D-Bus signal matching `filter`, unpacking params via `unpackVariant`. */
export function subscribeDbusSignal(
	bus: DbusBus,
	filter: DbusSignalFilter,
	handler: (unpackedParams: unknown, meta: DbusSignalMeta) => void
): Unsubscribe {
	const conn = getDbusConnection(bus);
	if (!conn || typeof conn.signal_subscribe !== 'function') return () => {};
	const Gio = getGI('Gio', '2.0');
	const flags = Gio?.DBusSignalFlags?.NONE ?? 0;
	const id = conn.signal_subscribe(
		filter.sender ?? null,
		filter.interfaceName ?? null,
		filter.member ?? null,
		filter.objectPath ?? null,
		filter.arg0 ?? null,
		flags,
		(
			_conn: any,
			sender: string,
			objectPath: string,
			iface: string,
			member: string,
			params: any
		) => {
			if (filter.interfaceName && iface !== filter.interfaceName) return;
			if (filter.member && member !== filter.member) return;
			if (filter.objectPath && objectPath !== filter.objectPath) return;
			// GDBus passes the unique bus name (e.g. `:1.42`) in `sender`; only compare directly
			// when the filter specifies a unique name or `org.freedesktop.DBus` itself.
			if (
				filter.sender &&
				(filter.sender.startsWith(':') || filter.sender === 'org.freedesktop.DBus') &&
				sender !== filter.sender
			) {
				return;
			}
			const meta: DbusSignalMeta = {
				sender,
				path: objectPath,
				iface,
				member
			};
			if (filter.match && !filter.match(meta)) return;
			handler(unpackVariant(params), meta);
		}
	);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		try {
			conn.signal_unsubscribe?.(id);
		} catch {
			// ignore
		}
	};
}

export {
	buildInterfaceXml,
	callDbusMethod,
	createDbusProxy,
	exportDbusService,
	getAllDbusProperties,
	getDbusProperty,
	packVariant,
	setDbusProperty,
	unpackVariant,
	watchDbusName
};
export type {
	DbusCallOptions,
	DbusInterfaceSpec,
	DbusProxy,
	ExportedDbusService,
	ManagedInterfacesMap,
	ManagedObjectsMap,
	ObjectManagerHandlers,
	WatchDbusNameCallbacks
};
