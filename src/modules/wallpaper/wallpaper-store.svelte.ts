/**
 * Per-Monitor Wallpaper Store with Stable `edidKey` Persistence, Async Directory Scanning,
 * and Top-Strip Luminance Sampling (`src/modules/wallpaper/wallpaper-store.svelte.ts`).
 *
 * - Consumes ONLY `#host`, `#gtk`, `#ui`, and pure provider types (ZERO cross-module imports!).
 * - Supports external Wayland wallpaper engines (`awww`, `swww`, `hyprpaper`, `swaybg`)
 *   and built-in native GTK4 `layer="background"` surfaces.
 * - Samples top-strip WCAG relative luminance asynchronously via `#ui`'s `requestThumbnail`
 *   so bars can adapt text/surface contrast over light wallpapers (`isLightTopStrip`).
 */

import type { CompositorContract } from '#modules/niri/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import { execAsync, getGI, getStateDir, JsonStore } from '#gtk';
import type { ModuleContext } from '#host';
import { requestThumbnail } from '#ui';

export type WallpaperEngineId = 'auto' | 'awww' | 'swww' | 'hyprpaper' | 'swaybg' | 'builtin';
export type ResolvedWallpaperEngine = Exclude<WallpaperEngineId, 'auto'>;

export interface WallpaperItem {
	readonly path: string;
	readonly name: string;
	readonly folder: string;
	readonly folderLabel: string;
	readonly mtime: number;
	readonly sizeBytes: number;
}

export interface WallpaperEngineInfo {
	readonly id: ResolvedWallpaperEngine;
	readonly label: string;
	readonly available: boolean;
	readonly description: string;
}

export interface WallpaperOutputTarget {
	readonly edidKey: string;
	readonly connector: string;
	readonly label: string;
}

interface PersistedWallpaperState {
	currentPath: string;
	byOutput: Record<string, string>;
	preferredEngine: WallpaperEngineId;
	matugenSync: boolean;
	customDirs: string[];
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'jxl', 'bmp']);
const MIN_WALLPAPER_BYTES = 16 * 1024;
const LIGHT_TOP_STRIP_THRESHOLD = 0.56;

function getHomeDir(): string {
	try {
		return String(getGI('GLib', '2.0')?.get_home_dir?.() || '');
	} catch {
		return '';
	}
}

function findBinary(name: string): boolean {
	try {
		return Boolean(getGI('GLib', '2.0')?.find_program_in_path?.(name));
	} catch {
		return false;
	}
}

function fileExists(path: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!path || !GLib?.file_test) return false;
	return Boolean(GLib.file_test(path, GLib.FileTest.IS_REGULAR));
}

function dirExists(path: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!path || !GLib?.file_test) return false;
	return Boolean(GLib.file_test(path, GLib.FileTest.IS_DIR));
}

function shortFolderLabel(dir: string, home: string): string {
	if (dir === home) return 'Home';
	const rel = home && dir.startsWith(`${home}/`) ? dir.slice(home.length + 1) : dir;
	const parts = rel.split('/').filter(Boolean);
	return parts[parts.length - 1] || dir;
}

function detectEngines(): WallpaperEngineInfo[] {
	return [
		{
			id: 'awww',
			label: 'awww',
			available: findBinary('awww'),
			description: 'Animated Wayland wallpaper daemon'
		},
		{
			id: 'swww',
			label: 'swww',
			available: findBinary('swww'),
			description: 'Smooth Wayland wallpaper transitions'
		},
		{
			id: 'hyprpaper',
			label: 'hyprpaper',
			available: findBinary('hyprpaper') && findBinary('hyprctl'),
			description: 'Hyprland IPC wallpaper engine'
		},
		{
			id: 'swaybg',
			label: 'swaybg',
			available: findBinary('swaybg'),
			description: 'Lightweight wlroots wallpaper tool'
		},
		{
			id: 'builtin',
			label: 'Native Layer',
			available: true,
			description: 'Built-in GTK4 background layer surface'
		}
	];
}

function resolveEngine(
	preferred: WallpaperEngineId,
	engines: readonly WallpaperEngineInfo[]
): ResolvedWallpaperEngine {
	if (preferred !== 'auto') {
		const exact = engines.find((e) => e.id === preferred && e.available);
		if (exact) return exact.id;
	}
	const order: ResolvedWallpaperEngine[] = ['awww', 'swww', 'hyprpaper', 'swaybg', 'builtin'];
	for (const id of order) {
		if (engines.find((e) => e.id === id && e.available)) return id;
	}
	return 'builtin';
}

function srgbChannelToLinear(c255: number): number {
	const c = c255 / 255;
	return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Computes average WCAG relative luminance (`0.0` dark .. `1.0` bright white)
 * across the top strip (top ~18% of image height, corresponding to top bar region).
 */
async function sampleTopStripLuminanceAsync(imagePath: string): Promise<number | null> {
	if (!imagePath || !fileExists(imagePath)) return null;
	try {
		const pb = await requestThumbnail(imagePath, 64, 36, { crop: true });
		if (!pb) return null;
		const w = Number(pb.get_width?.() ?? 0);
		const h = Number(pb.get_height?.() ?? 0);
		const channels = Number(pb.get_n_channels?.() ?? 3);
		const rowstride = Number(pb.get_rowstride?.() ?? w * channels);
		const pixels: Uint8Array | null = pb.get_pixels?.() ?? null;
		if (!pixels || w <= 0 || h <= 0 || channels < 3) return null;

		const stripRows = Math.max(1, Math.min(h, Math.ceil(h * 0.18)));
		let lumSum = 0;
		let count = 0;
		for (let y = 0; y < stripRows; y++) {
			const rowOff = y * rowstride;
			for (let x = 0; x < w; x++) {
				const off = rowOff + x * channels;
				if (off + 2 >= pixels.length) break;
				const r = srgbChannelToLinear(pixels[off]);
				const g = srgbChannelToLinear(pixels[off + 1]);
				const b = srgbChannelToLinear(pixels[off + 2]);
				lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
				count += 1;
			}
		}
		return count > 0 ? lumSum / count : null;
	} catch {
		return null;
	}
}

async function scanDirectoryImagesAsync(
	dirPath: string,
	depth: number,
	home: string,
	out: Map<string, WallpaperItem>
): Promise<void> {
	if (depth < 0 || !dirExists(dirPath)) return;
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File) return;
	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;

	const subdirs: string[] = [];

	await new Promise<void>((resolve) => {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			dir.enumerate_children_async(
				'standard::name,standard::type,standard::size,time::modified',
				Gio.FileQueryInfoFlags.NONE,
				priority,
				null,
				(src: any, res: any) => {
					let enumerator: any = null;
					try {
						enumerator = src.enumerate_children_finish(res);
					} catch {
						resolve();
						return;
					}
					if (!enumerator) {
						resolve();
						return;
					}
					let scanned = 0;
					const nextBatch = () => {
						if (scanned >= 320) {
							enumerator.close_async?.(priority, null, () => {});
							resolve();
							return;
						}
						enumerator.next_files_async(48, priority, null, (en: any, nres: any) => {
							try {
								const infos = en.next_files_finish(nres);
								if (!infos || infos.length === 0) {
									en.close_async?.(priority, null, () => {});
									resolve();
									return;
								}
								for (const info of infos) {
									scanned += 1;
									const name = String(info?.get_name?.() ?? '');
									if (!name || name.startsWith('.')) continue;
									const fullPath = `${dirPath}/${name}`;
									const ftype = info.get_file_type?.();
									if (ftype === Gio.FileType.DIRECTORY) {
										if (name === 'Screenshots' || name === 'Snaps' || name === 'thumbnails') {
											continue;
										}
										if (depth > 0) subdirs.push(fullPath);
										continue;
									}
									if (ftype !== Gio.FileType.REGULAR) continue;
									const dot = name.lastIndexOf('.');
									if (dot <= 0) continue;
									const ext = name.slice(dot + 1).toLowerCase();
									if (!IMAGE_EXTS.has(ext)) continue;
									const sizeBytes = Number(info.get_size?.() ?? 0);
									if (sizeBytes < MIN_WALLPAPER_BYTES) continue;
									const mtime = Number(info.get_attribute_uint64?.('time::modified') ?? 0);
									if (!out.has(fullPath)) {
										out.set(fullPath, {
											path: fullPath,
											name: name.slice(0, dot),
											folder: dirPath,
											folderLabel: shortFolderLabel(dirPath, home),
											mtime,
											sizeBytes
										});
									}
								}
								nextBatch();
							} catch {
								en.close_async?.(priority, null, () => {});
								resolve();
							}
						});
					};
					nextBatch();
				}
			);
		} catch {
			resolve();
		}
	});

	for (const sub of subdirs) {
		await scanDirectoryImagesAsync(sub, depth - 1, home, out);
	}
}

export function edidKeyFromGdkMonitor(monitor: any): string {
	if (!monitor) return '';
	try {
		const mfr = String(monitor.get_manufacturer?.() ?? '');
		const mdl = String(monitor.get_model?.() ?? '');
		const conn = String(monitor.get_connector?.() ?? '');
		return `${mfr}:${mdl}:${conn}`;
	} catch {
		return '';
	}
}

export function connectorFromGdkMonitor(monitor: any): string {
	try {
		return String(monitor?.get_connector?.() ?? '');
	} catch {
		return '';
	}
}

const DEFAULT_STATE: PersistedWallpaperState = {
	currentPath: '',
	byOutput: {},
	preferredEngine: 'auto',
	matugenSync: false,
	customDirs: []
};

class WallpaperModuleStore {
	ctx = $state.raw<ModuleContext | null>(null);
	#enginesCache: WallpaperEngineInfo[] | null = null;
	#matugenAvailableCache: boolean | null = null;
	#swaybgProcs = new Map<string, any>();

	get engines(): WallpaperEngineInfo[] {
		if (!this.#enginesCache) {
			this.#enginesCache = detectEngines();
		}
		return this.#enginesCache;
	}

	get matugenAvailable(): boolean {
		if (this.#matugenAvailableCache === null) {
			this.#matugenAvailableCache = findBinary('matugen');
		}
		return this.#matugenAvailableCache;
	}

	currentPath = $state('');
	byOutput = $state<Record<string, string>>({});
	preferredEngine = $state<WallpaperEngineId>('auto');
	matugenSync = $state(false);
	items = $state<WallpaperItem[]>([]);
	scanning = $state(false);
	applyingPath = $state('');
	statusMessage = $state('');
	pickerOpen = $state(false);
	selectedTargetEdidKey = $state<string>('all'); // 'all' or specific edidKey

	// Top-strip luminance sampling (global + per edidKey) for adaptive bar contrast!
	isLightTopStrip = $state(false);
	topStripLuminance = $state(0.15);
	lightTopStripByOutput = $state<Record<string, boolean>>({});

	#store = new JsonStore<PersistedWallpaperState>({
		path: `${getStateDir('shell')}/wallpaper_state.json`,
		defaults: DEFAULT_STATE,
		debounceMs: 120
	});
	#hasScanned = false;
	#statusTimer: ReturnType<typeof setTimeout> | null = null;

	activeEngine = $derived.by<ResolvedWallpaperEngine>(() =>
		resolveEngine(this.preferredEngine, this.engines)
	);

	folders = $derived.by(() => {
		const counts = new Map<string, { path: string; label: string; count: number }>();
		for (const item of this.items) {
			const existing = counts.get(item.folder);
			if (existing) existing.count += 1;
			else counts.set(item.folder, { path: item.folder, label: item.folderLabel, count: 1 });
		}
		return [...counts.values()].sort((a, b) => b.count - a.count);
	});

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		const saved = this.#store.current;
		const rawCfgEngine =
			typeof ctx.config?.engine === 'string' ? ctx.config.engine.trim().toLowerCase() : '';
		const validCfgEngine =
			rawCfgEngine === 'auto' ||
			rawCfgEngine === 'awww' ||
			rawCfgEngine === 'swww' ||
			rawCfgEngine === 'hyprpaper' ||
			rawCfgEngine === 'swaybg' ||
			rawCfgEngine === 'builtin'
				? (rawCfgEngine as WallpaperEngineId)
				: null;
		this.preferredEngine =
			saved.preferredEngine && saved.preferredEngine !== 'auto'
				? saved.preferredEngine
				: (validCfgEngine ?? 'auto');
		this.matugenSync = Boolean(saved.matugenSync);
		this.currentPath = saved.currentPath && fileExists(saved.currentPath) ? saved.currentPath : '';
		const cleanByOutput: Record<string, string> = {};
		for (const [k, p] of Object.entries(saved.byOutput ?? {})) {
			if (typeof p === 'string' && fileExists(p)) cleanByOutput[k] = p;
		}
		this.byOutput = cleanByOutput;

		if (this.currentPath) {
			void this.#updateLuminance(this.currentPath);
		}
		for (const [k, p] of Object.entries(cleanByOutput)) {
			void this.#updateLuminance(p, k);
		}

		return () => {
			this.stop();
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	#killSwaybg(key?: string): void {
		if (key !== undefined) {
			const proc = this.#swaybgProcs.get(key);
			this.#swaybgProcs.delete(key);
			if (proc) {
				try {
					proc.send_signal?.(15);
				} catch {
					try {
						proc.force_exit?.();
					} catch {
						// ignore
					}
				}
			}
			return;
		}
		for (const [k, proc] of this.#swaybgProcs) {
			this.#swaybgProcs.delete(k);
			try {
				proc.send_signal?.(15);
			} catch {
				try {
					proc.force_exit?.();
				} catch {
					// ignore
				}
			}
		}
	}

	stop(): void {
		this.#killSwaybg();
		if (this.#statusTimer !== null) {
			clearTimeout(this.#statusTimer);
			this.#statusTimer = null;
		}
		this.pickerOpen = false;
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<CompositorContract>('compositor');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	listOutputTargets(explicitCtx?: ModuleContext): WallpaperOutputTarget[] {
		const comp = this.getCompositor(explicitCtx);
		if (comp && comp.outputs.length > 0) {
			return comp.outputs.map((o) => ({
				edidKey: o.edidKey || `${o.make}:${o.model}:${o.name}`,
				connector: o.name,
				label: o.model ? `${o.name} · ${o.model}` : o.name
			}));
		}
		const out: WallpaperOutputTarget[] = [];
		try {
			const Gdk = getGI('Gdk', '4.0');
			const list = Gdk?.Display?.get_default?.()?.get_monitors?.();
			const n = Number(list?.get_n_items?.() ?? 0);
			for (let i = 0; i < n; i++) {
				const mon = list.get_item(i);
				if (!mon) continue;
				const conn = connectorFromGdkMonitor(mon) || `Monitor ${i + 1}`;
				const mdl = String(mon.get_model?.() ?? '');
				out.push({
					edidKey: edidKeyFromGdkMonitor(mon) || conn,
					connector: conn,
					label: mdl ? `${conn} · ${mdl}` : conn
				});
			}
		} catch {
			// ignore
		}
		return out;
	}

	resolveWallpaperForMonitor(monitor: any): string {
		const edidKey = edidKeyFromGdkMonitor(monitor);
		if (edidKey && this.byOutput[edidKey]) return this.byOutput[edidKey];
		const conn = connectorFromGdkMonitor(monitor);
		if (conn) {
			if (this.byOutput[conn]) return this.byOutput[conn];
			const matched = Object.entries(this.byOutput).find(([k]) => k.endsWith(`:${conn}`));
			if (matched) return matched[1];
		}
		return this.currentPath;
	}

	getWallpaperForTarget(edidKeyOrAll: string): string {
		if (!edidKeyOrAll || edidKeyOrAll === 'all') return this.currentPath;
		return this.byOutput[edidKeyOrAll] || this.currentPath;
	}

	#persist(): void {
		this.#store.set({
			currentPath: this.currentPath,
			byOutput: { ...this.byOutput },
			preferredEngine: this.preferredEngine,
			matugenSync: this.matugenSync,
			customDirs: this.#store.current.customDirs ?? []
		});
	}

	#setStatus(msg: string): void {
		this.statusMessage = msg;
		if (this.#statusTimer !== null) clearTimeout(this.#statusTimer);
		this.#statusTimer = setTimeout(() => {
			this.#statusTimer = null;
			this.statusMessage = '';
		}, 2600);
	}

	async #updateLuminance(imagePath: string, edidKey?: string): Promise<void> {
		const lum = await sampleTopStripLuminanceAsync(imagePath);
		if (lum === null) return;
		const isLight = lum >= LIGHT_TOP_STRIP_THRESHOLD;
		if (!edidKey || edidKey === 'all') {
			this.topStripLuminance = lum;
			this.isLightTopStrip = isLight;
		} else {
			this.lightTopStripByOutput = { ...this.lightTopStripByOutput, [edidKey]: isLight };
		}
		this.ctx?.emit('wallpaper:luminance', {
			path: imagePath,
			edidKey: edidKey ?? null,
			luminance: lum,
			isLightTopStrip: isLight
		});
	}

	openPicker(): void {
		void this.ensureScanned();
		this.pickerOpen = true;
	}

	closePicker(): void {
		this.pickerOpen = false;
	}

	togglePicker(): boolean {
		if (this.pickerOpen) {
			this.pickerOpen = false;
		} else {
			void this.ensureScanned();
			this.pickerOpen = true;
		}
		return this.pickerOpen;
	}

	async ensureScanned(): Promise<void> {
		if (!this.#hasScanned) {
			await this.refresh();
		}
	}

	async refresh(): Promise<void> {
		this.#hasScanned = true;
		this.scanning = true;
		try {
			const home = getHomeDir();
			const GLib = getGI('GLib', '2.0');
			const cfgFolders = Array.isArray(this.ctx?.config?.folders)
				? (this.ctx!.config.folders as string[])
				: [];

			const dirs = new Set<string>();
			if (this.currentPath && GLib?.path_get_dirname) {
				dirs.add(String(GLib.path_get_dirname(this.currentPath)));
			}
			for (const raw of [
				...cfgFolders,
				`${home}/Pictures/Wallpapers`,
				`${home}/Wallpapers`,
				`${home}/Pictures`,
				`${home}/Downloads`,
				...(this.#store.current.customDirs ?? [])
			]) {
				const expanded = String(raw).replace(/^~(?=\/|$)/, home);
				if (expanded && dirExists(expanded)) dirs.add(expanded);
			}

			const found = new Map<string, WallpaperItem>();
			for (const d of dirs) {
				await scanDirectoryImagesAsync(d, 1, home, found);
			}

			if (this.currentPath && fileExists(this.currentPath) && !found.has(this.currentPath)) {
				const base = this.currentPath.slice(this.currentPath.lastIndexOf('/') + 1);
				const dot = base.lastIndexOf('.');
				const dir = this.currentPath.slice(0, this.currentPath.lastIndexOf('/'));
				found.set(this.currentPath, {
					path: this.currentPath,
					name: dot > 0 ? base.slice(0, dot) : base,
					folder: dir,
					folderLabel: shortFolderLabel(dir, home),
					mtime: Math.floor(Date.now() / 1000),
					sizeBytes: MIN_WALLPAPER_BYTES
				});
			}

			this.items = [...found.values()].sort((a, b) => b.mtime - a.mtime);
			if (!this.currentPath && this.items.length > 0) {
				this.currentPath = this.items[0].path;
				void this.#updateLuminance(this.currentPath);
			}
		} finally {
			this.scanning = false;
		}
	}

	cycleEngine(): void {
		const available: WallpaperEngineId[] = [
			'auto',
			...this.engines.filter((e) => e.available).map((e) => e.id)
		];
		const idx = available.indexOf(this.preferredEngine);
		this.preferredEngine = available[(idx + 1) % available.length];
		this.#persist();
	}

	toggleMatugenSync(): void {
		this.matugenSync = !this.matugenSync;
		this.#persist();
	}

	async #runEngine(
		engine: ResolvedWallpaperEngine,
		path: string,
		connector?: string
	): Promise<boolean> {
		try {
			switch (engine) {
				case 'awww': {
					const argv = [
						'awww',
						'img',
						path,
						'--transition-type',
						'grow',
						'--transition-fps',
						'60',
						'--transition-duration',
						'0.8'
					];
					if (connector) argv.push('--outputs', connector);
					await execAsync(argv);
					return true;
				}
				case 'swww': {
					const argv = [
						'swww',
						'img',
						path,
						'--transition-type',
						'grow',
						'--transition-fps',
						'60',
						'--transition-duration',
						'0.8'
					];
					if (connector) argv.push('--outputs', connector);
					await execAsync(argv);
					return true;
				}
				case 'hyprpaper': {
					await execAsync(['hyprctl', 'hyprpaper', 'preload', path]);
					await execAsync(['hyprctl', 'hyprpaper', 'wallpaper', `${connector ?? ''},${path}`]);
					return true;
				}
				case 'swaybg': {
					const key = connector || '__all__';
					if (!connector) {
						this.#killSwaybg();
					} else {
						this.#killSwaybg(key);
					}
					const argv = connector
						? ['swaybg', '-o', connector, '-i', path, '-m', 'fill']
						: ['swaybg', '-i', path, '-m', 'fill'];
					const Gio = getGI('Gio', '2.0');
					if (Gio?.Subprocess?.new) {
						const flags =
							(Gio.SubprocessFlags?.STDOUT_SILENCE ?? 0) |
							(Gio.SubprocessFlags?.STDERR_SILENCE ?? 0);
						const proc = Gio.Subprocess.new(argv, flags);
						this.#swaybgProcs.set(key, proc);
						proc.wait_async?.(null, () => {
							if (this.#swaybgProcs.get(key) === proc) {
								this.#swaybgProcs.delete(key);
							}
						});
					} else {
						void execAsync(argv).catch(() => {});
					}
					return true;
				}
				case 'builtin':
					return true;
			}
		} catch {
			return false;
		}
	}

	/**
	 * Applies a wallpaper globally (`targetOutput` omitted or `'all'`) or to a specific
	 * display identified by `edidKey` or connector name.
	 */
	async applyWallpaper(path: string, targetOutput?: string): Promise<boolean> {
		const trimmed = (path || '').trim();
		if (!trimmed || !fileExists(trimmed)) return false;

		const targets = this.listOutputTargets();
		let resolvedEdidKey: string | undefined;
		let resolvedConnector: string | undefined;

		if (targetOutput && targetOutput !== 'all') {
			const found = targets.find(
				(t) => t.edidKey === targetOutput || t.connector === targetOutput
			);
			resolvedEdidKey = found?.edidKey ?? targetOutput;
			resolvedConnector = found?.connector ?? targetOutput;
		}

		this.applyingPath = trimmed;

		if (resolvedEdidKey) {
			this.byOutput = { ...this.byOutput, [resolvedEdidKey]: trimmed };
			if (!this.currentPath) this.currentPath = trimmed;
		} else {
			this.currentPath = trimmed;
			// Clear per-output overrides when setting across all displays
			this.byOutput = {};
		}
		this.#persist();

		const engine = this.activeEngine;
		const ok = await this.#runEngine(engine, trimmed, resolvedConnector);

		if (this.matugenSync && this.matugenAvailable) {
			void execAsync(['matugen', 'image', trimmed]).catch(() => {});
		}

		void this.#updateLuminance(trimmed, resolvedEdidKey);
		this.ctx?.emit('wallpaper:changed', {
			path: this.currentPath,
			target: resolvedEdidKey ?? 'all',
			byOutput: { ...this.byOutput }
		});
		const autoThemeOpt = this.ctx?.config?.autoTheme ?? this.ctx?.config?.['auto-theme'];
		if (autoThemeOpt !== false) {
			this.ctx?.emit('theme:apply-image', {
				path: trimmed,
				...(autoThemeOpt === true ? { force: true } : {})
			});
		}

		this.applyingPath = '';
		this.#setStatus(
			ok
				? resolvedConnector
					? `Applied to ${resolvedConnector} via ${engine}`
					: `Applied via ${engine}`
				: `Using native layer (${engine} failed)`
		);
		return true;
	}

	extractPalette(path?: string): boolean {
		const target = (path || this.currentPath || '').trim();
		if (!target || !fileExists(target)) return false;
		this.ctx?.emit('theme:apply-image', { path: target, force: true, notify: true });
		return true;
	}

	async nextWallpaper(targetOutput?: string): Promise<string | null> {
		await this.ensureScanned();
		if (this.items.length === 0) return null;
		const current = this.getWallpaperForTarget(targetOutput ?? 'all');
		const idx = this.items.findIndex((i) => i.path === current);
		const next = this.items[(idx + 1) % this.items.length];
		if (!next) return null;
		await this.applyWallpaper(next.path, targetOutput);
		return next.path;
	}

	async randomWallpaper(targetOutput?: string): Promise<string | null> {
		await this.ensureScanned();
		if (this.items.length === 0) return null;
		const current = this.getWallpaperForTarget(targetOutput ?? 'all');
		const candidates =
			this.items.length > 1 ? this.items.filter((i) => i.path !== current) : this.items;
		const pick = candidates[Math.floor(Math.random() * candidates.length)];
		if (!pick) return null;
		await this.applyWallpaper(pick.path, targetOutput);
		return pick.path;
	}
}

export const wallpaperStore = new WallpaperModuleStore();
