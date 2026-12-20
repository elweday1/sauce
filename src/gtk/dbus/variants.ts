/**
 * D-Bus `GLib.Variant` packing/unpacking and typed introspection XML builder for `svelte-gjs/dbus`.
 */

import { getGI } from '../runtime/gi.js';

export interface DbusArgSpec {
	name: string;
	type: string;
	direction?: 'in' | 'out';
}

export interface DbusMethodSpec {
	name: string;
	args?: readonly DbusArgSpec[];
}

export interface DbusSignalSpec {
	name: string;
	args?: readonly Omit<DbusArgSpec, 'direction'>[];
}

export interface DbusPropertySpec {
	name: string;
	type: string;
	access?: 'read' | 'write' | 'readwrite';
}

export interface DbusInterfaceSpec {
	name: string;
	methods?: readonly DbusMethodSpec[];
	signals?: readonly DbusSignalSpec[];
	properties?: readonly DbusPropertySpec[];
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/**
 * Generates clean D-Bus introspection XML from a typed JavaScript interface descriptor,
 * eliminating hand-written XML strings for `Gio.DBusExportedObject`.
 */
export function buildInterfaceXml(spec: DbusInterfaceSpec): string {
	const lines: string[] = ['<node>', `  <interface name="${escapeXmlAttr(spec.name)}">`];

	for (const method of spec.methods ?? []) {
		const args = method.args ?? [];
		if (args.length === 0) {
			lines.push(`    <method name="${escapeXmlAttr(method.name)}"/>`);
		} else {
			lines.push(`    <method name="${escapeXmlAttr(method.name)}">`);
			for (const arg of args) {
				const dir = arg.direction ?? 'in';
				lines.push(
					`      <arg name="${escapeXmlAttr(arg.name)}" type="${escapeXmlAttr(arg.type)}" direction="${dir}"/>`
				);
			}
			lines.push('    </method>');
		}
	}

	for (const signal of spec.signals ?? []) {
		const args = signal.args ?? [];
		if (args.length === 0) {
			lines.push(`    <signal name="${escapeXmlAttr(signal.name)}"/>`);
		} else {
			lines.push(`    <signal name="${escapeXmlAttr(signal.name)}">`);
			for (const arg of args) {
				lines.push(
					`      <arg name="${escapeXmlAttr(arg.name)}" type="${escapeXmlAttr(arg.type)}"/>`
				);
			}
			lines.push('    </signal>');
		}
	}

	for (const prop of spec.properties ?? []) {
		const access = prop.access ?? 'read';
		lines.push(
			`    <property name="${escapeXmlAttr(prop.name)}" type="${escapeXmlAttr(prop.type)}" access="${access}"/>`
		);
	}

	lines.push('  </interface>', '</node>');
	return lines.join('\n');
}

/**
 * Packs a JS value into a `GLib.Variant` (when running in GJS), or returns `{ signature, value }`
 * in pure Node test environments.
 */
export function packVariant(signature: string, value: unknown): any {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.Variant) {
		return { __mockVariant: true, signature, value };
	}
	return new GLib.Variant(signature, value);
}

const MIN_SAFE_INT64 = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_INT64 = BigInt(Number.MAX_SAFE_INTEGER);

function unpackSafeInt64Variant(v: any): number | string {
	const raw = typeof v.print === 'function' ? String(v.print(false)).trim() : '';
	const normalized = raw.replace(/^(?:u?int64)\s+/, '');
	if (/^-?\d+$/.test(normalized)) {
		const big = BigInt(normalized);
		if (big >= MIN_SAFE_INT64 && big <= MAX_SAFE_INT64) {
			return Number(big);
		}
		return normalized;
	}
	if (typeof v.recursiveUnpack === 'function') return v.recursiveUnpack();
	if (typeof v.unpack === 'function') return v.unpack();
	return v;
}

function unpackGlibVariant(v: any): any {
	const sig = String(v.get_type_string());
	if (sig === 't' || sig === 'x') {
		return unpackSafeInt64Variant(v);
	}
	if (sig === 'v') {
		const inner = typeof v.get_variant === 'function' ? v.get_variant() : v.unpack?.();
		return unpackVariant(inner);
	}
	if (!sig.includes('t') && !sig.includes('x') && !sig.includes('v')) {
		if (typeof v.recursiveUnpack === 'function') return v.recursiveUnpack();
		if (typeof v.deepUnpack === 'function') return unpackVariant(v.deepUnpack());
		if (typeof v.unpack === 'function') return unpackVariant(v.unpack());
	}
	if (sig.startsWith('m')) {
		const maybe = typeof v.get_maybe === 'function' ? v.get_maybe() : null;
		return maybe === null || maybe === undefined ? null : unpackVariant(maybe);
	}
	if (
		sig.startsWith('a{') &&
		typeof v.n_children === 'function' &&
		typeof v.get_child_value === 'function'
	) {
		const out: Record<string, any> = {};
		const n = v.n_children();
		for (let i = 0; i < n; i++) {
			const entry = v.get_child_value(i);
			const key = unpackVariant(entry.get_child_value(0));
			const val = unpackVariant(entry.get_child_value(1));
			out[String(key)] = val;
		}
		return out;
	}
	if (
		(sig.startsWith('a') || sig.startsWith('(') || sig.startsWith('{')) &&
		typeof v.n_children === 'function' &&
		typeof v.get_child_value === 'function'
	) {
		const n = v.n_children();
		const out = new Array(n);
		for (let i = 0; i < n; i++) {
			out[i] = unpackVariant(v.get_child_value(i));
		}
		return out;
	}
	if (typeof v.recursiveUnpack === 'function') return v.recursiveUnpack();
	if (typeof v.deepUnpack === 'function') return unpackVariant(v.deepUnpack());
	if (typeof v.unpack === 'function') return unpackVariant(v.unpack());
	return v;
}

/**
 * Recursively unpacks a `GLib.Variant` (including nested `v` variants and `a{sv}` dicts)
 * into plain JavaScript primitives, arrays, and objects.
 *
 * `t` (`uint64`) / `x` (`int64`) values within `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`
 * are returned as JS `number`; values outside that range are returned as lossless decimal strings
 * without calling GJS's lossy `Number` coercion (avoiding `cannot be safely stored in a JS Number` warnings).
 */
export function unpackVariant(input: unknown): any {
	if (input === null || input === undefined) return input;
	const v = input as any;

	if (v.__mockVariant) return unpackVariant(v.value);

	if (typeof v.get_type_string === 'function') {
		return unpackGlibVariant(v);
	}

	// Non-GLib fallback variants (e.g. mocks without get_type_string)
	if (typeof v.recursiveUnpack === 'function') {
		return v.recursiveUnpack();
	}
	if (typeof v.deepUnpack === 'function') {
		return unpackVariant(v.deepUnpack());
	}
	if (typeof v.unpack === 'function') {
		return unpackVariant(v.unpack());
	}

	if (Array.isArray(v)) {
		return v.map((item) => unpackVariant(item));
	}

	if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
		const out: Record<string, any> = {};
		for (const [k, val] of Object.entries(v)) {
			out[k] = unpackVariant(val);
		}
		return out;
	}

	return v;
}
