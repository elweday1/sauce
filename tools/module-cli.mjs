/**
 * Userspace Drop-In Module CLI (`tools/module-cli.mjs`).
 *
 * Implements zero-toolchain drop-in module management for `sauce module ...`:
 * - `new <id> [--single-file] [--dir <path>]` (alias `init`)
 * - `add <path-or-git-url> [--user] [--force] [--name <id>]` (also `install <path|url>`)
 * - `remove <id> [--all]`
 * - `doctor [id] [--json]`
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SHELL_RUNTIME_ABI_STAMP } from '../src/host/runtime-bridge.ts';
import { DROPIN_ENTRY_CANDIDATES } from '../src/host/runtime-compiler.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const VALID_NEW_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VALID_MOD_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/i;
const SKIP_COPY_DIRS = new Set(['.git', 'node_modules', '__pycache__', 'dist']);
const SKIP_DOCTOR_DIRS = new Set(['.git', 'node_modules', 'native', 'dist', '__pycache__']);
const BANNED_GTK_LEAK_RE =
	/(?:from\s+['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]|import\s*\(\s*['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]\s*\)|import\s+['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]|\bgetGI\s*\()/g;

function resolveEnvDirs() {
	const home = process.env.HOME || os.homedir();
	const cfgHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
	const dataHome = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
	const cacheHome = process.env.XDG_CACHE_HOME || path.join(home, '.cache');
	return {
		home,
		userConfigDir: path.join(cfgHome, 'shell'),
		userConfigModules: path.join(cfgHome, 'shell', 'modules'),
		userDataModules: path.join(dataHome, 'sauce', 'modules'),
		systemModules: '/usr/share/sauce/modules',
		shippedModules: path.join(ROOT, 'dist', 'modules'),
		builtinSourceModules: path.join(ROOT, 'src', 'modules'),
		compiledCacheDir: path.join(cacheHome, 'sauce', 'compiled-modules')
	};
}

function toTitleLabel(id) {
	return id
		.split(/[-_.]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
}

function safeCacheId(moduleId) {
	return moduleId.replace(/[^A-Za-z0-9._-]/g, '_');
}

function isGitSource(src) {
	return (
		src.startsWith('https://') ||
		src.startsWith('http://') ||
		src.startsWith('ssh://') ||
		src.startsWith('git://') ||
		src.startsWith('git@') ||
		src.endsWith('.git')
	);
}

function stripComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
		.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function findEntrypointInDir(dir) {
	for (const candidate of DROPIN_ENTRY_CANDIDATES) {
		const full = path.join(dir, candidate);
		if (fsSync.existsSync(full) && !fsSync.statSync(full).isDirectory()) {
			return candidate;
		}
	}
	return null;
}

/**
 * Scaffolds a new zero-toolchain drop-in Svelte module under `~/.config/shell/modules/<id>/`.
 */
export async function cmdModuleNew(args = []) {
	let rawId = '';
	let singleFile = false;
	let baseDirArg = '';

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--single-file') {
			singleFile = true;
		} else if (a === '--dir' && i + 1 < args.length) {
			baseDirArg = args[++i];
		} else if (a.startsWith('--dir=')) {
			baseDirArg = a.slice('--dir='.length);
		} else if (!a.startsWith('-') && !rawId) {
			rawId = a.trim();
		} else {
			throw new Error(`Unknown option or argument for 'sauce module new': ${a}`);
		}
	}

	if (!rawId || !VALID_NEW_ID_RE.test(rawId)) {
		throw new Error(
			'Usage: sauce module new <module-id> [--single-file] [--dir <path>]  (lowercase letters, digits, hyphens; starts with a letter)'
		);
	}

	const dirs = resolveEnvDirs();
	const rootDir = baseDirArg
		? path.resolve(
				baseDirArg.startsWith('~/') ? path.join(dirs.home, baseDirArg.slice(2)) : baseDirArg
			)
		: dirs.userConfigModules;
	const targetDir = path.join(rootDir, rawId);

	if (fsSync.existsSync(targetDir)) {
		throw new Error(`Module directory already exists: ${targetDir}`);
	}

	const label = toTitleLabel(rawId);
	await fs.mkdir(targetDir, { recursive: true });
	await fs.writeFile(
		path.join(targetDir, 'manifest.json'),
		`${JSON.stringify(
			{
				id: rawId,
				apiVersion: 1,
				meta: {
					label,
					icon: 'extension',
					description: `${label} drop-in user module`,
					defaultSection: 'end'
				}
			},
			null,
			2
		)}\n`
	);

	if (singleFile) {
		await fs.writeFile(
			path.join(targetDir, 'index.svelte'),
			`<script lang="ts">
\timport { MatIcon } from '#ui';

\tlet count = $state<number>(0);
</script>

<button
\tclass="shell-bar-pill"
\ttooltip={\`\${'${label}'} (\${count})\`}
\tonclick={() => {
\t\tcount += 1;
\t}}
>
\t<box spacing={6} valign="center">
\t\t<MatIcon name="extension" size={14} />
\t\t<label label={count > 0 ? \`${label} (\${count})\` : '${label}'} />
\t</box>
</button>
`
		);
	} else {
		await fs.writeFile(
			path.join(targetDir, 'index.ts'),
			`import type { ModuleBehavior } from '#host';

export default {
\tsurfaces: {
\t\tpill: () => import('./Pill.svelte')
\t},
\tstart() {
\t\treturn () => {};
\t}
} satisfies ModuleBehavior;
`
		);
		await fs.writeFile(
			path.join(targetDir, 'Pill.svelte'),
			`<script lang="ts">
\timport { MatIcon } from '#ui';
</script>

<box class="shell-bar-pill" spacing={6} valign="center">
\t<MatIcon name="extension" size={14} />
\t<label label="${label}" />
</box>
`
		);
	}

	console.log(`[sauce] Created zero-toolchain drop-in module at ${targetDir}`);
	console.log('        No build step needed: Sauce compiles and hot-reloads on edit.');
	console.log(`        Enable live with: sauce module enable ${rawId}`);
	return { id: rawId, targetDir, singleFile };
}

/**
 * Installs a drop-in module from a local path or git URL into userspace module roots.
 */
export async function cmdModuleAdd(args = []) {
	let source = '';
	let useUser = false;
	let force = false;
	let overrideName = '';

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--user') {
			useUser = true;
		} else if (a === '--force' || a === '-f') {
			force = true;
		} else if (a === '--name' && i + 1 < args.length) {
			overrideName = args[++i].trim();
		} else if (a.startsWith('--name=')) {
			overrideName = a.slice('--name='.length).trim();
		} else if (!a.startsWith('-') && !source) {
			source = a.trim();
		} else {
			throw new Error(`Unknown option or argument for 'sauce module add': ${a}`);
		}
	}

	if (!source) {
		throw new Error('Usage: sauce module add <local-path-or-git-url> [--user] [--force] [--name <id>]');
	}
	if (overrideName && (!VALID_MOD_ID_RE.test(overrideName) || overrideName === '.' || overrideName === '..')) {
		throw new Error(`Invalid module id in --name: "${overrideName}"`);
	}

	const dirs = resolveEnvDirs();
	let tmpCloneDir = '';
	let srcDir = '';

	try {
		if (isGitSource(source)) {
			tmpCloneDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-mod-add-'));
			const cloneRes = spawnSync('git', ['clone', '--depth', '1', source, tmpCloneDir], {
				encoding: 'utf8'
			});
			if (cloneRes.status !== 0) {
				const detail = cloneRes.stderr?.trim() || cloneRes.stdout?.trim() || cloneRes.error?.message || 'git clone failed';
				throw new Error(`Failed cloning module repository "${source}": ${detail}`);
			}
			srcDir = tmpCloneDir;
		} else {
			const expanded = source.startsWith('~/') ? path.join(dirs.home, source.slice(2)) : source;
			srcDir = path.resolve(expanded);
			if (!fsSync.existsSync(srcDir) || !fsSync.statSync(srcDir).isDirectory()) {
				throw new Error(`Module source directory does not exist: ${srcDir}`);
			}
		}

		const manifestPath = path.join(srcDir, 'manifest.json');
		if (!fsSync.existsSync(manifestPath)) {
			throw new Error(`Missing manifest.json in module source "${srcDir}"`);
		}

		let manifest;
		try {
			manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
		} catch (err) {
			throw new Error(`Invalid JSON in "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`, {
				cause: err
			});
		}
		if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
			throw new Error(`manifest.json in "${srcDir}" must be a JSON object`);
		}

		const apiVersion = manifest.apiVersion ?? 1;
		if (apiVersion !== 1) {
			throw new Error(`Unsupported manifest apiVersion ${String(apiVersion)} (host requires 1)`);
		}

		const modId = overrideName || (typeof manifest.id === 'string' ? manifest.id.trim() : '');
		if (!modId || !VALID_MOD_ID_RE.test(modId) || modId.includes('..') || modId.includes('/')) {
			throw new Error(`Invalid or missing module "id" in "${manifestPath}"`);
		}

		const entryFile = findEntrypointInDir(srcDir);
		if (!entryFile) {
			throw new Error(
				`No module entrypoint (${DROPIN_ENTRY_CANDIDATES.join(', ')}) found in "${srcDir}"`
			);
		}

		const destRoot = useUser ? dirs.userConfigModules : dirs.userDataModules;
		const destDir = path.join(destRoot, modId);
		if (fsSync.existsSync(destDir)) {
			if (!force) {
				throw new Error(`Destination module already exists: ${destDir} (pass --force to overwrite)`);
			}
			await fs.rm(destDir, { recursive: true, force: true });
		}

		await fs.mkdir(destRoot, { recursive: true });
		await fs.cp(srcDir, destDir, {
			recursive: true,
			force: true,
			filter: (p) => {
				const rel = path.relative(srcDir, p);
				if (!rel) return true;
				const parts = rel.split(path.sep);
				return !parts.some((seg) => !seg || SKIP_COPY_DIRS.has(seg));
			}
		});

		if (overrideName && manifest.id !== modId) {
			await fs.writeFile(
				path.join(destDir, 'manifest.json'),
				`${JSON.stringify({ ...manifest, id: modId }, null, 2)}\n`
			);
		}

		const cacheEntry = path.join(dirs.compiledCacheDir, safeCacheId(modId));
		await fs.rm(cacheEntry, { recursive: true, force: true });

		console.log(`[sauce] Installed drop-in module "${modId}" (${entryFile}) to ${destDir}`);
		return { id: modId, destDir, entryFile, scope: useUser ? 'user' : 'data' };
	} finally {
		if (tmpCloneDir) {
			await fs.rm(tmpCloneDir, { recursive: true, force: true });
		}
	}
}

function resolveModuleSearchRoots(dirs) {
	const out = [];
	const pushRoot = (raw) => {
		if (!raw) return;
		const expanded = raw.startsWith('~/')
			? path.join(dirs.home, raw.slice(2))
			: raw === '~'
				? dirs.home
				: raw;
		const resolved = path.resolve(expanded);
		if (!out.includes(resolved)) out.push(resolved);
	};

	for (const envKey of ['SAUCE_MODULES_DIR', 'SHELL_MODULES_DIR']) {
		const rawVal = process.env[envKey];
		if (!rawVal) continue;
		for (const part of rawVal.split(':')) {
			const trimmed = part.trim();
			if (trimmed) pushRoot(trimmed);
		}
	}
	pushRoot(dirs.userConfigModules);
	pushRoot(dirs.userDataModules);
	pushRoot(dirs.systemModules);
	pushRoot(dirs.shippedModules);
	pushRoot(dirs.builtinSourceModules);
	return out;
}

async function isMatchingModuleDir(dirPath, modId) {
	if (!fsSync.existsSync(dirPath)) return false;
	try {
		if (!fsSync.statSync(dirPath).isDirectory()) return false;
	} catch {
		return false;
	}
	const manifestPath = path.join(dirPath, 'manifest.json');
	const hasEntry = Boolean(findEntrypointInDir(dirPath));
	if (fsSync.existsSync(manifestPath)) {
		try {
			const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : path.basename(dirPath);
				return id === modId && (hasEntry || fsSync.existsSync(manifestPath));
			}
		} catch {
			// Fall back to directory name check if manifest is temporarily invalid
		}
	}
	return path.basename(dirPath) === modId && hasEntry;
}

async function hasRemainingModuleCopy(modId, dirs) {
	for (const rootDir of resolveModuleSearchRoots(dirs)) {
		if (!fsSync.existsSync(rootDir)) continue;
		if (await isMatchingModuleDir(path.join(rootDir, modId), modId)) {
			return true;
		}
		let entries;
		try {
			entries = await fs.readdir(rootDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			if (!ent.isDirectory() || ent.name.startsWith('.') || SKIP_DOCTOR_DIRS.has(ent.name)) continue;
			const groupDir = path.join(rootDir, ent.name);
			if (fsSync.existsSync(path.join(groupDir, 'manifest.json')) || findEntrypointInDir(groupDir)) {
				if (await isMatchingModuleDir(groupDir, modId)) return true;
				continue;
			}
			let subEntries;
			try {
				subEntries = await fs.readdir(groupDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const sub of subEntries) {
				if (!sub.isDirectory() || sub.name.startsWith('.') || SKIP_DOCTOR_DIRS.has(sub.name)) continue;
				if (await isMatchingModuleDir(path.join(groupDir, sub.name), modId)) {
					return true;
				}
			}
		}
	}
	return false;
}

async function notifyRunningDaemon(target, fn, args = [], timeoutMs = 600) {
	const envSock = process.env.SHELL_IPC_SOCK;
	const rtDir = process.env.XDG_RUNTIME_DIR;
	const sockPath = envSock || (rtDir ? path.join(rtDir, 'shell.sock') : '');
	if (!sockPath || !fsSync.existsSync(sockPath)) {
		return false;
	}

	return await new Promise((resolve) => {
		let settled = false;
		const finish = (ok) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				sock.destroy();
			} catch {
				// ignore
			}
			resolve(ok);
		};

		let sock;
		const timer = setTimeout(() => finish(false), timeoutMs);
		timer.unref?.();
		try {
			sock = net.createConnection({ path: sockPath });
		} catch {
			finish(false);
			return;
		}

		let buf = '';
		sock.on('connect', () => {
			try {
				sock.write(`${JSON.stringify({ target, fn, args })}\n`);
			} catch {
				finish(false);
			}
		});
		sock.on('data', (chunk) => {
			buf += chunk.toString('utf8');
			const nl = buf.indexOf('\n');
			if (nl >= 0) {
				try {
					const parsed = JSON.parse(buf.slice(0, nl).trim());
					finish(Boolean(parsed?.ok));
				} catch {
					finish(false);
				}
			}
		});
		sock.on('error', () => finish(false));
		sock.on('end', () => finish(false));
	});
}

async function removeModuleFromUserSettings(userConfigDir, modId) {
	const updatedFiles = [];
	for (const fileName of ['settings.json', 'config.json']) {
		const cfgPath = path.join(userConfigDir, fileName);
		if (!fsSync.existsSync(cfgPath)) continue;
		let parsed;
		try {
			const raw = await fs.readFile(cfgPath, 'utf8');
			if (!raw.trim()) continue;
			parsed = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
		const doc =
			typeof parsed.$version === 'number' &&
			parsed.data &&
			typeof parsed.data === 'object' &&
			!Array.isArray(parsed.data)
				? parsed.data
				: parsed;
		if (!doc.modules || typeof doc.modules !== 'object' || Array.isArray(doc.modules)) continue;
		if (!Object.hasOwn(doc.modules, modId)) continue;

		const entry = doc.modules[modId];
		const wasEnabled =
			entry === true ||
			(entry && typeof entry === 'object' && !Array.isArray(entry) && entry.enabled !== false);
		if (!wasEnabled) continue;

		delete doc.modules[modId];
		const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
		await fs.writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
		await fs.rename(tmpPath, cfgPath);
		updatedFiles.push(cfgPath);
	}
	return updatedFiles;
}

/**
 * Uninstalls a userspace module from config/data module roots and evicts its compiled cache.
 */
export async function cmdModuleRemove(args = []) {
	let modId = '';
	let removeAll = false;

	for (const a of args) {
		if (a === '--all') {
			removeAll = true;
		} else if (!a.startsWith('-') && !modId) {
			modId = a.trim();
		} else {
			throw new Error(`Unknown option or argument for 'sauce module remove': ${a}`);
		}
	}

	if (
		!modId ||
		!VALID_MOD_ID_RE.test(modId) ||
		modId === '.' ||
		modId === '..' ||
		modId.includes('/') ||
		modId.includes('\\')
	) {
		throw new Error('Usage: sauce module remove <module-id> [--all]');
	}

	const dirs = resolveEnvDirs();
	const configDir = path.join(dirs.userConfigModules, modId);
	const dataDir = path.join(dirs.userDataModules, modId);
	const removed = [];

	const configExists = fsSync.existsSync(configDir);
	const dataExists = fsSync.existsSync(dataDir);

	if (configExists) {
		await fs.rm(configDir, { recursive: true, force: true });
		removed.push(configDir);
	}
	if (dataExists && (removeAll || !configExists)) {
		await fs.rm(dataDir, { recursive: true, force: true });
		removed.push(dataDir);
	}

	if (removed.length === 0) {
		throw new Error(`Module "${modId}" is not installed in userspace roots.`);
	}

	const cacheEntry = path.join(dirs.compiledCacheDir, safeCacheId(modId));
	await fs.rm(cacheEntry, { recursive: true, force: true });

	const fallbackExists = await hasRemainingModuleCopy(modId, dirs);
	if (fallbackExists) {
		await notifyRunningDaemon('host', 'reload', [modId], 600);
	} else {
		await notifyRunningDaemon('host', 'disable', [modId], 600);
		await removeModuleFromUserSettings(dirs.userConfigDir, modId);
	}

	console.log(`[sauce] Removed userspace module "${modId}" (${removed.join(', ')})`);
	return { id: modId, removed };
}

async function scanModuleSourcesForGtkLeaks(modDir) {
	const leaks = [];
	const walk = async (dir) => {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const ent of entries) {
			if (!ent.name || ent.name.startsWith('.') || SKIP_DOCTOR_DIRS.has(ent.name)) continue;
			const full = path.join(dir, ent.name);
			if (ent.isDirectory()) {
				await walk(full);
			} else if (/\.(?:svelte|ts|js|mjs)$/i.test(ent.name)) {
				const text = await fs.readFile(full, 'utf8');
				const codeOnly = stripComments(text);
				BANNED_GTK_LEAK_RE.lastIndex = 0;
				let m;
				while ((m = BANNED_GTK_LEAK_RE.exec(codeOnly)) !== null) {
					leaks.push({
						file: path.relative(modDir, full).replace(/\\/g, '/'),
						match: m[0].trim()
					});
				}
			}
		}
	};
	await walk(modDir);
	return leaks;
}

/**
 * Inspects drop-in module roots for manifest validity, entrypoints, banned GTK leaks, and cache health.
 */
export async function cmdModuleDoctor(args = []) {
	let targetId = '';
	let jsonOut = false;

	for (const a of args) {
		if (a === '--json') {
			jsonOut = true;
		} else if (!a.startsWith('-') && !targetId) {
			targetId = a.trim();
		} else {
			throw new Error(`Unknown option or argument for 'sauce module doctor': ${a}`);
		}
	}

	const dirs = resolveEnvDirs();
	const rawRoots = [
		dirs.userConfigModules,
		dirs.userDataModules,
		dirs.systemModules,
		dirs.shippedModules
	];
	const roots = [];
	for (const r of rawRoots) {
		const resolved = path.resolve(r);
		if (!roots.includes(resolved)) roots.push(resolved);
	}

	const discovered = new Map();
	for (const rootDir of roots) {
		if (!fsSync.existsSync(rootDir)) continue;
		const entries = await fs.readdir(rootDir, { withFileTypes: true });
		for (const ent of entries) {
			if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
			if (targetId && ent.name !== targetId) continue;
			if (!discovered.has(ent.name)) {
				discovered.set(ent.name, { id: ent.name, rootDir, modDir: path.join(rootDir, ent.name) });
			}
		}
	}

	const results = [];
	for (const modId of [...discovered.keys()].sort()) {
		const { modDir } = discovered.get(modId);
		const issues = [];
		const warnings = [];

		const manifestPath = path.join(modDir, 'manifest.json');
		let manifestValid = false;
		if (!fsSync.existsSync(manifestPath)) {
			issues.push('Missing manifest.json');
		} else {
			try {
				const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
					issues.push('manifest.json must be a JSON object');
				} else {
					const mId = typeof parsed.id === 'string' ? parsed.id.trim() : modId;
					const api = parsed.apiVersion ?? 1;
					if (mId !== modId) {
						issues.push(`manifest.id "${mId}" does not match directory "${modId}"`);
					} else if (api !== 1) {
						issues.push(`Unsupported apiVersion ${String(api)} (expected 1)`);
					} else {
						manifestValid = true;
					}
				}
			} catch (err) {
				issues.push(`Invalid manifest.json: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		const entrypoint = findEntrypointInDir(modDir);
		if (!entrypoint) {
			issues.push(`Missing entrypoint (${DROPIN_ENTRY_CANDIDATES.join(', ')})`);
		}

		const leaks = await scanModuleSourcesForGtkLeaks(modDir);
		for (const leak of leaks) {
			issues.push(`Banned GTK/GI usage in ${leak.file}: ${leak.match}`);
		}

		let cacheStatus = 'uncompiled';
		const metaPath = path.join(dirs.compiledCacheDir, safeCacheId(modId), '.meta.json');
		if (entrypoint === 'index.mjs') {
			const mjsText = await fs.readFile(path.join(modDir, 'index.mjs'), 'utf8');
			if (!/#(?:ui|host|sys|kit|gtk)\b|\bsvelte\b/.test(mjsText)) {
				cacheStatus = 'prebuilt';
			}
		}
		if (cacheStatus === 'uncompiled' && fsSync.existsSync(metaPath)) {
			try {
				const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
				if (
					meta?.abiStamp === SHELL_RUNTIME_ABI_STAMP &&
					typeof meta?.entryOut === 'string' &&
					fsSync.existsSync(meta.entryOut)
				) {
					cacheStatus = 'cached';
				} else {
					cacheStatus = 'stale';
					warnings.push('Compiled cache ABI/entry is stale and will recompile on next load');
				}
			} catch {
				cacheStatus = 'stale';
				warnings.push('Corrupt compiled cache metadata (.meta.json)');
			}
		}

		results.push({
			id: modId,
			path: modDir,
			ok: issues.length === 0,
			manifestValid,
			entrypoint,
			cacheStatus,
			issues,
			warnings
		});
	}

	if (targetId && results.length === 0) {
		const report = {
			ok: false,
			checked: 0,
			unhealthy: 1,
			modules: [],
			error: `Module "${targetId}" not found in any module root.`
		};
		console.log(jsonOut ? JSON.stringify(report, null, 2) : `[sauce] ${report.error}`);
		return report;
	}

	const unhealthy = results.filter((r) => !r.ok).length;
	const report = {
		ok: unhealthy === 0,
		checked: results.length,
		unhealthy,
		modules: results
	};

	if (jsonOut) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		for (const mod of results) {
			const tag = mod.ok ? 'OK' : 'FAIL';
			console.log(
				`[${tag}] ${mod.id} (${mod.entrypoint ?? 'no-entry'}, cache=${mod.cacheStatus}) - ${mod.path}`
			);
			for (const issue of mod.issues) console.log(`       error: ${issue}`);
			for (const warn of mod.warnings) console.log(`       warn: ${warn}`);
		}
		console.log(`[sauce] Module doctor checked ${results.length} module(s): ${unhealthy} unhealthy.`);
	}

	return report;
}
