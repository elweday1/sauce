/**
 * Declarative Module Manifest Discovery & Validation (`tools/manifest.mjs`).
 *
 * Scans `src/modules/**\/manifest.json` with ZERO hardcoded module names.
 * Every module — built-in or user (`~/.config/shell/modules/<id>/`) — uses the exact
 * same manifest schema (`schemas/module-manifest.schema.json`):
 * - Identity & UI hints: `id`, `apiVersion` (default `1`), `meta`
 * - Capability export: `provides`, `priority`
 * - External runtime dependencies: `requires` / `optional` (`{ capabilities?, binaries?, dbus? }`)
 * - Owned build artifacts: `build` (`{ entry?, setup?, native?, assets? }`)
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadHostConfig } from '../src/host/config.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const ALLOWED_TOP_KEYS = new Set([
	'$schema',
	'id',
	'apiVersion',
	'kind',
	'role',
	'forkedFrom',
	'runtime',
	'worker',
	'activation',
	'meta',
	'provides',
	'priority',
	'requires',
	'optional',
	'process',
	'build'
]);
const ALLOWED_ACTIVATION_KEYS = new Set(['mode', 'triggers', 'dehydrateAfterMs', 'sentinel']);
const ALLOWED_DEP_KEYS = new Set(['capabilities', 'binaries', 'dbus']);
const ALLOWED_BUILD_KEYS = new Set(['entry', 'setup', 'native', 'assets']);

function validateActivationSpec(raw, label) {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`[manifest] ${label} must be an object ({ mode?, triggers?, dehydrateAfterMs?, sentinel? })`);
	}
	for (const k of Object.keys(raw)) {
		if (!ALLOWED_ACTIVATION_KEYS.has(k)) {
			throw new Error(`[manifest] Unknown key "${k}" in ${label}`);
		}
	}
	let mode;
	if (raw.mode !== undefined) {
		if (raw.mode !== 'eager' && raw.mode !== 'on-demand') {
			throw new Error(`[manifest] ${label}.mode must be "eager" or "on-demand"`);
		}
		mode = raw.mode;
	}
	let triggers;
	if (raw.triggers !== undefined) {
		if (!Array.isArray(raw.triggers)) {
			throw new Error(`[manifest] ${label}.triggers must be an array of event names`);
		}
		triggers = raw.triggers.map((item, idx) => {
			if (typeof item !== 'string' || !item.trim()) {
				throw new Error(`[manifest] ${label}.triggers[${idx}] must be a non-empty string`);
			}
			return item.trim();
		});
	}
	let dehydrateAfterMs;
	if (raw.dehydrateAfterMs !== undefined) {
		if (typeof raw.dehydrateAfterMs !== 'number' || !Number.isFinite(raw.dehydrateAfterMs) || raw.dehydrateAfterMs < 0) {
			throw new Error(`[manifest] ${label}.dehydrateAfterMs must be a non-negative finite number`);
		}
		dehydrateAfterMs = raw.dehydrateAfterMs;
	}
	let sentinel;
	if (raw.sentinel !== undefined) {
		if (typeof raw.sentinel !== 'string' || !raw.sentinel.trim()) {
			throw new Error(`[manifest] ${label}.sentinel must be a non-empty string`);
		}
		sentinel = raw.sentinel.trim();
	}
	const out = {
		...(mode !== undefined ? { mode } : {}),
		...(triggers !== undefined ? { triggers } : {}),
		...(dehydrateAfterMs !== undefined ? { dehydrateAfterMs } : {}),
		...(sentinel !== undefined ? { sentinel } : {})
	};
	return Object.keys(out).length > 0 ? out : undefined;
}

function assertSafeRelPath(rel, contextLabel) {
	if (typeof rel !== 'string' || !rel.trim()) {
		throw new Error(`[manifest] ${contextLabel}: path must be a non-empty string`);
	}
	if (path.isAbsolute(rel)) {
		throw new Error(`[manifest] ${contextLabel}: absolute path not allowed ("${rel}")`);
	}
	const norm = path.posix.normalize(rel.replace(/\\/g, '/'));
	if (norm === '..' || norm.startsWith('../')) {
		throw new Error(`[manifest] ${contextLabel}: path traversal not allowed ("${rel}")`);
	}
	return norm;
}

function validateDependencyGroup(raw, label) {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error(`[manifest] ${label} must be an object ({ capabilities?, binaries?, dbus? })`);
	}
	for (const k of Object.keys(raw)) {
		if (!ALLOWED_DEP_KEYS.has(k)) {
			throw new Error(`[manifest] Unknown key "${k}" in ${label}`);
		}
	}
	const out = {};
	if (raw.capabilities !== undefined) {
		if (!Array.isArray(raw.capabilities) || raw.capabilities.some((c) => typeof c !== 'string' || !c.trim())) {
			throw new Error(`[manifest] ${label}.capabilities must be a string[]`);
		}
		out.capabilities = raw.capabilities.map((c) => c.trim());
	}
	if (raw.binaries !== undefined) {
		if (!Array.isArray(raw.binaries)) {
			throw new Error(`[manifest] ${label}.binaries must be an array`);
		}
		out.binaries = raw.binaries.map((item, idx) => {
			if (typeof item === 'string' && item.trim()) return item.trim();
			if (item && typeof item === 'object' && typeof item.bin === 'string' && item.bin.trim()) {
				return {
					bin: item.bin.trim(),
					...(Array.isArray(item.alternatives) ? { alternatives: item.alternatives.map(String) } : {}),
					...(typeof item.purpose === 'string' ? { purpose: item.purpose } : {}),
					...(typeof item.fallback === 'string' ? { fallback: item.fallback } : {})
				};
			}
			throw new Error(`[manifest] Invalid binary entry at ${label}.binaries[${idx}]`);
		});
	}
	if (raw.dbus !== undefined) {
		if (!Array.isArray(raw.dbus)) {
			throw new Error(`[manifest] ${label}.dbus must be an array`);
		}
		out.dbus = raw.dbus.map((item, idx) => {
			if (
				!item ||
				typeof item !== 'object' ||
				typeof item.name !== 'string' ||
				!item.name.trim() ||
				(item.bus !== 'system' && item.bus !== 'session') ||
				typeof item.service !== 'string' ||
				!item.service.trim()
			) {
				throw new Error(
					`[manifest] Invalid D-Bus entry at ${label}.dbus[${idx}] (requires { name, bus: "system"|"session", service })`
				);
			}
			return {
				...(typeof item.id === 'string' ? { id: item.id } : {}),
				name: item.name.trim(),
				bus: item.bus,
				service: item.service.trim(),
				...(typeof item.purpose === 'string' ? { purpose: item.purpose } : {})
			};
		});
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function findModuleBehaviorFile(dir) {
	for (const candidate of ['index.ts', 'index.svelte.ts', 'index.svelte', 'index.mjs', 'index.js']) {
		const full = path.join(dir, candidate);
		if (fsSync.existsSync(full)) return full;
	}
	return null;
}

function findModuleWorkerFile(dir, explicitRel, owner) {
	if (explicitRel !== undefined) {
		const rel = assertSafeRelPath(explicitRel, `${owner}.worker`);
		const full = path.join(dir, rel);
		if (!fsSync.existsSync(full)) {
			throw new Error(`[manifest] ${owner}.worker file not found: ${full}`);
		}
		return full;
	}
	for (const candidate of ['worker.ts', 'worker.mjs', 'worker.js']) {
		const full = path.join(dir, candidate);
		if (fsSync.existsSync(full)) return full;
	}
	return null;
}

/**
 * Validates and normalizes a single module `manifest.json` file.
 * @param {string} manifestPath Absolute path to `manifest.json`
 * @param {string} [rootDir]
 */
export async function loadManifestFile(manifestPath, rootDir = ROOT) {
	const rawText = await fs.readFile(manifestPath, 'utf8');
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		throw new Error(`[manifest] Invalid JSON in ${manifestPath}: ${err.message}`, { cause: err });
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`[manifest] ${manifestPath} must contain a JSON object`);
	}
	for (const k of Object.keys(parsed)) {
		if (!ALLOWED_TOP_KEYS.has(k)) {
			throw new Error(`[manifest] Unknown top-level key "${k}" in ${manifestPath}`);
		}
	}

	const dir = path.dirname(manifestPath);
	const id = typeof parsed.id === 'string' && parsed.id.trim()
		? parsed.id.trim()
		: path.basename(dir);
	if (!VALID_ID_RE.test(id)) {
		throw new Error(`[manifest] Invalid module id "${id}" in ${manifestPath}`);
	}

	const apiVersion = parsed.apiVersion ?? 1;
	if (apiVersion !== 1) {
		throw new Error(`[manifest] Unsupported apiVersion ${String(apiVersion)} in ${manifestPath}`);
	}

	const owner = `module:${id}`;
	const relDir = path.relative(rootDir, dir).replace(/\\/g, '/');

	const provides = Array.isArray(parsed.provides)
		? parsed.provides.map((p) => String(p).trim()).filter(Boolean)
		: typeof parsed.provides === 'string' && parsed.provides.trim()
			? [parsed.provides.trim()]
			: [];

	const priority = typeof parsed.priority === 'number' && Number.isFinite(parsed.priority)
		? parsed.priority
		: undefined;

	const meta = parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
		? { ...parsed.meta }
		: undefined;

	const requires = validateDependencyGroup(parsed.requires, `${owner}.requires`);
	const optional = validateDependencyGroup(parsed.optional, `${owner}.optional`);

	const buildBlock = parsed.build;
	if (buildBlock !== undefined && (!buildBlock || typeof buildBlock !== 'object' || Array.isArray(buildBlock))) {
		throw new Error(`[manifest] ${owner}.build must be an object`);
	}
	if (buildBlock) {
		for (const k of Object.keys(buildBlock)) {
			if (!ALLOWED_BUILD_KEYS.has(k)) {
				throw new Error(`[manifest] Unknown key "${k}" in ${owner}.build`);
			}
		}
	}

	let entry = null;
	if (buildBlock?.entry && typeof buildBlock.entry === 'object') {
		const e = buildBlock.entry;
		const name = typeof e.name === 'string' && e.name.trim() ? e.name.trim() : id;
		if (!VALID_ID_RE.test(name)) {
			throw new Error(`[manifest] Invalid entry name "${name}" in ${manifestPath}`);
		}
		const source = assertSafeRelPath(e.source, `${owner}.build.entry.source`);
		entry = {
			name,
			source,
			sourceAbs: path.join(dir, source),
			args: Array.isArray(e.args) ? e.args.map(String) : [],
			blurRadius: typeof e.blurRadius === 'number' && Number.isFinite(e.blurRadius) ? e.blurRadius : 13,
			env: e.env && typeof e.env === 'object' ? { ...e.env } : undefined,
			demoEnv: e.demoEnv && typeof e.demoEnv === 'object' ? { ...e.demoEnv } : undefined
		};
	}

	let setup = null;
	if (buildBlock?.setup && typeof buildBlock.setup === 'object') {
		const s = buildBlock.setup;
		const script = assertSafeRelPath(s.script, `${owner}.build.setup.script`);
		setup = {
			id,
			script,
			scriptAbs: path.join(dir, script),
			needsRoot: Boolean(s.needsRoot),
			actions: Array.isArray(s.actions) ? s.actions.map(String) : ['install', 'uninstall'],
			description: typeof s.description === 'string' ? s.description : ''
		};
	}

	const nativeTargets = [];
	if (Array.isArray(buildBlock?.native)) {
		for (const item of buildBlock.native) {
			if (!item || typeof item !== 'object') continue;
			const name = typeof item.name === 'string' ? item.name.trim() : '';
			if (!VALID_ID_RE.test(name)) {
				throw new Error(`[manifest] Invalid native target name "${name}" in ${manifestPath}`);
			}
			if (!Array.isArray(item.sources) || item.sources.length === 0) {
				throw new Error(`[manifest] Native target "${name}" in ${manifestPath} requires non-empty sources[]`);
			}
			const sources = item.sources.map((src) => assertSafeRelPath(src, `${owner}.build.native.${name}.sources`));
			const protocols = Array.isArray(item.protocols)
				? item.protocols.map((p) => assertSafeRelPath(p, `${owner}.build.native.${name}.protocols`))
				: [];
			const localProtocols = Array.isArray(item.localProtocols)
				? item.localProtocols.map((p) => assertSafeRelPath(p, `${owner}.build.native.${name}.localProtocols`))
				: [];
			const pkgConfig = Array.isArray(item.pkgConfig) ? item.pkgConfig.map(String) : [];
			const libs = Array.isArray(item.libs) ? item.libs.map(String) : [];
			const cflags = Array.isArray(item.cflags) ? item.cflags.map(String) : [];
			nativeTargets.push({
				name,
				owner,
				ownerId: id,
				dir,
				sources,
				sourcesAbs: sources.map((s) => path.join(dir, s)),
				protocols,
				localProtocols,
				localProtocolsAbs: localProtocols.map((p) => path.join(dir, p)),
				pkgConfig,
				libs,
				cflags,
				shared: Boolean(item.shared),
				optional: item.optional !== false,
				description: typeof item.description === 'string' ? item.description : ''
			});
		}
	}

	const assets = Array.isArray(buildBlock?.assets)
		? buildBlock.assets.map((a) => {
				const rel = assertSafeRelPath(a, `${owner}.build.assets`);
				return { rel, abs: path.join(dir, rel) };
			})
		: [];

	const behaviorFileAbs = findModuleBehaviorFile(dir);
	const runtime =
		parsed.runtime === 'worker' || parsed.runtime === 'ui' ? parsed.runtime : undefined;
	if (parsed.runtime !== undefined && !runtime) {
		throw new Error(`[manifest] ${owner}.runtime must be "ui" or "worker"`);
	}
	const workerFileAbs = findModuleWorkerFile(dir, parsed.worker, owner);

	const processSpec =
		parsed.process && typeof parsed.process === 'object' && !Array.isArray(parsed.process)
			? {
					...(parsed.process.isolation === 'isolated' || parsed.process.isolation === 'shared'
						? { isolation: parsed.process.isolation }
						: {}),
					...(parsed.process.onFault === 'quarantine' || parsed.process.onFault === 'protect'
						? { onFault: parsed.process.onFault }
						: {})
				}
			: undefined;

	const activation = validateActivationSpec(parsed.activation, `${owner}.activation`);

	/** Clean serializable `ModuleManifest` embedded into the virtual `#modules/catalog`. */
	const runtimeManifest = {
		id,
		apiVersion: 1,
		...(runtime ? { runtime } : {}),
		...(typeof parsed.worker === 'string' && parsed.worker.trim() ? { worker: parsed.worker.trim() } : {}),
		...(activation ? { activation } : {}),
		...(meta ? { meta } : {}),
		...(provides.length === 1 ? { provides: provides[0] } : provides.length > 1 ? { provides } : {}),
		...(priority !== undefined ? { priority } : {}),
		...(requires ? { requires } : {}),
		...(optional ? { optional } : {}),
		...(processSpec && Object.keys(processSpec).length > 0 ? { process: processSpec } : {}),
		...(setup ? { build: { setup: { script: setup.script, needsRoot: setup.needsRoot, actions: setup.actions, description: setup.description } } } : {})
	};

	return {
		id,
		owner,
		provides,
		priority: priority ?? 0,
		activation,
		meta,
		requires,
		optional,
		runtime: runtime ?? 'ui',
		workerFileAbs,
		runtimeManifest,
		behaviorFileAbs,
		dir,
		relDir,
		manifestPath,
		entry,
		setup,
		native: nativeTargets,
		assets
	};
}

async function walkForManifests(baseDir, rootDir, out) {
	if (!fsSync.existsSync(baseDir)) return;
	const ownManifest = path.join(baseDir, 'manifest.json');
	if (fsSync.existsSync(ownManifest)) {
		out.push(await loadManifestFile(ownManifest, rootDir));
		return;
	}
	const entries = await fs.readdir(baseDir, { withFileTypes: true });
	entries.sort((a, b) => a.name.localeCompare(b.name));
	for (const ent of entries) {
		if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
		const full = path.join(baseDir, ent.name);
		if (ent.isDirectory()) {
			await walkForManifests(full, rootDir, out);
		}
	}
}

/**
 * Discovers all built-in module `manifest.json` files under `src/modules/`.
 */
export async function discoverManifests(rootDir = ROOT) {
	const results = [];
	await walkForManifests(path.join(rootDir, 'src', 'modules'), rootDir, results);
	results.sort((a, b) => a.id.localeCompare(b.id));
	return results;
}

/**
 * Optionally prunes discovered manifests using a user `config.kdl` (`shell build --from-config [path]`):
 * - Drops module `entry` / `native` targets explicitly disabled (`<id> #false`) in `config.kdl`
 * - Drops service modules whose provided capability is listed in `disabledCapabilities`
 * - Preserves everything left enabled or defaulted so builds stay safe and complete.
 */
export function filterManifestsByConfig(manifests, configPath) {
	const loaded = loadHostConfig(configPath);
	if (loaded.errors.length > 0) {
		const first = loaded.errors[0];
		throw new Error(
			`[build] --from-config parse error in ${loaded.filePath}${first.line ? `:${first.line}` : ''}: ${first.message}`
		);
	}
	const cfg = loaded.config;
	const disabledCaps = new Set(cfg.disabledCapabilities ?? []);
	return manifests.filter((m) => {
		const modCfg = cfg.modules[m.id];
		if (modCfg && modCfg.enabled === false) return false;
		if (m.provides.length > 0 && m.provides.every((c) => disabledCaps.has(c))) return false;
		if (cfg.mode === 'minimal' && m.entry && !modCfg?.enabled) return false;
		return true;
	});
}
