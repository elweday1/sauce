/**
 * Single Source of Truth for the Shared Shell Runtime Bridge (`globalThis.__SHELL_RUNTIME__`).
 *
 * Consumed by BOTH:
 * - Runtime bootstrap (`src/host/boot.ts`) when populating `globalThis.__SHELL_RUNTIME__`
 * - Build-time esbuild bridge plugin (`src/gtk/build/esbuild-plugin.ts`) when compiling
 *   user modules and user providers (`~/.config/shell/{modules,providers}/`)
 *
 * Zero Svelte/GTK/Node runtime imports — works identically in Node.js tooling and GJS runtime.
 */

/** Runtime bridge schema version stamped at both host boot and user-module build time. */
export const SHELL_RUNTIME_BRIDGE_VERSION = 2 as const;

/**
 * Svelte 5 internal client ABI stamp shared between host boot (`src/host/boot.ts`)
 * and user-module bridge shims (`buildRuntimeBridgeModuleCode`).
 * Bump whenever upgrading Svelte to a release with breaking `svelte/internal/client` exports.
 */
export const SHELL_RUNTIME_SVELTE_ABI = 'svelte-5.59' as const;

/** Combined runtime bridge ABI stamp checked before resolving any bridged user-module import. */
export const SHELL_RUNTIME_ABI_STAMP = `${SHELL_RUNTIME_BRIDGE_VERSION}:${SHELL_RUNTIME_SVELTE_ABI}` as const;

/** Canonical specifiers exposed on `globalThis.__SHELL_RUNTIME__` to user modules. */
export const SHELL_RUNTIME_BRIDGE_SPECIFIERS = [
	'svelte',
	'svelte/internal/client',
	'svelte/reactivity',
	'svelte/store',
	'#gtk',
	'#gtk/renderer',
	'#gtk/css',
	'#gtk/motion',
	'#gtk/dnd',
	'#gtk/dbus',
	'#gtk/storage',
	'#gtk/theme',
	'#gtk/gestures',
	'#gtk/attachments',
	'#gtk/layer-shell',
	'#gtk/session-lock',
	'#gtk/ipc',
	'#gtk/dialogs',
	'#gtk/virtual-list',
	'#host',
	'#host/env',
	'#host/state-store',
	'#host/binaries',
	'#host/native',
	'#sys',
	'#sys/fs',
	'#sys/process',
	'#sys/desktop',
	'#sys/dbus',
	'#sys/dmabuf',
	'#sys/socket',
	'#sys/storage',
	'#sys/dialog',
	'#ui',
	'#ui/image',
	'#ui/motion',
	'#ui/canvas-text',
	'#ui/theme',
	'#ui/gestures',
	'#ui/a11y',
	'#ui/surface',
	'#kit'
] as const;

export type ShellRuntimeBridgeSpecifier = (typeof SHELL_RUNTIME_BRIDGE_SPECIFIERS)[number];

/** `#ui/lib/*` subpaths whose exports are re-exported directly on the shared `#ui` barrel. */
export const SHELL_UI_BRIDGED_LIB_SUBPATHS = [
	'a11y-state',
	'blurred-backdrop-cache',
	'cairo-colors',
	'context-menu-trigger',
	'desktop-launch',
	'device-icons',
	'format',
	'popover-metrics',
	'qr',
	'thumbnail-cache',
	'types'
] as const;

const UI_BRIDGED_LIB_SET = new Set<string>(SHELL_UI_BRIDGED_LIB_SUBPATHS);

/** Regex matching every bare or subpath specifier redirected to `globalThis.__SHELL_RUNTIME__`. */
export const SHELL_RUNTIME_BRIDGE_RE =
	/^(?:svelte(?:\/.*)?|#gtk(?:\/.*)?|svelte-gjs(?:\/.*)?|#host(?:\/.*)?|#sys(?:\/.*)?|#kit(?:\/.*)?|#ui(?:\/.*)?)$/;

/** Normalizes legacy `svelte-gjs*` specifiers to their canonical `#gtk*` key. */
export function canonicalizeBridgeSpecifier(specifier: string): {
	canonical: string;
	altKey: string | null;
} {
	const isLegacyGtk = specifier === 'svelte-gjs' || specifier.startsWith('svelte-gjs/');
	const canonical = isLegacyGtk ? `#gtk${specifier.slice('svelte-gjs'.length)}` : specifier;
	const altKey = isLegacyGtk
		? specifier
		: specifier === '#gtk' || specifier.startsWith('#gtk/')
			? `svelte-gjs${specifier.slice('#gtk'.length)}`
			: null;
	return { canonical, altKey };
}

function buildAbiGuardCode(specifier: string, runtimeGlobal: string, expectedAbi: string): string {
	return (
		`const __rt = globalThis[${JSON.stringify(runtimeGlobal)}];\n` +
		`if (!__rt) {\n` +
		`  throw new Error(${JSON.stringify(`[shell] globalThis.${runtimeGlobal} is not initialized before loading user module.`)});\n` +
		`}\n` +
		`if (__rt.bridgeVersion !== undefined && __rt.bridgeVersion !== ${SHELL_RUNTIME_BRIDGE_VERSION}) {\n` +
		`  throw new Error(\`[shell] Runtime bridge version mismatch while loading ${JSON.stringify(specifier)} (expected ${SHELL_RUNTIME_BRIDGE_VERSION}, host has \${String(__rt.bridgeVersion)}); rebuild user module with 'shell module build'.\`);\n` +
		`}\n` +
		`if (__rt.abiStamp !== undefined && __rt.abiStamp !== ${JSON.stringify(expectedAbi)}) {\n` +
		`  throw new Error(\`[shell] Runtime bridge Svelte ABI mismatch while loading ${JSON.stringify(specifier)} (expected ${JSON.stringify(expectedAbi)}, host has \${JSON.stringify(String(__rt.abiStamp))}); rebuild user module with 'shell module build'.\`);\n` +
		`}\n`
	);
}

/**
 * Generates CommonJS shim source that resolves a bridged specifier at runtime from
 * `globalThis[runtimeGlobal]`, verifying the host runtime bridge version and Svelte ABI stamp.
 */
export function buildRuntimeBridgeModuleCode(
	specifier: string,
	runtimeGlobal = '__SHELL_RUNTIME__',
	expectedAbi = SHELL_RUNTIME_ABI_STAMP
): string {
	const guard = buildAbiGuardCode(specifier, runtimeGlobal, expectedAbi);

	if (
		specifier.startsWith('svelte/internal/flags/') ||
		specifier === 'svelte/internal/disclose-version'
	) {
		return `${guard}module.exports = __rt[${JSON.stringify(specifier)}] ?? {};\n`;
	}

	const { canonical, altKey } = canonicalizeBridgeSpecifier(specifier);

	// Handle `#ui/*` subpath imports cleanly through the `#ui` runtime barrel or emit actionable guidance
	if (canonical.startsWith('#ui/')) {
		const sub = canonical.slice('#ui/'.length);
		const compMatch = sub.match(/^components\/([A-Za-z0-9_]+)(?:\.svelte)?$/);
		if (compMatch) {
			const compName = compMatch[1];
			return (
				guard +
				`const __direct = __rt[${JSON.stringify(canonical)}];\n` +
				`if (__direct) {\n` +
				`  module.exports = __direct;\n` +
				`} else {\n` +
				`  const __ui = __rt["#ui"] ?? __rt.ui;\n` +
				`  const __comp = __ui?.[${JSON.stringify(compName)}];\n` +
				`  if (!__comp) {\n` +
				`    throw new Error(${JSON.stringify(
					`[shell] UI component "${canonical}" is not exposed on globalThis.${runtimeGlobal}. Import shared components via the "#ui" barrel (named export "${compName}") and rebuild user module with 'shell module build'.`
				)});\n` +
				`  }\n` +
				`  module.exports = { __esModule: true, default: __comp, [${JSON.stringify(compName)}]: __comp };\n` +
				`}\n`
			);
		}

		const libMatch = sub.match(/^lib\/([a-z0-9-]+)(?:\.(?:ts|js))?$/);
		if (libMatch && UI_BRIDGED_LIB_SET.has(libMatch[1])) {
			return (
				guard +
				`const __mod = __rt[${JSON.stringify(canonical)}] ?? __rt["#ui"] ?? __rt.ui;\n` +
				`if (!__mod) {\n` +
				`  throw new Error(${JSON.stringify(
					`[shell] Runtime module "${canonical}" requires "#ui" on globalThis.${runtimeGlobal}; rebuild user module with 'shell module build'.`
				)});\n` +
				`}\n` +
				`module.exports = __mod;\n`
			);
		}

		return (
			guard +
			`const __mod = __rt[${JSON.stringify(canonical)}];\n` +
			`if (!__mod) {\n` +
			`  throw new Error(${JSON.stringify(
				`[shell] Unsupported runtime bridge subpath "${canonical}". Import shared UI primitives and helpers via the "#ui" barrel (or "#ui/components/<Name>.svelte" / supported "#ui/lib/*") and rebuild user module with 'shell module build'.`
			)});\n` +
			`}\n` +
			`module.exports = __mod;\n`
		);
	}

	const fallbacks: string[] = [];

	if (canonical === 'svelte') {
		fallbacks.push('rt.svelte');
	} else if (canonical.startsWith('svelte/')) {
		const rest = canonical.slice('svelte/'.length);
		const parts = rest.split('/');
		fallbacks.push(`rt.svelte${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#gtk') {
		fallbacks.push('rt.gtk');
	} else if (canonical.startsWith('#gtk/')) {
		const sub = canonical.slice('#gtk/'.length);
		const parts = sub.split('/');
		fallbacks.push(`rt.gtk${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
		if (sub !== 'renderer') {
			fallbacks.push('rt["#gtk"]', 'rt["svelte-gjs"]', 'rt.gtk');
		} else {
			fallbacks.push('rt["#gtk"]?.renderer', 'rt.gtk?.renderer');
		}
	} else if (canonical === '#host') {
		fallbacks.push('rt.host');
	} else if (canonical.startsWith('#host/')) {
		const sub = canonical.slice('#host/'.length);
		const parts = sub.split('/');
		fallbacks.push(`rt.host${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#sys') {
		fallbacks.push('rt.sys');
	} else if (canonical.startsWith('#sys/')) {
		const sub = canonical.slice('#sys/'.length);
		const parts = sub.split('/');
		fallbacks.push(`rt.sys${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#kit') {
		fallbacks.push('rt.kit');
	} else if (canonical === '#ui') {
		fallbacks.push('rt.ui');
	}

	const checks: string[] = [`rt[${JSON.stringify(canonical)}]`];
	if (altKey) checks.push(`rt[${JSON.stringify(altKey)}]`);
	checks.push(...fallbacks);

	return (
		guard +
		`const __resolve = (rt) => (${checks.join(' ?? ')});\n` +
		`const __mod = __resolve(__rt);\n` +
		`if (!__mod) {\n` +
		`  throw new Error(${JSON.stringify(
			`[shell] Runtime module "${canonical}" is missing from globalThis.${runtimeGlobal}; rebuild user module with 'shell module build'.`
		)});\n` +
		`}\n` +
		`module.exports = (__mod && typeof __mod === 'object' && 'default' in __mod && !('__esModule' in __mod)) ? Object.defineProperty(Object.create(__mod), '__esModule', { value: true }) : __mod;\n`
	);
}

const VALID_JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Resolves the live bridged module object from a runtime registry (for extracting live ESM export keys).
 */
export function resolveRuntimeBridgeEntry(
	rt: Record<string, any> | null | undefined,
	specifier: string
): any {
	if (!rt || typeof rt !== 'object') return undefined;
	const { canonical, altKey } = canonicalizeBridgeSpecifier(specifier);
	if (canonical.startsWith('#ui/')) {
		const sub = canonical.slice('#ui/'.length);
		const compMatch = sub.match(/^components\/([A-Za-z0-9_]+)(?:\.svelte)?$/);
		if (compMatch) {
			return rt[canonical] ?? (rt['#ui'] ?? rt.ui)?.[compMatch[1]];
		}
		return rt[canonical] ?? rt['#ui'] ?? rt.ui;
	}
	if (rt[canonical] !== undefined) return rt[canonical];
	if (altKey && rt[altKey] !== undefined) return rt[altKey];
	if (canonical === 'svelte') return rt.svelte;
	if (canonical.startsWith('svelte/')) {
		return canonical
			.slice('svelte/'.length)
			.split('/')
			.reduce((acc, part) => acc?.[part], rt.svelte);
	}
	if (canonical === '#gtk') return rt.gtk;
	if (canonical.startsWith('#gtk/')) {
		const sub = canonical.slice('#gtk/'.length);
		const fromGtk = sub.split('/').reduce((acc, part) => acc?.[part], rt.gtk);
		if (fromGtk !== undefined) return fromGtk;
		return sub === 'renderer'
			? (rt['#gtk']?.renderer ?? rt.gtk?.renderer)
			: (rt['#gtk'] ?? rt['svelte-gjs'] ?? rt.gtk);
	}
	if (canonical === '#host') return rt.host;
	if (canonical.startsWith('#host/')) {
		return canonical
			.slice('#host/'.length)
			.split('/')
			.reduce((acc, part) => acc?.[part], rt.host);
	}
	if (canonical === '#sys') return rt.sys;
	if (canonical.startsWith('#sys/')) {
		return canonical
			.slice('#sys/'.length)
			.split('/')
			.reduce((acc, part) => acc?.[part], rt.sys);
	}
	if (canonical === '#kit') return rt.kit;
	if (canonical === '#ui') return rt.ui;
	return undefined;
}

/**
 * Generates native ESM shim source that resolves a bridged specifier from `globalThis[runtimeGlobal]`
 * for GJS native `import()` execution without a CommonJS bundler.
 */
export function buildRuntimeEsmBridgeCode(
	specifier: string,
	exportKeys: readonly string[] = [],
	runtimeGlobal = '__SHELL_RUNTIME__',
	expectedAbi = SHELL_RUNTIME_ABI_STAMP
): string {
	if (
		specifier.startsWith('svelte/internal/flags/') ||
		specifier === 'svelte/internal/disclose-version'
	) {
		return 'export default {};\n';
	}

	const guard = buildAbiGuardCode(specifier, runtimeGlobal, expectedAbi);
	const { canonical, altKey } = canonicalizeBridgeSpecifier(specifier);

	if (canonical.startsWith('#ui/')) {
		const sub = canonical.slice('#ui/'.length);
		const compMatch = sub.match(/^components\/([A-Za-z0-9_]+)(?:\.svelte)?$/);
		if (compMatch) {
			const compName = compMatch[1];
			return (
				guard +
				`const __direct = __rt[${JSON.stringify(canonical)}];\n` +
				`const __comp = __direct?.default ?? __direct ?? (__rt["#ui"] ?? __rt.ui)?.[${JSON.stringify(compName)}];\n` +
				`if (!__comp) {\n` +
				`  throw new Error(${JSON.stringify(
					`[shell] UI component "${canonical}" is not exposed on globalThis.${runtimeGlobal}.`
				)});\n` +
				`}\n` +
				`export default __comp;\n` +
				`export { __comp as ${compName} };\n`
			);
		}
	}

	const fallbacks: string[] = [];
	if (canonical === 'svelte') fallbacks.push('rt.svelte');
	else if (canonical.startsWith('svelte/')) {
		const parts = canonical.slice('svelte/'.length).split('/');
		fallbacks.push(`rt.svelte${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#gtk') fallbacks.push('rt.gtk');
	else if (canonical.startsWith('#gtk/')) {
		const sub = canonical.slice('#gtk/'.length);
		const parts = sub.split('/');
		fallbacks.push(`rt.gtk${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
		if (sub !== 'renderer') {
			fallbacks.push('rt["#gtk"]', 'rt["svelte-gjs"]', 'rt.gtk');
		} else {
			fallbacks.push('rt["#gtk"]?.renderer', 'rt.gtk?.renderer');
		}
	} else if (canonical === '#host') fallbacks.push('rt.host');
	else if (canonical.startsWith('#host/')) {
		const parts = canonical.slice('#host/'.length).split('/');
		fallbacks.push(`rt.host${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#sys') fallbacks.push('rt.sys');
	else if (canonical.startsWith('#sys/')) {
		const parts = canonical.slice('#sys/'.length).split('/');
		fallbacks.push(`rt.sys${parts.map((p) => `?.[${JSON.stringify(p)}]`).join('')}`);
	} else if (canonical === '#kit') fallbacks.push('rt.kit');
	else if (canonical === '#ui') fallbacks.push('rt.ui');
	else if (canonical.startsWith('#ui/')) {
		fallbacks.push('rt["#ui"]', 'rt.ui');
	}

	const checks: string[] = [`rt[${JSON.stringify(canonical)}]`];
	if (altKey) checks.push(`rt[${JSON.stringify(altKey)}]`);
	checks.push(...fallbacks);

	const lines: string[] = [
		guard,
		`const __resolve = (rt) => (${checks.join(' ?? ')});`,
		`const __mod = __resolve(__rt);`,
		`if (!__mod) {`,
		`  throw new Error(${JSON.stringify(`[shell] Runtime module "${canonical}" is missing from globalThis.${runtimeGlobal}.`)});`,
		`}`,
		`const __def = __mod?.default !== undefined ? __mod.default : __mod;`,
		`export default __def;`
	];

	const seen = new Set<string>(['default', '__esModule']);
	let idx = 0;
	for (const key of exportKeys) {
		if (seen.has(key) || !VALID_JS_IDENT_RE.test(key)) continue;
		seen.add(key);
		const localVar = `__exp_${idx++}`;
		lines.push(`const ${localVar} = __mod[${JSON.stringify(key)}];`);
		lines.push(`export { ${localVar} as ${key} };`);
	}

	return `${lines.join('\n')}\n`;
}
