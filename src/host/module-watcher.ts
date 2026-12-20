/**
 * Live Hot-Reload Watcher for Drop-In Userspace Modules (`src/host/module-watcher.ts`).
 *
 * Watches drop-in module roots (e.g. `~/.config/shell/modules/`) recursively with per-module
 * debouncing so editing or dropping `.svelte`, `.ts`, `.css`, or `manifest.json` files
 * automatically recompiles and hot-reloads the running module without restarting the shell.
 */

import { getHostGI } from './env.ts';
import {
	createDefaultCompilerFs,
	DROPIN_ENTRY_CANDIDATES,
	type RuntimeCompilerFs
} from './runtime-compiler.ts';

export interface UserspaceModuleWatcherHost {
	readonly config: {
		readonly modules: Record<string, unknown>;
	};
	getActiveModule(id: string): unknown;
	isModuleProtected(id: string): boolean;
	hasModule?(id: string): boolean;
	reloadModule(id: string): Promise<unknown>;
	enableModule(id: string): Promise<unknown>;
	disableModule?(id: string): Promise<unknown>;
	emit(event: any, payload: any): void;
}

export type WatchDirFn = (
	dirPath: string,
	onChange: (filename: string, eventType: string) => void
) => () => void;

export interface UserspaceModuleWatcherOptions {
	readonly host: UserspaceModuleWatcherHost;
	readonly roots: readonly string[];
	readonly debounceMs?: number;
	readonly watchDir?: WatchDirFn;
	readonly fs?: RuntimeCompilerFs;
	readonly onWarn?: (message: string) => void;
}

export interface UserspaceModuleWatcherHandle {
	dispose(): void;
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'native', 'dist', '__pycache__']);
const SOURCE_EXT_RE = /\.(?:svelte|ts|js|mjs|css|json)$/i;
const TEMP_FILE_RE =
	/(?:^4913$|^\.#|(?:\.tmp\.|\.~$|\.(?:tmp|part|crdownload|orig|bak|sw[px])$|~$|^#.*#$))/i;

function isConfiguredEnabled(cfgEntry: unknown): boolean {
	if (cfgEntry === true) return true;
	if (!cfgEntry || typeof cfgEntry !== 'object') return false;
	return (cfgEntry as { enabled?: unknown }).enabled !== false;
}

function formatConciseReloadError(raw: string): string {
	const stripped = String(raw ?? '')
		.replace(/^Failed loading userspace module\s+"[^"]+"\s+from\s+"[^"]+":\s*/i, '')
		.trim();
	const lines = stripped
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !/^https?:\/\/svelte\.dev\/e\//.test(l) && !/^at\s+/.test(l));
	const summary = lines[0] || stripped || 'Compilation failed';
	return summary.length > 160 ? `${summary.slice(0, 159)}…` : summary;
}

function createGioWatchDir(): WatchDirFn | null {
	const Gio = getHostGI('Gio', '2.0');
	if (!Gio?.File) return null;

	return (dirPath, onChange) => {
		try {
			const dirFile = Gio.File.new_for_path(dirPath);
			if (!dirFile.query_exists(null)) return () => {};
			const monitor = dirFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
			const sigId = monitor.connect(
				'changed',
				(_mon: any, file: any, otherFile: any, eventType: number) => {
					const interesting =
						eventType === Gio.FileMonitorEvent.CHANGED ||
						eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
						eventType === Gio.FileMonitorEvent.RENAMED ||
						eventType === Gio.FileMonitorEvent.MOVED_IN ||
						eventType === Gio.FileMonitorEvent.CREATED ||
						eventType === Gio.FileMonitorEvent.DELETED;
					if (!interesting) return;

					const kind =
						eventType === Gio.FileMonitorEvent.CREATED ||
						eventType === Gio.FileMonitorEvent.MOVED_IN
							? 'created'
							: eventType === Gio.FileMonitorEvent.DELETED
								? 'deleted'
								: 'changed';

					const name1 = file?.get_basename?.();
					if (typeof name1 === 'string' && name1) {
						onChange(name1, kind);
					}
					const name2 = otherFile?.get_basename?.();
					if (typeof name2 === 'string' && name2 && name2 !== name1) {
						onChange(name2, kind);
					}
				}
			);
			return () => {
				try {
					if (sigId) monitor.disconnect(sigId);
					monitor.cancel();
				} catch {
					// ignore disposal races
				}
			};
		} catch {
			return () => {};
		}
	};
}

/**
 * Watches userspace module roots and hot-reloads modified modules via `host.reloadModule()`.
 */
export function watchUserspaceModules(
	opts: UserspaceModuleWatcherOptions
): UserspaceModuleWatcherHandle {
	const watchDir = opts.watchDir ?? createGioWatchDir();
	if (!watchDir) {
		return { dispose: () => {} };
	}

	const fs = opts.fs ?? createDefaultCompilerFs();
	const debounceMs = typeof opts.debounceMs === 'number' && opts.debounceMs >= 0 ? opts.debounceMs : 250;
	const warn = opts.onWarn ?? ((msg: string) => console.warn(msg));

	let disposed = false;
	const dirDisposers = new Map<string, () => void>();
	const dirToModuleId = new Map<string, string>();
	const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const inFlight = new Set<string>();
	const queuedActions = new Map<string, 'reload' | 'remove'>();
	const failedModules = new Set<string>();

	const scheduleQueuedAction = (moduleId: string): void => {
		if (disposed) return;
		const nextAction = queuedActions.get(moduleId);
		if (!nextAction) return;
		queuedActions.delete(moduleId);
		if (nextAction === 'remove') {
			scheduleModuleRemoval(moduleId);
		} else {
			scheduleModuleReload(moduleId);
		}
	};

	const triggerModuleReload = async (moduleId: string): Promise<void> => {
		if (disposed) return;
		if (inFlight.has(moduleId)) {
			if (queuedActions.get(moduleId) !== 'remove') {
				queuedActions.set(moduleId, 'reload');
			}
			return;
		}
		inFlight.add(moduleId);
		try {
			const isActive = Boolean(opts.host.getActiveModule(moduleId));
			const hadFailed = failedModules.has(moduleId);
			let reloaded = false;

			if (isActive) {
				if (opts.host.isModuleProtected(moduleId)) {
					warn(`[shell] Skipping hot-reload for protected userspace module "${moduleId}".`);
					return;
				}
				await opts.host.reloadModule(moduleId);
				if (disposed) return;
				reloaded = true;
			} else if (hadFailed || isConfiguredEnabled(opts.host.config.modules[moduleId])) {
				if (hadFailed && opts.host.config.modules[moduleId]) {
					await opts.host.reloadModule(moduleId);
				} else {
					await opts.host.enableModule(moduleId);
					if (disposed) return;
					opts.host.emit('host:module-reloaded', { id: moduleId, moduleId });
				}
				if (disposed) return;
				reloaded = true;
			}

			if (reloaded && failedModules.delete(moduleId)) {
				opts.host.emit('toast', {
					id: `module-reload:${moduleId}`,
					kind: 'feedback',
					level: 'success',
					icon: 'check_circle',
					title: `Hot-reloaded: ${moduleId}`,
					body: 'Recovered cleanly after fix',
					durationMs: 2600
				});
			}
		} catch (err) {
			if (disposed) return;
			const message = err instanceof Error ? err.message : String(err);
			failedModules.add(moduleId);
			warn(`[shell] Hot-reload failed for userspace module "${moduleId}": ${message}`);
			opts.host.emit('host:module-reload-error', {
				id: moduleId,
				moduleId,
				error: message
			});
			opts.host.emit('toast', {
				id: `module-reload:${moduleId}`,
				kind: 'feedback',
				level: 'error',
				danger: true,
				icon: 'error',
				title: `Hot-reload failed: ${moduleId}`,
				body: formatConciseReloadError(message),
				durationMs: 6000
			});
		} finally {
			inFlight.delete(moduleId);
			scheduleQueuedAction(moduleId);
		}
	};

	const triggerModuleRemoval = async (moduleId: string): Promise<void> => {
		if (disposed) return;
		if (inFlight.has(moduleId)) {
			queuedActions.set(moduleId, 'remove');
			return;
		}
		inFlight.add(moduleId);
		try {
			if (opts.host.isModuleProtected(moduleId)) {
				warn(`[shell] Skipping removal action for protected userspace module "${moduleId}".`);
				return;
			}

			const isActive = Boolean(opts.host.getActiveModule(moduleId));
			const isEnabledInConfig = isConfiguredEnabled(opts.host.config.modules[moduleId]);
			const hadFailed = failedModules.has(moduleId);
			const hasFallback =
				typeof opts.host.hasModule === 'function' ? opts.host.hasModule(moduleId) : false;

			if (hasFallback) {
				if (isActive || (hadFailed && isEnabledInConfig)) {
					await opts.host.reloadModule(moduleId);
					failedModules.delete(moduleId);
				}
				return;
			}

			failedModules.delete(moduleId);
			if (
				(isActive || isEnabledInConfig || hadFailed) &&
				typeof opts.host.disableModule === 'function'
			) {
				await opts.host.disableModule(moduleId);
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			warn(`[shell] Removal cleanup failed for userspace module "${moduleId}": ${message}`);
		} finally {
			inFlight.delete(moduleId);
			scheduleQueuedAction(moduleId);
		}
	};

	const scheduleModuleReload = (moduleId: string): void => {
		if (disposed || !moduleId || moduleId.startsWith('.')) return;
		const prev = pendingTimers.get(moduleId);
		if (prev) clearTimeout(prev);
		const timer = setTimeout(() => {
			pendingTimers.delete(moduleId);
			void triggerModuleReload(moduleId);
		}, debounceMs);
		pendingTimers.set(moduleId, timer);
	};

	const scheduleModuleRemoval = (moduleId: string): void => {
		if (disposed || !moduleId || moduleId.startsWith('.')) return;
		const prev = pendingTimers.get(moduleId);
		if (prev) clearTimeout(prev);
		if (queuedActions.get(moduleId) === 'reload') {
			queuedActions.set(moduleId, 'remove');
		}
		const timer = setTimeout(() => {
			pendingTimers.delete(moduleId);
			void triggerModuleRemoval(moduleId);
		}, debounceMs);
		pendingTimers.set(moduleId, timer);
	};

	const deferredDisposers = new Map<string, () => void>();

	const disposeSubtree = (prefixPath: string): string[] => {
		const normalized = prefixPath.replace(/\/+$/, '');
		if (!normalized) return [];
		const slashPrefix = `${normalized}/`;
		const removedModuleIds: string[] = [];
		for (const [modDir, modId] of [...dirToModuleId.entries()]) {
			if (modDir === normalized || modDir.startsWith(slashPrefix)) {
				dirToModuleId.delete(modDir);
				if (modId && !removedModuleIds.includes(modId)) {
					removedModuleIds.push(modId);
				}
			}
		}
		for (const [key, disposeFn] of [...dirDisposers.entries()]) {
			if (key === normalized || key.startsWith(slashPrefix)) {
				dirDisposers.delete(key);
				try {
					disposeFn();
				} catch {
					// Ignore watcher disposal errors during subtree cleanup
				}
			}
		}
		return removedModuleIds;
	};

	const containsSourceFiles = (dirPath: string): boolean => {
		if (!fs.isDir(dirPath)) return false;
		for (const entry of fs.listDir(dirPath)) {
			if (!entry || entry.startsWith('.') || IGNORED_DIRS.has(entry) || TEMP_FILE_RE.test(entry)) {
				continue;
			}
			const child = `${dirPath}/${entry}`;
			if (fs.isDir(child)) {
				if (containsSourceFiles(child)) return true;
			} else if (SOURCE_EXT_RE.test(entry)) {
				return true;
			}
		}
		return false;
	};

	const watchModuleSubtree = (rootDir: string, moduleId: string, dirPath: string): void => {
		if (disposed || dirDisposers.has(dirPath) || !fs.isDir(dirPath)) return;

		const dispose = watchDir(dirPath, (filename, eventType) => {
			if (disposed || !filename || filename.startsWith('.') || TEMP_FILE_RE.test(filename)) {
				return;
			}
			const childPath = `${dirPath}/${filename}`;
			if (eventType === 'deleted' || (!fs.isDir(childPath) && dirDisposers.has(childPath))) {
				disposeSubtree(childPath);
				if (SOURCE_EXT_RE.test(filename)) {
					scheduleModuleReload(moduleId);
				}
				return;
			}
			if (!IGNORED_DIRS.has(filename) && fs.isDir(childPath)) {
				const alreadyWatched = dirDisposers.has(childPath);
				watchModuleSubtree(rootDir, moduleId, childPath);
				if (!alreadyWatched && containsSourceFiles(childPath)) {
					scheduleModuleReload(moduleId);
				}
				return;
			}
			if (SOURCE_EXT_RE.test(filename)) {
				scheduleModuleReload(moduleId);
			}
		});
		dirDisposers.set(dirPath, dispose);

		for (const entry of fs.listDir(dirPath)) {
			if (!entry || entry.startsWith('.') || IGNORED_DIRS.has(entry)) continue;
			const child = `${dirPath}/${entry}`;
			if (fs.isDir(child)) {
				watchModuleSubtree(rootDir, moduleId, child);
			}
		}
	};

	const isDropinModuleDir = (dirPath: string): boolean => {
		if (!fs.isDir(dirPath)) return false;
		if (fs.exists(`${dirPath}/manifest.json`)) return true;
		for (const candidate of DROPIN_ENTRY_CANDIDATES) {
			if (fs.exists(`${dirPath}/${candidate}`)) return true;
		}
		return false;
	};

	const resolveWatchModuleId = (modDir: string, fallbackId: string): string => {
		const raw = fs.readText(`${modDir}/manifest.json`);
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as { id?: unknown };
				if (typeof parsed?.id === 'string' && parsed.id.trim()) {
					return parsed.id.trim();
				}
			} catch {
				// Ignore temporarily invalid manifest.json mid-edit and fall back to folder name
			}
		}
		return fallbackId;
	};

	const attachGroupMonitor = (rootDir: string, groupName: string, groupDir: string): void => {
		if (disposed || dirDisposers.has(groupDir) || !fs.isDir(groupDir)) return;

		const dispose = watchDir(groupDir, (subName, eventType) => {
			if (disposed || !subName || subName.startsWith('.') || TEMP_FILE_RE.test(subName)) {
				return;
			}
			if (IGNORED_DIRS.has(subName)) return;
			const subDir = `${groupDir}/${subName}`;
			if (eventType === 'deleted' || (!fs.isDir(subDir) && dirDisposers.has(subDir))) {
				for (const removedId of disposeSubtree(subDir)) {
					scheduleModuleRemoval(removedId);
				}
				return;
			}
			if (fs.isDir(subDir) && isDropinModuleDir(subDir)) {
				const modId = resolveWatchModuleId(subDir, subName);
				dirToModuleId.set(subDir, modId);
				watchModuleSubtree(rootDir, modId, subDir);
				scheduleModuleReload(modId);
				return;
			}
			// Promote newly created flat module dirs if a source/manifest file lands directly inside
			if (SOURCE_EXT_RE.test(subName) && isDropinModuleDir(groupDir)) {
				try {
					dirDisposers.get(groupDir)?.();
				} catch {
					// Ignore watcher disposal error
				}
				dirDisposers.delete(groupDir);
				const modId = resolveWatchModuleId(groupDir, groupName);
				dirToModuleId.set(groupDir, modId);
				watchModuleSubtree(rootDir, modId, groupDir);
				scheduleModuleReload(modId);
			}
		});
		dirDisposers.set(groupDir, dispose);

		for (const subName of fs.listDir(groupDir)) {
			if (!subName || subName.startsWith('.') || IGNORED_DIRS.has(subName)) continue;
			const subDir = `${groupDir}/${subName}`;
			if (fs.isDir(subDir) && isDropinModuleDir(subDir)) {
				const modId = resolveWatchModuleId(subDir, subName);
				dirToModuleId.set(subDir, modId);
				watchModuleSubtree(rootDir, modId, subDir);
			}
		}
	};

	const attachRootMonitor = (rawRoot: string): void => {
		const rootDir = rawRoot.replace(/\/+$/, '');
		if (!rootDir || dirDisposers.has(rootDir) || !fs.isDir(rootDir)) return;

		const inspectTopEntry = (entryName: string, triggerReload: boolean): void => {
			if (!entryName || entryName.startsWith('.') || IGNORED_DIRS.has(entryName)) return;
			const entryDir = `${rootDir}/${entryName}`;
			if (!fs.isDir(entryDir)) return;
			if (isDropinModuleDir(entryDir)) {
				const modId = resolveWatchModuleId(entryDir, entryName);
				dirToModuleId.set(entryDir, modId);
				watchModuleSubtree(rootDir, modId, entryDir);
				if (triggerReload) scheduleModuleReload(modId);
			} else {
				attachGroupMonitor(rootDir, entryName, entryDir);
			}
		};

		const dispose = watchDir(rootDir, (entryName, eventType) => {
			if (disposed || !entryName || entryName.startsWith('.') || TEMP_FILE_RE.test(entryName)) {
				return;
			}
			const entryPath = `${rootDir}/${entryName}`;
			if (eventType === 'deleted' || (!fs.isDir(entryPath) && dirDisposers.has(entryPath))) {
				for (const removedId of disposeSubtree(entryPath)) {
					scheduleModuleRemoval(removedId);
				}
				return;
			}
			inspectTopEntry(entryName, true);
		});
		dirDisposers.set(rootDir, dispose);

		for (const entryName of fs.listDir(rootDir)) {
			inspectTopEntry(entryName, false);
		}
	};

	const attachDeferredRoot = (rootDir: string): void => {
		if (disposed || dirDisposers.has(rootDir) || deferredDisposers.has(rootDir)) return;
		const slashIdx = rootDir.lastIndexOf('/');
		if (slashIdx < 0) return;
		const parentDir = slashIdx === 0 ? '/' : rootDir.slice(0, slashIdx);
		const targetName = rootDir.slice(slashIdx + 1);
		if (!targetName || !fs.isDir(parentDir)) return;

		const parentDispose = watchDir(parentDir, (entryName) => {
			if (disposed || entryName !== targetName || !fs.isDir(rootDir)) return;
			deferredDisposers.delete(rootDir);
			try {
				parentDispose();
			} catch {
				// Ignore watcher disposal error
			}
			attachRootMonitor(rootDir);
			for (const entry of fs.listDir(rootDir)) {
				if (!entry || entry.startsWith('.') || IGNORED_DIRS.has(entry)) continue;
				const entryDir = `${rootDir}/${entry}`;
				if (!fs.isDir(entryDir)) continue;
				if (isDropinModuleDir(entryDir)) {
					scheduleModuleReload(resolveWatchModuleId(entryDir, entry));
				} else {
					for (const sub of fs.listDir(entryDir)) {
						if (!sub || sub.startsWith('.') || IGNORED_DIRS.has(sub)) continue;
						const subDir = `${entryDir}/${sub}`;
						if (fs.isDir(subDir) && isDropinModuleDir(subDir)) {
							scheduleModuleReload(resolveWatchModuleId(subDir, sub));
						}
					}
				}
			}
		});
		deferredDisposers.set(rootDir, parentDispose);
	};

	for (const rawRoot of opts.roots) {
		const rootDir = rawRoot.replace(/\/+$/, '');
		if (!rootDir) continue;
		if (fs.isDir(rootDir)) {
			attachRootMonitor(rootDir);
		} else {
			attachDeferredRoot(rootDir);
		}
	}

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const timer of pendingTimers.values()) {
				clearTimeout(timer);
			}
			pendingTimers.clear();
			queuedActions.clear();
			dirToModuleId.clear();
			for (const dispose of deferredDisposers.values()) {
				try {
					dispose();
				} catch {
					// ignore
				}
			}
			deferredDisposers.clear();
			for (const dispose of dirDisposers.values()) {
				try {
					dispose();
				} catch {
					// ignore
				}
			}
			dirDisposers.clear();
		}
	};
}
