/**
 * Live Niri-style KDL v2 Configuration Service (`~/.config/shell/config.kdl`).
 *
 * - Auto-generates a clean, commented default `~/.config/shell/config.kdl` on first run.
 * - Watches `config.kdl`, all `include`d `.kdl` files, and optional user `style-file` CSS
 *   via `Gio.FileMonitor` with debounced hot-reload.
 * - Keeps the last valid configuration active on syntax/validation errors and surfaces an
 *   in-shell toast diagnostic showing the exact file/line/message.
 */

import { CSS_PRIORITY_USER, getGI, loadCss } from 'svelte-gjs';
import { getConfigDir } from 'svelte-gjs/storage';
import {
	createDefaultKdlConfig,
	DEFAULT_CONFIG_KDL_TEMPLATE,
	parseShellKdl,
	type ConfigDiagnostic,
	type ParseShellKdlResult,
	type ShellKdlConfig
} from '../config/schema.js';
import { toast } from './toast.svelte.ts';

function getHomeDir(): string {
	const GLib = getGI('GLib', '2.0');
	return GLib?.get_home_dir?.() || GLib?.getenv?.('HOME') || '/tmp';
}

function readTextSync(filePath: string): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_get_contents) return null;
	try {
		const [ok, bytes] = GLib.file_get_contents(filePath);
		if (!ok || !bytes) return null;
		return new TextDecoder('utf-8').decode(bytes);
	} catch {
		return null;
	}
}

function writeTextSync(filePath: string, content: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_set_contents) return false;
	try {
		const slash = filePath.lastIndexOf('/');
		if (slash > 0) GLib.mkdir_with_parents?.(filePath.slice(0, slash), 0o755);
		GLib.file_set_contents(filePath, new TextEncoder().encode(content));
		return true;
	} catch {
		return false;
	}
}

function fileExists(filePath: string): boolean {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return false;
	try {
		return Boolean(Gio.File.new_for_path(filePath).query_exists(null));
	} catch {
		return false;
	}
}

function watchFilePath(filePath: string, onChange: () => void): () => void {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return () => {};
	try {
		const file = Gio.File.new_for_path(filePath);
		const monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
		const id = monitor.connect('changed', (_mon: any, _f: any, _other: any, eventType: any) => {
			if (
				eventType === Gio.FileMonitorEvent.CHANGED ||
				eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
				eventType === Gio.FileMonitorEvent.CREATED ||
				eventType === Gio.FileMonitorEvent.RENAMED ||
				eventType === Gio.FileMonitorEvent.MOVED_IN
			) {
				onChange();
			}
		});
		return () => {
			try {
				monitor.disconnect(id);
			} catch {
				// ignore
			}
			try {
				monitor.cancel();
			} catch {
				// ignore
			}
		};
	} catch {
		return () => {};
	}
}

export class ShellConfigService {
	readonly configDir = getConfigDir('shell');
	readonly configPath = `${getConfigDir('shell')}/config.kdl`;

	current = $state<ShellKdlConfig>(createDefaultKdlConfig());
	lastErrors = $state<ConfigDiagnostic[]>([]);
	lastWarnings = $state<ConfigDiagnostic[]>([]);
	includedFiles = $state<string[]>([]);

	#started = false;
	#watchers: Array<() => void> = [];
	#reloadTimer: ReturnType<typeof setTimeout> | null = null;
	#userCssDispose: (() => void) | null = null;
	#listeners = new Set<(cfg: ShellKdlConfig) => void>();

	#ensureDefaultConfigExists(): void {
		if (!fileExists(this.configPath)) {
			writeTextSync(this.configPath, DEFAULT_CONFIG_KDL_TEMPLATE);
		}
	}

	#applyUserStyleCss(stylePath: string | null): void {
		const resolved =
			stylePath ??
			(fileExists(`${this.configDir}/style.css`) ? `${this.configDir}/style.css` : null);
		const prev = this.#userCssDispose;
		if (resolved) {
			const css = readTextSync(resolved);
			if (css && css.trim().length > 0) {
				try {
					this.#userCssDispose = loadCss(css, CSS_PRIORITY_USER);
				} catch {
					this.#userCssDispose = null;
				}
			} else {
				this.#userCssDispose = null;
			}
		} else {
			this.#userCssDispose = null;
		}
		prev?.();
	}

	#clearWatchers(): void {
		for (const unwatch of this.#watchers) {
			try {
				unwatch();
			} catch {
				// ignore
			}
		}
		this.#watchers = [];
	}

	#scheduleReload = (): void => {
		if (this.#reloadTimer !== null) clearTimeout(this.#reloadTimer);
		this.#reloadTimer = setTimeout(() => {
			this.#reloadTimer = null;
			this.reload(true);
		}, 120);
	};

	#setupWatchers(): void {
		this.#clearWatchers();
		const pathsToWatch = new Set<string>([this.configPath, ...this.includedFiles]);
		const stylePath =
			this.current.styleFile ??
			(fileExists(`${this.configDir}/style.css`) ? `${this.configDir}/style.css` : null);
		if (stylePath) pathsToWatch.add(stylePath);

		for (const p of pathsToWatch) {
			try {
				const off = watchFilePath(p, this.#scheduleReload);
				this.#watchers.push(off);
			} catch {
				// ignore
			}
		}
	}

	validate(): ParseShellKdlResult {
		const text = readTextSync(this.configPath);
		if (text === null) {
			return {
				ok: false,
				config: createDefaultKdlConfig(),
				errors: [{ file: this.configPath, message: 'config.kdl not found' }],
				warnings: [],
				includedFiles: []
			};
		}
		return parseShellKdl(text, {
			filePath: this.configPath,
			homeDir: getHomeDir(),
			readFile: readTextSync
		});
	}

	reload(notifyOnReload = false): ParseShellKdlResult {
		const result = this.validate();
		this.lastErrors = result.errors;
		this.lastWarnings = result.warnings;
		this.includedFiles = result.includedFiles;

		if (!result.ok) {
			const first = result.errors[0];
			const loc = first?.line ? ` (line ${first.line})` : '';
			toast.error(
				'config.kdl error — kept previous config',
				`${first?.message ?? 'Invalid KDL'}${loc}`,
				6000
			);
			return result;
		}

		this.current = result.config;
		this.#applyUserStyleCss(result.config.styleFile);
		if (this.#started) this.#setupWatchers();

		for (const cb of this.#listeners) {
			try {
				cb(this.current);
			} catch {
				// ignore listener errors
			}
		}

		if (notifyOnReload) {
			toast.info('Config reloaded', 'config.kdl applied live', 2200);
		}
		return result;
	}

	dump(): ShellKdlConfig {
		return $state.snapshot(this.current);
	}

	onChange(listener: (cfg: ShellKdlConfig) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#ensureDefaultConfigExists();
		this.reload(false);
		this.#setupWatchers();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		if (this.#reloadTimer !== null) {
			clearTimeout(this.#reloadTimer);
			this.#reloadTimer = null;
		}
		this.#clearWatchers();
		this.#userCssDispose?.();
		this.#userCssDispose = null;
	}
}

export const shellConfig = new ShellConfigService();
