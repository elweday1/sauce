/**
 * Typed D-Bus Client, Reactive Proxy, Service Exporter & Name Watcher (`svelte-gjs/dbus`).
 *
 * Eliminates raw XML strings, `GAsyncResult` callbacks, and manual `GLib.Variant` plumbing
 * across Wayland shells and desktop apps (Notifications, MPRIS, UPower, Polkit, StatusNotifier,
 * NetworkManager, and custom application services).
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import { logGtkError } from '../runtime/log.js';
import {
	buildInterfaceXml,
	packVariant,
	unpackVariant,
	type DbusArgSpec,
	type DbusInterfaceSpec,
	type DbusMethodSpec,
	type DbusPropertySpec,
	type DbusSignalSpec
} from './variants.js';

export {
	buildInterfaceXml,
	packVariant,
	unpackVariant,
	type DbusArgSpec,
	type DbusInterfaceSpec,
	type DbusMethodSpec,
	type DbusPropertySpec,
	type DbusSignalSpec
};

export type DbusBusKind = 'session' | 'system';

export interface DbusTarget {
	bus?: DbusBusKind;
	name: string;
	path: string;
	iface: string;
}

export interface DbusCallOptions extends DbusTarget {
	method: string;
	/** GLib.Variant tuple signature, e.g. `'(su)'`. Omit when calling a 0-arg method. */
	signature?: string;
	args?: readonly unknown[];
	timeoutMs?: number;
	/** Optional `Gio.Cancellable` to abort the pending D-Bus call. */
	cancellable?: any;
}

export interface ReactiveDbusProperty<T> {
	readonly current: T;
	refresh(cancellable?: any): Promise<T>;
}

export interface DbusProxy {
	readonly bus: DbusBusKind;
	readonly name: string;
	readonly path: string;
	readonly iface: string;
	call<T = any>(
		method: string,
		signature?: string,
		args?: readonly unknown[],
		timeoutMs?: number,
		cancellable?: any
	): Promise<T>;
	get<T = any>(property: string, cancellable?: any): Promise<T>;
	getProperty<T = any>(property: string, cancellable?: any): Promise<T>;
	set(property: string, signature: string, value: unknown, cancellable?: any): Promise<void>;
	setProperty(property: string, signature: string, value: unknown, cancellable?: any): Promise<void>;
	getAll(cancellable?: any): Promise<Record<string, any>>;
	onSignal(signalName: string, handler: (...args: any[]) => void): () => void;
	onPropertiesChanged(
		handler: (changed: Record<string, any>, invalidated: string[]) => void
	): () => void;
	/**
	 * Lazy Svelte 5 reactive property backed by `createSubscriber` + multiplexed `PropertiesChanged`.
	 * Shares a single `PropertiesChanged` subscription across all active properties on this proxy
	 * and tears it down when the last subscriber leaves.
	 */
	reactiveProperty<T>(property: string, initialValue: T): ReactiveDbusProperty<T>;
	destroy(): void;
}

export type ManagedInterfacesMap = Record<string, Record<string, any>>;
export type ManagedObjectsMap = Record<string, ManagedInterfacesMap>;

export interface ObjectManagerHandlers {
	/** Called once with the full snapshot returned by `GetManagedObjects`. */
	onInitial?: (objects: ManagedObjectsMap) => void;
	/** Called whenever `InterfacesAdded` fires (and per initial object if `onInitial` is omitted). */
	onInterfacesAdded?: (objectPath: string, interfaces: ManagedInterfacesMap) => void;
	/** Called whenever `InterfacesRemoved` fires. */
	onInterfacesRemoved?: (objectPath: string, interfaces: string[]) => void;
	/** Called if `GetManagedObjects` fails. */
	onError?: (error: unknown) => void;
}

export interface ExportDbusServiceOptions {
	bus?: DbusBusKind;
	/** Optional well-known bus name to own (e.g. `'org.freedesktop.Notifications'`). */
	ownName?: string;
	/** Whether to request replacing an existing owner of `ownName` (default `true`; set `false` for coexistence). */
	replace?: boolean;
	/** Object path to export on (e.g. `'/org/freedesktop/Notifications'`). */
	path: string;
	/** Typed interface descriptor (auto-compiled to introspection XML) or raw XML string. */
	interfaceSpec: DbusInterfaceSpec | string;
	/** Method & property implementation object bound to `Gio.DBusExportedObject.wrapJSObject`. */
	implementation: Record<string, any>;
	onNameAcquired?: (name: string) => void;
	onNameLost?: (name: string) => void;
}

export interface ExportedDbusService {
	readonly path: string;
	readonly ifaceName: string;
	readonly xml: string;
	emitSignal(signalName: string, signature?: string, args?: readonly unknown[]): void;
	notifyPropertiesChanged(changed: Record<string, { signature: string; value: unknown }>, invalidated?: string[]): void;
	unexport(): void;
}

export interface WatchDbusNameCallbacks {
	onAppeared?: (name: string, nameOwner: string) => void;
	onVanished?: (name: string) => void;
}

export function getDbusConnection(bus: DbusBusKind = 'session'): any {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.DBus) return null;
	return bus === 'system' ? Gio.DBus.system : Gio.DBus.session;
}

/**
 * Invokes a D-Bus method asynchronously and unpacks the reply `GLib.Variant` tuple.
 * Single-element replies are automatically unwrapped (`[value] -> value`).
 */
export function callDbusMethod<T = any>(options: DbusCallOptions): Promise<T> {
	const conn = getDbusConnection(options.bus ?? 'session');
	const Gio = getGI('Gio', '2.0');
	if (!conn || !Gio) {
		return Promise.reject(new Error(`D-Bus connection unavailable for ${options.name}.${options.method}`));
	}

	const params =
		options.signature && options.args !== undefined
			? packVariant(options.signature, options.args)
			: null;

	return new Promise<T>((resolve, reject) => {
		try {
			conn.call(
				options.name,
				options.path,
				options.iface,
				options.method,
				params,
				null,
				Gio.DBusCallFlags?.NONE ?? 0,
				options.timeoutMs ?? 5000,
				options.cancellable ?? null,
				(source: any, res: any) => {
					try {
						const reply = source.call_finish(res);
						const unpacked = unpackVariant(reply);
						if (Array.isArray(unpacked) && unpacked.length === 1) {
							resolve(unpacked[0] as T);
						} else {
							resolve(unpacked as T);
						}
					} catch (err) {
						reject(err);
					}
				}
			);
		} catch (err) {
			reject(err);
		}
	});
}

/** Reads a single D-Bus property via `org.freedesktop.DBus.Properties.Get`. */
export async function getDbusProperty<T = any>(
	target: DbusTarget,
	property: string,
	cancellable?: any
): Promise<T> {
	return callDbusMethod<T>({
		bus: target.bus,
		name: target.name,
		path: target.path,
		iface: 'org.freedesktop.DBus.Properties',
		method: 'Get',
		signature: '(ss)',
		args: [target.iface, property],
		cancellable
	});
}

/** Writes a single D-Bus property via `org.freedesktop.DBus.Properties.Set`. */
export async function setDbusProperty(
	target: DbusTarget,
	property: string,
	signature: string,
	value: unknown,
	cancellable?: any
): Promise<void> {
	await callDbusMethod<void>({
		bus: target.bus,
		name: target.name,
		path: target.path,
		iface: 'org.freedesktop.DBus.Properties',
		method: 'Set',
		signature: '(ssv)',
		args: [target.iface, property, packVariant(signature, value)],
		cancellable
	});
}

/** Reads all D-Bus properties via `org.freedesktop.DBus.Properties.GetAll`. */
export async function getAllDbusProperties(
	target: DbusTarget,
	cancellable?: any
): Promise<Record<string, any>> {
	const result = await callDbusMethod<Record<string, any>>({
		bus: target.bus,
		name: target.name,
		path: target.path,
		iface: 'org.freedesktop.DBus.Properties',
		method: 'GetAll',
		signature: '(s)',
		args: [target.iface],
		cancellable
	});
	return result && typeof result === 'object' ? result : {};
}

/**
 * Watches a well-known D-Bus name appearing/vanishing on the session or system bus.
 * Returns an unwatch cleanup function.
 */
export function watchDbusName(
	name: string,
	callbacks: WatchDbusNameCallbacks,
	bus: DbusBusKind = 'session'
): () => void {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.bus_watch_name) return () => {};

	const busType = bus === 'system' ? Gio.BusType.SYSTEM : Gio.BusType.SESSION;
	const watchId = Gio.bus_watch_name(
		busType,
		name,
		Gio.BusNameWatcherFlags?.NONE ?? 0,
		(_conn: any, n: string, owner: string) => callbacks.onAppeared?.(n, owner),
		(_conn: any, n: string) => callbacks.onVanished?.(n)
	);

	let active = true;
	return () => {
		if (!active) return;
		active = false;
		try {
			Gio.bus_unwatch_name?.(watchId);
		} catch {
			// ignore
		}
	};
}

/**
 * Creates an ergonomic typed D-Bus proxy with async method calls, property getters/setters,
 * signal subscriptions, and multiplexed Svelte 5 lazy reactive properties.
 */
export function createDbusProxy(target: DbusTarget): DbusProxy {
	const bus = target.bus ?? 'session';
	const unsubs = new Set<() => void>();

	type PropsChangedHandler = (changed: Record<string, any>, invalidated: string[]) => void;
	const propsChangedListeners = new Set<PropsChangedHandler>();
	let sharedPropsUnsub: (() => void) | null = null;

	function subscribeSignal(
		iface: string,
		signalName: string | null,
		cb: (params: any[]) => void,
		arg0: string | null = null
	): () => void {
		const conn = getDbusConnection(bus);
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return () => {};

		const subId = conn.signal_subscribe(
			target.name,
			iface,
			signalName,
			target.path,
			arg0,
			Gio.DBusSignalFlags?.NONE ?? 0,
			(_c: any, _sender: string, _path: string, _iface: string, _sig: string, params: any) => {
				const unpacked = unpackVariant(params);
				cb(Array.isArray(unpacked) ? unpacked : [unpacked]);
			}
		);

		let alive = true;
		const cleanup = () => {
			if (!alive) return;
			alive = false;
			unsubs.delete(cleanup);
			try {
				conn.signal_unsubscribe(subId);
			} catch {
				// ignore
			}
		};
		unsubs.add(cleanup);
		return cleanup;
	}

	function ensureSharedPropsSubscription(): void {
		if (sharedPropsUnsub !== null || propsChangedListeners.size === 0) return;
		sharedPropsUnsub = subscribeSignal(
			'org.freedesktop.DBus.Properties',
			'PropertiesChanged',
			(args) => {
				const [ifaceName, changed, invalidated] = args;
				if (ifaceName && ifaceName !== target.iface) return;
				const changedObj = changed && typeof changed === 'object' ? changed : {};
				const invList = Array.isArray(invalidated) ? invalidated : [];
				for (const listener of [...propsChangedListeners]) {
					try {
						listener(changedObj, invList);
					} catch (err) {
						logGtkError('svelte-gjs/dbus', 'PropertiesChanged listener error:', err);
					}
				}
			},
			target.iface
		);
	}

	function releaseSharedPropsSubscriptionIfEmpty(): void {
		if (propsChangedListeners.size === 0 && sharedPropsUnsub !== null) {
			const unsub = sharedPropsUnsub;
			sharedPropsUnsub = null;
			unsub();
		}
	}

	function onSignal(signalName: string, handler: (...args: any[]) => void): () => void {
		return subscribeSignal(target.iface, signalName, (args) => handler(...args));
	}

	function onPropertiesChanged(handler: PropsChangedHandler): () => void {
		propsChangedListeners.add(handler);
		ensureSharedPropsSubscription();
		let alive = true;
		const cleanup = () => {
			if (!alive) return;
			alive = false;
			propsChangedListeners.delete(handler);
			unsubs.delete(cleanup);
			releaseSharedPropsSubscriptionIfEmpty();
		};
		unsubs.add(cleanup);
		return cleanup;
	}

	function reactiveProperty<T>(property: string, initialValue: T): ReactiveDbusProperty<T> {
		let value = initialValue;
		let notify: (() => void) | null = null;

		const refresh = async (cancellable?: any): Promise<T> => {
			try {
				const next = await getDbusProperty<T>({ ...target, bus }, property, cancellable);
				if (cancellable?.is_cancelled?.()) return value;
				value = next;
				notify?.();
			} catch {
				// keep previous value when bus/service is unavailable or cancelled
			}
			return value;
		};

		const subscribe = createSubscriber((update) => {
			const Gio = getGI('Gio', '2.0');
			const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
			notify = update;
			void refresh(cancellable);
			const off = onPropertiesChanged((changed, invalidated) => {
				if (property in changed) {
					value = changed[property] as T;
					update();
				} else if (invalidated.includes(property)) {
					void refresh(cancellable);
				}
			});
			return () => {
				notify = null;
				try {
					cancellable?.cancel?.();
				} catch {
					// ignore
				}
				off();
			};
		});

		return {
			get current(): T {
				subscribe();
				return value;
			},
			refresh
		};
	}

	const getProp = <T = any>(property: string, cancellable?: any) =>
		getDbusProperty<T>({ ...target, bus }, property, cancellable);
	const setProp = (property: string, signature: string, value: unknown, cancellable?: any) =>
		setDbusProperty({ ...target, bus }, property, signature, value, cancellable);

	return {
		bus,
		name: target.name,
		path: target.path,
		iface: target.iface,
		call: <T = any>(
			method: string,
			signature?: string,
			args?: readonly unknown[],
			timeoutMs?: number,
			cancellable?: any
		) => callDbusMethod<T>({ ...target, bus, method, signature, args, timeoutMs, cancellable }),
		get: getProp,
		getProperty: getProp,
		set: setProp,
		setProperty: setProp,
		getAll: (cancellable?: any) => getAllDbusProperties({ ...target, bus }, cancellable),
		onSignal,
		onPropertiesChanged,
		reactiveProperty,
		destroy() {
			propsChangedListeners.clear();
			releaseSharedPropsSubscriptionIfEmpty();
			for (const fn of [...unsubs]) fn();
			unsubs.clear();
		}
	};
}

/**
 * Watches a D-Bus `org.freedesktop.DBus.ObjectManager` root (`GetManagedObjects`,
 * `InterfacesAdded`, `InterfacesRemoved`) such as BlueZ, UDisks2, or NetworkManager.
 *
 * Subscribes to signals before issuing `GetManagedObjects` so no transitional updates are missed.
 * Returns a cleanup function that cancels pending queries and unsubscribes all signals.
 */
export function watchObjectManager(
	bus: DbusBusKind,
	busName: string,
	objectPath: string,
	handlers: ObjectManagerHandlers
): () => void {
	const conn = getDbusConnection(bus);
	const Gio = getGI('Gio', '2.0');
	if (!conn || !Gio) return () => {};

	const OM_IFACE = 'org.freedesktop.DBus.ObjectManager';
	const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
	let disposed = false;

	const addedSubId = conn.signal_subscribe(
		busName,
		OM_IFACE,
		'InterfacesAdded',
		objectPath,
		null,
		Gio.DBusSignalFlags?.NONE ?? 0,
		(_c: any, _sender: string, _path: string, _iface: string, _sig: string, params: any) => {
			if (disposed) return;
			const unpacked = unpackVariant(params);
			if (!Array.isArray(unpacked)) return;
			const [objPath, ifaces] = unpacked;
			if (typeof objPath === 'string') {
				handlers.onInterfacesAdded?.(
					objPath,
					ifaces && typeof ifaces === 'object' ? (ifaces as ManagedInterfacesMap) : {}
				);
			}
		}
	);

	const removedSubId = conn.signal_subscribe(
		busName,
		OM_IFACE,
		'InterfacesRemoved',
		objectPath,
		null,
		Gio.DBusSignalFlags?.NONE ?? 0,
		(_c: any, _sender: string, _path: string, _iface: string, _sig: string, params: any) => {
			if (disposed) return;
			const unpacked = unpackVariant(params);
			if (!Array.isArray(unpacked)) return;
			const [objPath, ifaces] = unpacked;
			if (typeof objPath === 'string') {
				handlers.onInterfacesRemoved?.(objPath, Array.isArray(ifaces) ? ifaces.map(String) : []);
			}
		}
	);

	callDbusMethod<ManagedObjectsMap>({
		bus,
		name: busName,
		path: objectPath,
		iface: OM_IFACE,
		method: 'GetManagedObjects',
		cancellable
	})
		.then((objects) => {
			if (disposed) return;
			const map: ManagedObjectsMap =
				objects && typeof objects === 'object' ? objects : {};
			if (handlers.onInitial) {
				handlers.onInitial(map);
			} else if (handlers.onInterfacesAdded) {
				for (const [objPath, ifaces] of Object.entries(map)) {
					if (disposed) return;
					handlers.onInterfacesAdded(
						objPath,
						ifaces && typeof ifaces === 'object' ? ifaces : {}
					);
				}
			}
		})
		.catch((err) => {
			if (!disposed) {
				handlers.onError?.(err);
			}
		});

	return () => {
		if (disposed) return;
		disposed = true;
		try {
			cancellable?.cancel?.();
		} catch {
			// ignore
		}
		try {
			conn.signal_unsubscribe(addedSubId);
		} catch {
			// ignore
		}
		try {
			conn.signal_unsubscribe(removedSubId);
		} catch {
			// ignore
		}
	};
}

/**
 * Exports a JavaScript implementation as a native D-Bus object with optional well-known name
 * ownership, typed signal emission, and `PropertiesChanged` notifications.
 */
export function exportDbusService(options: ExportDbusServiceOptions): ExportedDbusService {
	const bus = options.bus ?? 'session';
	const xml =
		typeof options.interfaceSpec === 'string'
			? options.interfaceSpec
			: buildInterfaceXml(options.interfaceSpec);
	const ifaceName =
		typeof options.interfaceSpec === 'string'
			? (options.interfaceSpec.match(/interface\s+name="([^"]+)"/)?.[1] ?? '')
			: options.interfaceSpec.name;

	const Gio = getGI('Gio', '2.0');
	const conn = getDbusConnection(bus);
	let exported: any = null;
	let ownId: number | null = null;

	if (Gio?.DBusExportedObject?.wrapJSObject && conn) {
		exported = Gio.DBusExportedObject.wrapJSObject(xml, options.implementation);
		exported.export(conn, options.path);

		if (options.ownName && Gio.bus_own_name_on_connection) {
			const flags =
				options.replace === false
					? (Gio.BusNameOwnerFlags?.NONE ?? 0)
					: (Gio.BusNameOwnerFlags?.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags?.REPLACE);
			ownId = Gio.bus_own_name_on_connection(
				conn,
				options.ownName,
				flags,
				(_c: any, name: string) => options.onNameAcquired?.(name),
				(_c: any, name: string) => options.onNameLost?.(name)
			);
		}
	}

	return {
		path: options.path,
		ifaceName,
		xml,
		emitSignal(signalName: string, signature?: string, args?: readonly unknown[]) {
			if (!exported) return;
			const variant = signature && args !== undefined ? packVariant(signature, args) : null;
			exported.emit_signal(signalName, variant);
		},
		notifyPropertiesChanged(changed, invalidated = []) {
			if (!conn || !ifaceName) return;
			const packedDict: Record<string, any> = {};
			for (const [key, entry] of Object.entries(changed)) {
				packedDict[key] = packVariant(entry.signature, entry.value);
			}
			const payload = packVariant('(sa{sv}as)', [ifaceName, packedDict, invalidated]);
			try {
				conn.emit_signal(
					null,
					options.path,
					'org.freedesktop.DBus.Properties',
					'PropertiesChanged',
					payload
				);
			} catch {
				// ignore if unexported
			}
		},
		unexport() {
			if (ownId !== null && Gio?.bus_unown_name) {
				try {
					Gio.bus_unown_name(ownId);
				} catch {
					// ignore
				}
				ownId = null;
			}
			if (exported) {
				try {
					exported.unexport();
				} catch {
					// ignore
				}
				exported = null;
			}
		}
	};
}
