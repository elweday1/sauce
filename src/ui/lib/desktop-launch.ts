/**
 * Shared Systemd-Isolated Desktop Application Launcher (`src/ui/lib/desktop-launch.ts`).
 *
 * Launches `.desktop` apps, desktop actions, file associations, and bare executables as
 * transient `systemd-run --user --no-block --collect --slice=app.slice` services so:
 * - `systemd --user` itself forks & execs the app straight inside `app.slice` from PID-zero
 *   (ZERO `--scope` fork-then-move race that traps Electron/Chromium zygotes, GPU processes,
 *   or renderers inside `sauce.service`'s cgroup!).
 * - Launched apps NEVER inherit `sauce.service`'s `MemoryHigh / MemoryMax` cap.
 * - Restarting or killing `sauce.service` NEVER kills user applications.
 * - Shell's `LD_PRELOAD` and temp `FONTCONFIG_FILE` never leak into child applications.
 * - Wayland `XDG_ACTIVATION_TOKEN` / `DESKTOP_STARTUP_ID` is forwarded for compositor focus.
 */

import { execAsync, getGI } from '#gtk';

export interface DesktopLaunchOptions {
	/** Desktop ID or app ID used to name the transient systemd scope unit. */
	appId: string;
	/** Optional `Gio.DesktopAppInfo` / `Gio.AppInfo` instance. */
	appInfo?: any;
	/** Optional `[Desktop Action <actionId>]` identifier to execute instead of default `Exec`. */
	actionId?: string;
	/** Optional file paths or URIs to expand into `%f / %F / %u / %U`. */
	files?: readonly string[];
	/** Fallback executable/commandline if `appInfo` is unavailable or has no `Exec`. */
	fallbackExec?: string;
}

const TERMINAL_CANDIDATES = ['foot', 'ghostty', 'kitty', 'wezterm', 'alacritty', 'xterm'];

function isUri(s: string): boolean {
	return /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
}

function toUri(s: string): string {
	return isUri(s) ? s : `file://${encodeURI(s)}`;
}

function readDesktopActionExec(appInfo: any, actionId: string): string | null {
	const GLib = getGI('GLib', '2.0');
	const filename =
		typeof appInfo?.get_filename === 'function' ? String(appInfo.get_filename() ?? '').trim() : '';
	if (!filename || !GLib?.KeyFile) return null;
	try {
		const kf = new GLib.KeyFile();
		kf.load_from_file(filename, GLib.KeyFileFlags?.NONE ?? 0);
		const group = `Desktop Action ${actionId}`;
		if (typeof kf.has_group === 'function' && !kf.has_group(group)) return null;
		const execVal = kf.get_string(group, 'Exec');
		return typeof execVal === 'string' && execVal.trim() ? execVal.trim() : null;
	} catch {
		return null;
	}
}

function resolveTerminalPrefix(GLib: any): string[] | null {
	const envTerm = String(GLib?.getenv?.('TERMINAL') ?? '').trim();
	const candidates = envTerm ? [envTerm, ...TERMINAL_CANDIDATES] : TERMINAL_CANDIDATES;
	for (const term of candidates) {
		const bin = GLib?.find_program_in_path?.(term);
		if (!bin) continue;
		const base = term.split('/').pop() ?? term;
		if (base === 'wezterm') return [bin, 'start', '--'];
		if (base === 'kitty') return [bin, '--'];
		return [bin, '-e'];
	}
	return null;
}

function expandDesktopExecArgv(
	GLib: any,
	cmdline: string,
	files: readonly string[],
	appInfo?: any
): string[] {
	let parsed: any;
	try {
		parsed = GLib.shell_parse_argv(cmdline);
	} catch {
		return [];
	}
	const ok = Array.isArray(parsed) ? Boolean(parsed[0]) : false;
	const rawArgv = Array.isArray(parsed) && Array.isArray(parsed[1]) ? (parsed[1] as string[]) : [];
	if (!ok || rawArgv.length === 0) return [];

	const argv: string[] = [];
	let usedFiles = false;
	for (const token of rawArgv) {
		if (token === '%f' || token === '%F' || token === '%u' || token === '%U') {
			if (files.length > 0) {
				usedFiles = true;
				if (token === '%f') argv.push(files[0]);
				else if (token === '%F') argv.push(...files);
				else if (token === '%u') argv.push(toUri(files[0]));
				else argv.push(...files.map(toUri));
			}
			continue;
		}
		if (token === '%i' || token === '%c' || token === '%k') {
			continue;
		}
		const cleaned = token.replace(/%[uUfFick]/g, '').replace(/%%/g, '%');
		if (cleaned.length > 0 || !/%[uUfFick]/.test(token)) {
			argv.push(cleaned);
		}
	}
	if (files.length > 0 && !usedFiles) {
		argv.push(...files);
	}

	const needsTerminal =
		typeof appInfo?.get_boolean === 'function' ? Boolean(appInfo.get_boolean('Terminal')) : false;
	if (needsTerminal && argv.length > 0) {
		const termPrefix = resolveTerminalPrefix(GLib);
		if (termPrefix) {
			return [...termPrefix, ...argv];
		}
	}
	return argv;
}

export function spawnInAppScope(
	appId: string,
	argvInput: string | readonly string[],
	options?: { appInfo?: any; cwd?: string | null }
): boolean {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	const Gdk = getGI('Gdk', '4.0');
	if (!GLib?.find_program_in_path || !Gio?.SubprocessLauncher) return false;

	const argv =
		typeof argvInput === 'string'
			? expandDesktopExecArgv(GLib, argvInput, [])
			: argvInput;
	if (argv.length === 0) return false;

	const systemdRun = GLib.find_program_in_path('systemd-run');
	if (!systemdRun) return false;

	const sanitizedId =
		appId
			.replace(/\.desktop$/i, '')
			.replace(/[^a-zA-Z0-9_.-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48) || 'desktop';
	const rand = Math.random().toString(36).slice(2, 10);
	const unit = `app-${sanitizedId}-${rand}.service`;
	const appInfo = options?.appInfo;

	try {
		const flags =
			(Gio.SubprocessFlags?.STDOUT_SILENCE ?? 0) |
			(Gio.SubprocessFlags?.STDERR_SILENCE ?? 0);
		const launcher = new Gio.SubprocessLauncher({ flags });
		launcher.unsetenv?.('LD_PRELOAD');
		launcher.unsetenv?.('FONTCONFIG_FILE');

		const systemdArgs: string[] = [
			systemdRun,
			'--user',
			'--no-block',
			'--collect',
			'--slice=app.slice',
			`--unit=${unit}`,
			'--property=Type=exec',
			'--property=KillMode=process'
		];

		// Forward Wayland XDG activation token into the transient service environment
		try {
			const launchCtx = Gdk?.Display?.get_default?.()?.get_app_launch_context?.();
			if (launchCtx && appInfo && typeof launchCtx.get_startup_notify_id === 'function') {
				const token = String(launchCtx.get_startup_notify_id(appInfo, []) ?? '').trim();
				if (token) {
					systemdArgs.push(`--setenv=XDG_ACTIVATION_TOKEN=${token}`);
					systemdArgs.push(`--setenv=DESKTOP_STARTUP_ID=${token}`);
				}
			}
		} catch {
			// non-fatal if compositor does not support activation tokens
		}

		// Forward display session vars explicitly in case systemd user env differs
		for (const key of ['WAYLAND_DISPLAY', 'DISPLAY', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE']) {
			const val = String(GLib.getenv?.(key) ?? '').trim();
			if (val) systemdArgs.push(`--setenv=${key}=${val}`);
		}

		const cwd =
			options?.cwd ??
			(typeof appInfo?.get_string === 'function' ? appInfo.get_string('Path') : null);
		if (typeof cwd === 'string' && cwd.trim()) {
			systemdArgs.push(`--working-directory=${cwd.trim()}`);
		}

		const proc = launcher.spawnv([...systemdArgs, '--', ...argv]);
		return Boolean(proc);
	} catch {
		return false;
	}
}

/** Opens a URL, file path, or directory via `xdg-open` inside its own `app.slice` scope. */
export function openUriInAppScope(target: string): void {
	const clean = String(target ?? '').trim();
	if (!clean) return;
	if (!spawnInAppScope('xdg-open', ['xdg-open', clean])) {
		void execAsync(['xdg-open', clean]).catch(() => {});
	}
}

function resolveDesktopAppInfo(appId: string, provided?: any): any | null {
	if (provided) return provided;
	const clean = String(appId ?? '').trim();
	if (!clean) return null;
	const GioUnix = getGI('GioUnix', '2.0');
	const Gio = getGI('Gio', '2.0');
	const Ctor = GioUnix?.DesktopAppInfo ?? Gio?.DesktopAppInfo;
	if (!Ctor?.new) return null;
	const candidates = clean.endsWith('.desktop')
		? [clean]
		: [clean, `${clean}.desktop`, `${clean.toLowerCase()}.desktop`];
	for (const cand of candidates) {
		try {
			const info = Ctor.new(cand);
			if (info) return info;
		} catch {
			// try next candidate
		}
	}
	return null;
}

/**
 * Launches a desktop application (or specific `.desktop` action) detached inside `app.slice`.
 * Falls back to `Gio.AppInfo.launch` / `launch_action` only when `systemd-run` is unavailable.
 */
export function launchDesktopApp(options: DesktopLaunchOptions): boolean {
	const { appId, actionId, fallbackExec } = options;
	const appInfo = resolveDesktopAppInfo(appId, options.appInfo);
	const cleanFiles = (options.files ?? []).map((f) => String(f ?? '').trim()).filter(Boolean);
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	const Gdk = getGI('Gdk', '4.0');

	// 1. Primary path: systemd-run --user --scope --collect --slice=app.slice
	if (GLib?.shell_parse_argv) {
		let cmdline = '';
		if (actionId && appInfo) {
			cmdline = readDesktopActionExec(appInfo, actionId) ?? '';
		}
		if (!cmdline && appInfo && typeof appInfo.get_commandline === 'function') {
			cmdline = String(appInfo.get_commandline() ?? '').trim();
		}
		if (!cmdline && fallbackExec) {
			cmdline = fallbackExec.trim();
		}
		if (cmdline) {
			const argv = expandDesktopExecArgv(GLib, cmdline, cleanFiles, appInfo);
			if (
				argv.length > 0 &&
				spawnInAppScope(actionId ? `${appId}-${actionId}` : appId, argv, { appInfo })
			) {
				return true;
			}
		}
	}

	// 2. Fallback path if systemd-run is absent (e.g. non-systemd environments)
	const launchCtx = Gdk?.Display?.get_default?.()?.get_app_launch_context?.() ?? null;
	try {
		if (actionId && typeof appInfo?.launch_action === 'function') {
			appInfo.launch_action(actionId, launchCtx);
			return true;
		}
		if (cleanFiles.length > 0 && appInfo) {
			if (Gio?.File && typeof appInfo.launch === 'function') {
				const gfiles = cleanFiles.map((f) =>
					isUri(f) ? Gio.File.new_for_uri(f) : Gio.File.new_for_path(f)
				);
				appInfo.launch(gfiles, launchCtx);
				return true;
			}
			if (typeof appInfo.launch_uris === 'function') {
				appInfo.launch_uris(cleanFiles.map(toUri), launchCtx);
				return true;
			}
		}
		if (typeof appInfo?.launch === 'function') {
			appInfo.launch([], launchCtx);
			return true;
		}
	} catch {
		// fall through to bare executable spawn
	}

	if (fallbackExec && GLib?.shell_parse_argv && Gio?.SubprocessLauncher) {
		const argv = expandDesktopExecArgv(GLib, fallbackExec, cleanFiles);
		if (argv.length > 0) {
			try {
				const flags =
					(Gio.SubprocessFlags?.STDOUT_SILENCE ?? 0) |
					(Gio.SubprocessFlags?.STDERR_SILENCE ?? 0);
				const launcher = new Gio.SubprocessLauncher({ flags });
				launcher.unsetenv?.('LD_PRELOAD');
				launcher.unsetenv?.('FONTCONFIG_FILE');
				const setsidBin = GLib.find_program_in_path?.('setsid');
				return Boolean(launcher.spawnv(setsidBin ? [setsidBin, '--fork', ...argv] : argv));
			} catch {
				return false;
			}
		}
	}

	return false;
}
