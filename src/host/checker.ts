/**
 * Layer-1 Host System & Runtime Checker (`runHostChecker`).
 *
 * Strictly Layer-1 pure:
 * - ZERO desktop feature, compositor, daemon, PAM, or OSK knowledge hardcoded here.
 * - Core checks cover ONLY Layer-1 invariants:
 *   - `environment`: `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` (non-`/tmp`), `XDG_CURRENT_DESKTOP`
 *   - `native`: `libgtk4-layer-shell.so`, `dist/shell`, `dist/native/libwayland_blur.so`,
 *     plus ONLY `dist/manifest.json` `native[]` helpers owned by currently active modules
 *   - `security`: IPC socket path (never `/tmp`) & `0600` permissions
 *   - `config`: `config.kdl` syntax/validation + active module & capability graph
 * - Domain-specific checks (`binaries`, `daemons`, and custom `check()` hooks) are contributed
 *   exclusively by the active modules themselves.
 * - D-Bus `NameHasOwner` probes are strictly passive and ASYNC (never `call_sync` on GTK main thread).
 */

import {
	invalidateBinaryCache,
	probeDeclaredBinaries,
	type DeclaredBinarySource
} from './binaries.ts';
import {
	getDefaultHostConfigPath,
	getEnabledRootModuleIds,
	loadHostConfig,
	type HostConfig
} from './config.ts';
import {
	fileExistsSync,
	findProgramInPathSync,
	getEnv,
	getHostGI,
	getNodeBuiltin,
	getUserRuntimeDir,
	isExecutableSync,
	readTextFileSync,
	statModeSync
} from './env.ts';
import type { CapabilitySummary } from './registry.ts';
import type {
	DbusServiceDependency,
	DoctorCheck,
	DoctorReport,
	DoctorStatus
} from './types.ts';

/** Passive D-Bus dependency paired with its declaring active module ID. */
export interface DeclaredDbusServiceSource {
	readonly ownerId: string;
	readonly dep: DbusServiceDependency;
}

/** Injectable platform adapters for deterministic headless unit testing of {@link runHostChecker}. */
export interface HostCheckerAdapters {
	getEnv?: (key: string) => string | undefined;
	getRuntimeDir?: () => string | undefined;
	fileExists?: (filePath: string) => boolean;
	isExecutable?: (filePath: string) => boolean;
	statMode?: (filePath: string) => number | null;
	findProgram?: (name: string) => string | null;
	readFile?: (filePath: string) => string | null;
	/**
	 * Passive D-Bus name ownership check (`true` = owned, `false` = absent, `null` = probe unavailable).
	 */
	checkDbusName?: (bus: 'system' | 'session', name: string) => Promise<boolean | null> | boolean | null;
}

/** Options accepted by {@link runHostChecker}. */
export interface HostCheckerOptions {
	/** Root directory of the shell project / installation (for locating `dist/manifest.json` & `dist/shell`). */
	projectRoot?: string;
	/** Path to `config.kdl` (defaults to `~/.config/shell/config.kdl`). */
	configPath?: string;
	/** Explicit IPC socket path override (defaults to `$SHELL_IPC_SOCK` or `${XDG_RUNTIME_DIR}/shell.sock`). */
	socketPath?: string;
	/** Live host config snapshot (when invoked from a running `ShellHost`). */
	activeConfig?: HostConfig;
	/** Live active module IDs (when invoked from a running `ShellHost`). */
	activeModules?: readonly string[];
	/** Live active service capabilities bound by active modules. */
	activeCapabilities?: readonly CapabilitySummary[];
	/** External binary dependencies declared by active modules. */
	declaredBinaries?: readonly DeclaredBinarySource[];
	/** Passive D-Bus daemon dependencies declared by active modules. */
	declaredDbusServices?: readonly DeclaredDbusServiceSource[];
	/** Additional diagnostic checks returned by active modules' own `check()` hooks. */
	contributedChecks?: readonly DoctorCheck[];
	/** Platform check adapters (injectable for tests). */
	adapters?: HostCheckerAdapters;
}

/** Backwards-compatible aliases for legacy `doctor` imports. */
export type HostDoctorAdapters = HostCheckerAdapters;
export type HostDoctorOptions = HostCheckerOptions;
export type CheckerReport = DoctorReport;
export type CheckerCheck = DoctorCheck;
export type CheckerStatus = DoctorStatus;

interface CompiledManifestNativeEntry {
	name: string;
	owner?: string;
	path: string;
	optional?: boolean;
	description?: string;
}

interface CompiledManifestShape {
	native?: CompiledManifestNativeEntry[];
}

const LAYER_SHELL_PATHS = [
	'/usr/lib64/libgtk4-layer-shell.so',
	'/usr/lib/libgtk4-layer-shell.so',
	'/usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so',
	'/usr/lib/aarch64-linux-gnu/libgtk4-layer-shell.so'
] as const;

/**
 * Passive, strictly non-blocking D-Bus `NameHasOwner` query that NEVER auto-activates a daemon.
 * Uses async `Gio.DBusConnection.call()` in GJS (zero main-loop stalls) or async `gdbus` in Node.js.
 */
async function defaultCheckDbusName(
	bus: 'system' | 'session',
	name: string
): Promise<boolean | null> {
	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	if (Gio?.DBus && GLib?.Variant) {
		try {
			const conn = bus === 'system' ? Gio.DBus.system : Gio.DBus.session;
			if (!conn) return null;
			return await new Promise<boolean | null>((resolve) => {
				try {
					conn.call(
						'org.freedesktop.DBus',
						'/org/freedesktop/DBus',
						'org.freedesktop.DBus',
						'NameHasOwner',
						new GLib.Variant('(s)', [name]),
						new GLib.VariantType('(b)'),
						Gio.DBusCallFlags.NONE,
						500,
						null,
						(c: any, res: any) => {
							try {
								const reply = c.call_finish(res);
								const [owned] = reply.deep_unpack();
								resolve(Boolean(owned));
							} catch {
								resolve(null);
							}
						}
					);
				} catch {
					resolve(null);
				}
			});
		} catch {
			return null;
		}
	}

	const cp = getNodeBuiltin<typeof import('node:child_process')>('node:child_process');
	if (cp && findProgramInPathSync('gdbus')) {
		return await new Promise<boolean | null>((resolve) => {
			try {
				cp.execFile(
					'gdbus',
					[
						'call',
						bus === 'system' ? '--system' : '--session',
						'--dest',
						'org.freedesktop.DBus',
						'--object-path',
						'/org/freedesktop/DBus',
						'--method',
						'org.freedesktop.DBus.NameHasOwner',
						name
					],
					{ encoding: 'utf8', timeout: 750 },
					(err, stdout) => {
						if (!err && typeof stdout === 'string') {
							if (stdout.includes('true')) {
								resolve(true);
								return;
							}
							if (stdout.includes('false')) {
								resolve(false);
								return;
							}
						}
						resolve(null);
					}
				);
			} catch {
				resolve(null);
			}
		});
	}

	return null;
}

function detectProjectRoot(fileExists: (p: string) => boolean): string {
	const prog = (globalThis as Record<string, any>).imports?.system?.programPath;
	if (typeof prog === 'string' && prog) {
		const dir = prog.replace(/\/[^/]+$/, '').replace(/\/+$/, '');
		const parent = dir.replace(/\/[^/]+$/, '').replace(/\/+$/, '');
		if (parent && parent !== dir) {
			if (
				fileExists(`${parent}/dist/manifest.json`) ||
				fileExists(`${parent}/package.json`) ||
				dir.endsWith('/dist') ||
				fileExists(`${parent}/dist/sauce`) ||
				fileExists(`${parent}/bin/sauce`) ||
				fileExists(`${parent}/dist/shell`) ||
				fileExists(`${parent}/bin/shell`)
			) {
				return parent;
			}
		}
		if (dir) return dir;
	}
	const proc = (globalThis as Record<string, any>).process;
	if (typeof proc?.cwd === 'function') {
		const cwd = String(proc.cwd()).replace(/\/+$/, '');
		if (fileExists(`${cwd}/package.json`) || fileExists(`${cwd}/dist/manifest.json`)) {
			return cwd;
		}
	}
	return '.';
}

function formatOctalMode(mode: number): string {
	return `0${mode.toString(8).padStart(3, '0')}`;
}

function readCompiledManifest(
	projectRoot: string,
	readFile: (p: string) => string | null
): CompiledManifestShape | null {
	const raw = readFile(`${projectRoot}/dist/manifest.json`);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as CompiledManifestShape;
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Checks whether a manifest `native[]` entry's `owner` (`module:<id>`)
 * is active in the current host module graph.
 */
function isManifestOwnerActive(
	owner: string | undefined,
	activeModules: readonly string[] | undefined,
	activeCapabilities: readonly CapabilitySummary[] | undefined
): boolean {
	if (!owner) return true;
	if (!activeModules) return false;

	if (owner.startsWith('module:')) {
		const modId = owner.slice('module:'.length);
		return activeModules.includes(modId);
	}
	return Boolean(
		activeModules.includes(owner) ||
			activeCapabilities?.some((c) => c.key === owner || c.moduleId === owner)
	);
}

/**
 * Executes Layer-1 Host diagnostic checks plus checks contributed by active modules & providers.
 */
export async function runHostChecker(opts: HostCheckerOptions = {}): Promise<DoctorReport> {
	const a = opts.adapters ?? {};
	const readEnv = a.getEnv ?? getEnv;
	const readRuntimeDir = a.getRuntimeDir ?? getUserRuntimeDir;
	const exists = a.fileExists ?? fileExistsSync;
	const isExec = a.isExecutable ?? isExecutableSync;
	const statMode = a.statMode ?? statModeSync;
	const findProgram = a.findProgram ?? findProgramInPathSync;
	const readFile = a.readFile ?? readTextFileSync;
	const checkDbusName = a.checkDbusName ?? defaultCheckDbusName;

	const projectRoot = (opts.projectRoot ?? detectProjectRoot(exists)).replace(/\/+$/, '');
	const checks: DoctorCheck[] = [];

	// -------------------------------------------------------------------------
	// 1. Core Wayland / XDG environment checks (zero compositor hardcoding)
	// -------------------------------------------------------------------------
	const waylandDisplay = readEnv('WAYLAND_DISPLAY');
	checks.push({
		id: 'env.wayland-display',
		category: 'environment',
		name: 'WAYLAND_DISPLAY',
		status: waylandDisplay ? 'ok' : 'fail',
		message: waylandDisplay
			? `Wayland display active (${waylandDisplay})`
			: 'WAYLAND_DISPLAY is not set',
		hint: waylandDisplay ? undefined : 'Launch the shell from inside a Wayland compositor session.'
	});

	const runtimeDir = readRuntimeDir();
	const isTmpRuntime = Boolean(
		runtimeDir && (runtimeDir === '/tmp' || runtimeDir.startsWith('/tmp/'))
	);
	checks.push({
		id: 'env.xdg-runtime-dir',
		category: 'environment',
		name: 'XDG_RUNTIME_DIR',
		status: !runtimeDir ? 'fail' : isTmpRuntime ? 'fail' : 'ok',
		message: !runtimeDir
			? 'XDG_RUNTIME_DIR is not set'
			: isTmpRuntime
				? `XDG_RUNTIME_DIR points to world-writable /tmp (${runtimeDir})`
				: `Secure runtime directory set (${runtimeDir})`,
		hint:
			!runtimeDir || isTmpRuntime
				? 'Ensure pam_systemd or your session manager sets XDG_RUNTIME_DIR to /run/user/<uid> (mode 0700).'
				: undefined
	});

	const currentDesktop = readEnv('XDG_CURRENT_DESKTOP');
	checks.push({
		id: 'env.desktop-session',
		category: 'environment',
		name: 'XDG_CURRENT_DESKTOP',
		status: currentDesktop ? 'ok' : 'info',
		message: currentDesktop
			? `Desktop session: ${currentDesktop}`
			: 'XDG_CURRENT_DESKTOP is not set'
	});

	// -------------------------------------------------------------------------
	// 2. Core native runtime + active-owner manifest helpers only
	// -------------------------------------------------------------------------
	const ldPreload = readEnv('LD_PRELOAD') ?? '';
	const layerShellInPreload = ldPreload.includes('libgtk4-layer-shell.so');
	const foundLayerShellPath = LAYER_SHELL_PATHS.find((p) => exists(p));
	checks.push({
		id: 'native.gtk4-layer-shell',
		category: 'native',
		name: 'libgtk4-layer-shell.so',
		status: layerShellInPreload || foundLayerShellPath ? 'ok' : 'fail',
		message: layerShellInPreload
			? 'libgtk4-layer-shell.so is active in LD_PRELOAD'
			: foundLayerShellPath
				? `Found ${foundLayerShellPath}`
				: 'libgtk4-layer-shell.so not found',
		detail: foundLayerShellPath ?? (layerShellInPreload ? ldPreload : undefined),
		hint:
			layerShellInPreload || foundLayerShellPath
				? undefined
				: 'Install gtk4-layer-shell so layer-shell surfaces can anchor properly.'
	});

	const cliCandidates = [
		`${projectRoot}/dist/sauce`,
		`${projectRoot}/bin/sauce`,
		`${projectRoot}/dist/shell`,
		`${projectRoot}/bin/shell`
	];
	const foundCliPath =
		cliCandidates.find((p) => isExec(p)) ?? findProgram('sauce') ?? findProgram('shell');
	checks.push({
		id: 'native.cli',
		category: 'native',
		name: 'sauce CLI (native C)',
		status: foundCliPath ? 'ok' : 'warn',
		message: foundCliPath
			? `Unified native CLI present (${foundCliPath})`
			: `Native CLI not built at ${cliCandidates[0]}`,
		hint: foundCliPath ? undefined : 'Run `npm run build` to compile dist/sauce.'
	});

	const blurCandidates = [
		`${projectRoot}/dist/native/libwayland_blur.so`,
		`${projectRoot}/native/libwayland_blur.so`
	];
	const foundBlurPath = blurCandidates.find((p) => exists(p)) ?? null;
	const hasBlur = Boolean(foundBlurPath) || ldPreload.includes('libwayland_blur.so');
	checks.push({
		id: 'native.wayland-blur',
		category: 'native',
		name: 'dist/native/libwayland_blur.so',
		status: hasBlur ? 'ok' : 'warn',
		message: foundBlurPath
			? `Found ${foundBlurPath}`
			: hasBlur
				? 'libwayland_blur.so is active in LD_PRELOAD'
				: 'Optional Wayland backdrop blur library not built',
		hint: hasBlur ? undefined : 'Run `shell build` to compile core native Wayland blur.'
	});

	// Check ONLY manifest-declared native helpers owned by currently active modules!
	const manifest = readCompiledManifest(projectRoot, readFile);
	if (manifest && Array.isArray(manifest.native)) {
		for (const helper of manifest.native) {
			if (!helper?.name || !helper?.path) continue;
			if (!isManifestOwnerActive(helper.owner, opts.activeModules, opts.activeCapabilities)) {
				continue;
			}
			const fullPath = helper.path.startsWith('/')
				? helper.path
				: `${projectRoot}/${helper.path}`;
			const present = isExec(fullPath);
			const missingStatus: DoctorStatus = helper.optional === false ? 'warn' : 'info';
			checks.push({
				id: `native.${helper.name}`,
				category: 'native',
				name: helper.name,
				status: present ? 'ok' : missingStatus,
				message: present
					? `Executable present (${fullPath})`
					: `Not found at ${fullPath}${helper.description ? ` (${helper.description})` : ''}`,
				detail: helper.owner ? `owner: ${helper.owner}` : undefined,
				hint: present ? undefined : 'Run `shell build` to compile active native helpers.'
			});
		}
	}

	// -------------------------------------------------------------------------
	// 3. External binary dependencies declared by active modules
	// -------------------------------------------------------------------------
	if (!a.findProgram) {
		invalidateBinaryCache();
	}
	const binaryDecls: DeclaredBinarySource[] = [...(opts.declaredBinaries ?? [])];
	const binarySummary = probeDeclaredBinaries(binaryDecls, findProgram);
	for (const entry of binarySummary.entries) {
		const altNote = entry.alternatives.length > 0 ? ` (or ${entry.alternatives.join(', ')})` : '';
		checks.push({
			id: `binary.${entry.bin}`,
			category: 'binaries',
			name: `${entry.bin}${altNote}`,
			status: entry.available ? 'ok' : entry.required ? 'warn' : 'info',
			message: entry.available
				? `Found ${entry.resolvedName ?? entry.bin} (${entry.path})`
				: entry.fallback
					? `Not found — ${entry.fallback}`
					: `Not found${entry.purpose ? ` (${entry.purpose})` : ''}`,
			detail: `declared by: ${entry.declaredBy.join(', ')}`
		});
	}

	// -------------------------------------------------------------------------
	// 4. Core IPC security checks
	// -------------------------------------------------------------------------
	const socketPath =
		opts.socketPath ??
		readEnv('SHELL_IPC_SOCK') ??
		(runtimeDir ? `${runtimeDir.replace(/\/+$/, '')}/shell.sock` : '');

	const socketInTmp = Boolean(
		socketPath && (socketPath === '/tmp' || socketPath.startsWith('/tmp/'))
	);
	checks.push({
		id: 'security.ipc-socket-path',
		category: 'security',
		name: 'IPC Socket Location',
		status: !socketPath ? 'warn' : socketInTmp ? 'fail' : 'ok',
		message: !socketPath
			? 'Could not determine IPC socket path (XDG_RUNTIME_DIR unset)'
			: socketInTmp
				? `Insecure IPC socket path inside /tmp (${socketPath})`
				: `IPC socket resides in private runtime directory (${socketPath})`,
		hint: socketInTmp
			? 'Never place the shell IPC socket in /tmp; use XDG_RUNTIME_DIR (/run/user/<uid>/shell.sock).'
			: undefined
	});

	if (socketPath && !socketInTmp) {
		const mode = statMode(socketPath);
		if (mode === null) {
			checks.push({
				id: 'security.ipc-socket-mode',
				category: 'security',
				name: 'IPC Socket Permissions',
				status: 'info',
				message: `IPC socket does not exist yet (${socketPath})`,
				detail: 'Permissions will be verified as 0600 once the shell daemon is listening.'
			});
		} else {
			const groupOrOther = (mode & 0o077) !== 0;
			checks.push({
				id: 'security.ipc-socket-mode',
				category: 'security',
				name: 'IPC Socket Permissions',
				status: groupOrOther ? 'fail' : 'ok',
				message: groupOrOther
					? `IPC socket has overly permissive mode ${formatOctalMode(mode)} (expected 0600)`
					: `IPC socket permissions strictly private (${formatOctalMode(mode)})`,
				hint: groupOrOther ? `Run \`chmod 0600 "${socketPath}"\` or restart the shell.` : undefined
			});
		}
	}

	// -------------------------------------------------------------------------
	// 5. Config & active graph checks
	// -------------------------------------------------------------------------
	const cfgPath = opts.configPath ?? getDefaultHostConfigPath();
	const cfgResult = loadHostConfig(cfgPath, { readFile });
	if (!cfgResult.exists) {
		checks.push({
			id: 'config.file',
			category: 'config',
			name: 'config.kdl',
			status: 'info',
			message: `No user config at ${cfgPath} (using default host config)`
		});
	} else if (!cfgResult.ok) {
		const first = cfgResult.errors[0];
		checks.push({
			id: 'config.file',
			category: 'config',
			name: 'config.kdl',
			status: 'fail',
			message: `Config parse failed with ${cfgResult.errors.length} error(s)`,
			detail: first ? `${first.file}${first.line ? `:${first.line}` : ''}: ${first.message}` : undefined
		});
	} else if (cfgResult.warnings.length > 0) {
		checks.push({
			id: 'config.file',
			category: 'config',
			name: 'config.kdl',
			status: 'warn',
			message: `Config parsed with ${cfgResult.warnings.length} warning(s) (mode="${cfgResult.config.mode}")`,
			detail: cfgResult.warnings.map((w) => w.message).join('; ')
		});
	} else {
		checks.push({
			id: 'config.file',
			category: 'config',
			name: 'config.kdl',
			status: 'ok',
			message: `Config valid (mode="${cfgResult.config.mode}", ${cfgResult.includedFiles.length} include(s))`,
			detail: cfgPath
		});
	}

	const effectiveConfig = opts.activeConfig ?? cfgResult.config;
	const modulesList = opts.activeModules
		? [...opts.activeModules]
		: getEnabledRootModuleIds(effectiveConfig);
	const capabilitiesList = (opts.activeCapabilities ?? []).map(
		(c) => `${c.key}=${c.moduleId}(${c.source})`
	);

	checks.push({
		id: 'config.active-graph',
		category: 'config',
		name: 'Active Modules',
		status: 'ok',
		message: `${modulesList.length} module(s), ${capabilitiesList.length} capability binding(s)`,
		detail: [
			`modules: ${modulesList.length > 0 ? modulesList.join(', ') : '(none)'}`,
			`capabilities: ${capabilitiesList.length > 0 ? capabilitiesList.join(', ') : '(none)'}`
		].join(' | ')
	});

	// -------------------------------------------------------------------------
	// 6. Passive D-Bus services declared ONLY by active modules
	// -------------------------------------------------------------------------
	const dbusMap = new Map<
		string,
		{ dep: DbusServiceDependency; owners: Set<string> }
	>();
	const addDbusDecl = (ownerId: string, dep: DbusServiceDependency) => {
		const key = `${dep.bus}:${dep.dbusName}`;
		const existing = dbusMap.get(key);
		if (existing) {
			existing.owners.add(ownerId);
			if (dep.required && !existing.dep.required) {
				existing.dep = { ...existing.dep, required: true };
			}
		} else {
			dbusMap.set(key, { dep, owners: new Set([ownerId]) });
		}
	};

	for (const src of opts.declaredDbusServices ?? []) {
		addDbusDecl(src.ownerId, src.dep);
	}

	const dbusResults = await Promise.all(
		[...dbusMap.values()].map(async ({ dep, owners }) => ({
			dep,
			owners: [...owners],
			present: await checkDbusName(dep.bus, dep.dbusName)
		}))
	);

	for (const { dep, owners, present } of dbusResults) {
		const missingStatus: DoctorStatus = dep.required ? 'warn' : 'info';
		const purposeNote = dep.purpose ? ` (${dep.purpose})` : '';
		checks.push({
			id: dep.id ?? `daemon.${dep.dbusName}`,
			category: 'daemons',
			name: dep.name,
			status: present === true ? 'ok' : missingStatus,
			message:
				present === true
					? `${dep.dbusName} active on ${dep.bus} bus`
					: present === false
						? `${dep.dbusName} not running${purposeNote}`
						: `D-Bus probe unavailable for ${dep.dbusName}${purposeNote}`,
			detail: `declared by: ${owners.join(', ')}`
		});
	}

	// -------------------------------------------------------------------------
	// 7. Module- & Provider-contributed self-checks
	// -------------------------------------------------------------------------
	for (const extra of opts.contributedChecks ?? []) {
		checks.push(extra);
	}

	const summary = {
		ok: checks.filter((c) => c.status === 'ok').length,
		warn: checks.filter((c) => c.status === 'warn').length,
		fail: checks.filter((c) => c.status === 'fail').length,
		info: checks.filter((c) => c.status === 'info').length
	};

	return {
		ok: summary.fail === 0,
		timestamp: new Date().toISOString(),
		summary,
		binaries: {
			available: binarySummary.available,
			missing: binarySummary.missing
		},
		checks
	};
}

/** Formats a {@link DoctorReport} into a human-readable CLI diagnostic table. */
export function formatCheckerReport(report: DoctorReport): string {
	const badges: Record<DoctorStatus, string> = {
		ok: '[OK]  ',
		warn: '[WARN]',
		fail: '[FAIL]',
		info: '[INFO]'
	};
	const lines: string[] = [
		`Shell Checker (${report.ok ? 'PASS' : 'FAIL'}) — ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.info} info`
	];

	let lastCat = '';
	for (const c of report.checks) {
		if (c.category !== lastCat) {
			lastCat = c.category;
			lines.push('', `== ${lastCat.toUpperCase()} ==`);
		}
		lines.push(`  ${badges[c.status]} ${c.name}: ${c.message}`);
		if (c.detail) lines.push(`           ${c.detail}`);
		if (c.hint) lines.push(`           hint: ${c.hint}`);
	}

	return lines.join('\n');
}

/** Backwards-compatible aliases for legacy callers (`doctor` -> `checker`). */
export const runHostDoctor = runHostChecker;
export const formatDoctorReport = formatCheckerReport;
