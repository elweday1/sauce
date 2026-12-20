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

import type { CompositorContract, InputModeContract } from './deps.types.ts';
import type { ModuleContext } from '#host';
import { monitors, paths } from '#sys/desktop';
import { existsSync, listDir, stat } from '#sys/fs';
import { exec, spawn, which, type ChildProcess } from '#sys/process';
import { getStateDir, JsonStore } from '#sys/storage';
import { getSharedWmBusClient, requestThumbnail } from '#ui';

async function execAsync(argv: readonly string[]): Promise<string> {
	const res = await exec(argv, { isolate: 'background' });
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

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
	/** Last `engine` value synced from `ctx.config` (`settings.json`) so config edits override stale state. */
	configEngine?: WallpaperEngineId | null;
	/** Last `matugenSync` value synced from `ctx.config` (`settings.json`). */
	configMatugenSync?: boolean | null;
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'jxl', 'bmp']);
const MIN_WALLPAPER_BYTES = 16 * 1024;
const LIGHT_TOP_STRIP_THRESHOLD = 0.56;

function getHomeDir(): string {
	return paths.home();
}

function findBinary(name: string): boolean {
	return Boolean(which(name));
}

function fileExists(path: string): boolean {
	return Boolean(path) && existsSync(path);
}

async function isRegularFileAsync(path: string): Promise<boolean> {
	if (!path) return false;
	try {
		const st = await stat(path);
		return st?.kind === 'file';
	} catch {
		return false;
	}
}

async function isDirAsync(path: string): Promise<boolean> {
	if (!path) return false;
	try {
		const st = await stat(path);
		return st?.kind === 'directory';
	} catch {
		return false;
	}
}

function parseEngineId(raw: unknown): WallpaperEngineId | null {
	if (typeof raw !== 'string') return null;
	const norm = raw.trim().toLowerCase();
	if (
		norm === 'auto' ||
		norm === 'awww' ||
		norm === 'swww' ||
		norm === 'hyprpaper' ||
		norm === 'swaybg' ||
		norm === 'builtin'
	) {
		return norm;
	}
	return null;
}

function parseOverviewBlur(raw: unknown): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(12, Math.round(n)));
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
	if (!imagePath || !(await isRegularFileAsync(imagePath))) return null;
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
	if (depth < 0 || !(await isDirAsync(dirPath))) return;

	const subdirs: string[] = [];
	try {
		const entries = await listDir(dirPath);
		const imageCandidates: Array<{ path: string; name: string; dot: number }> = [];
		let scanned = 0;

		for (const entry of entries) {
			if (scanned >= 320) break;
			scanned += 1;
			const name = entry.name;
			if (!name || name.startsWith('.')) continue;
			if (entry.kind === 'directory') {
				if (name === 'Screenshots' || name === 'Snaps' || name === 'thumbnails') {
					continue;
				}
				if (depth > 0) subdirs.push(entry.path);
				continue;
			}
			if (entry.kind !== 'file') continue;
			const dot = name.lastIndexOf('.');
			if (dot <= 0) continue;
			const ext = name.slice(dot + 1).toLowerCase();
			if (!IMAGE_EXTS.has(ext)) continue;
			imageCandidates.push({ path: entry.path, name, dot });
		}

		const stats = await Promise.all(imageCandidates.map((c) => stat(c.path).catch(() => null)));
		for (let i = 0; i < imageCandidates.length; i++) {
			const c = imageCandidates[i];
			const st = stats[i];
			if (!st || st.size < MIN_WALLPAPER_BYTES) continue;
			const mtime = Math.floor(st.mtimeMs / 1000);
			if (!out.has(c.path)) {
				out.set(c.path, {
					path: c.path,
					name: c.name.slice(0, c.dot),
					folder: dirPath,
					folderLabel: shortFolderLabel(dirPath, home),
					mtime,
					sizeBytes: st.size
				});
			}
		}
	} catch {
		return;
	}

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

const VALID_MATUGEN_SCHEMES = new Set([
	'scheme-content',
	'scheme-expressive',
	'scheme-fidelity',
	'scheme-fruit-salad',
	'scheme-monochrome',
	'scheme-neutral',
	'scheme-rainbow',
	'scheme-tonal-spot',
	'scheme-vibrant',
	'scheme-smart'
]);

function parseMatugenScheme(raw: unknown): string {
	if (typeof raw === 'string' && VALID_MATUGEN_SCHEMES.has(raw.trim())) {
		return raw.trim();
	}
	return 'scheme-vibrant';
}

function parseMatugenContrast(raw: unknown): number {
	const num = Number(raw);
	if (!Number.isFinite(num)) return 0.25;
	return Math.round(Math.max(-1, Math.min(1, num)) * 100) / 100;
}

/** `overview-blur` -> `overviewBlur` (settings are stored camelCase; legacy hand-written kebab keys still resolve). */
function camelKey(key: string): string {
	return key.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

function kebabKey(key: string): string {
	return key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** Reads a module option by canonical camelCase key, tolerating legacy kebab-case spellings. */
function cfgValue(cfg: Record<string, unknown> | undefined, key: string): unknown {
	if (!cfg) return undefined;
	return cfg[key] ?? cfg[kebabKey(key)];
}

class WallpaperModuleStore {
	ctx = $state.raw<ModuleContext | null>(null);
	#enginesCache: WallpaperEngineInfo[] | null = null;
	#matugenAvailableCache: boolean | null = null;
	#swaybgProcs = new Map<string, ChildProcess>();
	#themeIsLight = false;
	matugenScheme = $state('scheme-vibrant');
	matugenContrast = $state(0.25);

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
	overviewBlur = $state(0);
	runtimeFallbackToBuiltin = $state(false);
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
	#scanSeq = 0;
	#applySeq = 0;
	#startupSyncSeq = 0;
	#lumSeq = new Map<string, number>();
	#statusTimer: ReturnType<typeof setTimeout> | null = null;
	#configEngine: WallpaperEngineId | null = null;
	#configMatugenSync: boolean | null = null;
	#suppressSelfSettingEvent = false;

	activeEngine = $derived.by<ResolvedWallpaperEngine>(() =>
		resolveEngine(this.preferredEngine, this.engines)
	);
	renderBuiltinSurface = $derived(
		this.activeEngine === 'builtin' || this.runtimeFallbackToBuiltin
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
		this.#enginesCache = detectEngines();
		this.runtimeFallbackToBuiltin = false;
		if (!this.#store.dirty) {
			this.#store.reload();
		}
		const saved = this.#store.current;
		this.currentPath = saved.currentPath && fileExists(saved.currentPath) ? saved.currentPath : '';
		const cleanByOutput: Record<string, string> = {};
		for (const [k, p] of Object.entries(saved.byOutput ?? {})) {
			if (typeof p === 'string' && fileExists(p)) cleanByOutput[k] = p;
		}
		this.byOutput = cleanByOutput;
		this.#syncFromConfig(ctx, { applyLive: false });

		const offSetting = ctx.on('host:setting-changed', (payload: any) => {
			if (this.#suppressSelfSettingEvent) return;
			if (!payload || typeof payload !== 'object' || payload.moduleId !== 'wallpaper') return;
			this.#applySettingChange(camelKey(String(payload.key ?? '')), payload.value);
		});

		const offConfigApplied = ctx.on('host:config-applied', () => {
			this.#syncFromConfig(ctx, { applyLive: true });
		});

		const offTheme = ctx.on('host:theme-changed', (ev: any) => {
			if (ev && typeof ev === 'object' && typeof ev.isLight === 'boolean') {
				const changed = this.#themeIsLight !== ev.isLight;
				this.#themeIsLight = ev.isLight;
				if (changed && this.matugenSync && this.matugenAvailable && this.currentPath) {
					void this.#runMatugen(this.currentPath);
				}
			}
		});

		if (this.currentPath) {
			void this.#updateLuminance(this.currentPath);
		}
		for (const [k, p] of Object.entries(cleanByOutput)) {
			void this.#updateLuminance(p, k);
		}
		if (
			this.activeEngine !== 'builtin' &&
			(this.currentPath || Object.keys(cleanByOutput).length > 0)
		) {
			void this.#syncExternalEngineOnStartup(++this.#startupSyncSeq);
		}

		return () => {
			offSetting();
			offConfigApplied();
			offTheme();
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
					proc.kill('SIGTERM');
				} catch {
					try {
						proc.kill('SIGKILL');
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
				proc.kill('SIGTERM');
			} catch {
				try {
					proc.kill('SIGKILL');
				} catch {
					// ignore
				}
			}
		}
	}

	#stopExternalWallpaperDaemons(): void {
		if (findBinary('awww')) {
			void execAsync(['awww', 'kill']).catch(() => {});
		}
		if (findBinary('swww')) {
			void execAsync(['swww', 'kill']).catch(() => {});
		}
	}

	stop(): void {
		this.#scanSeq++;
		this.#applySeq++;
		this.#startupSyncSeq++;
		this.#lumSeq.clear();
		this.#killSwaybg();
		this.#stopExternalWallpaperDaemons();
		if (this.#statusTimer !== null) {
			clearTimeout(this.#statusTimer);
			this.#statusTimer = null;
		}
		if (this.#store.dirty) {
			this.#store.flush();
		}
		this.scanning = false;
		this.applyingPath = '';
		this.pickerOpen = false;
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return getSharedWmBusClient(explicitCtx ?? this.ctx) as unknown as CompositorContract | undefined;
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
			const list = monitors.all;
			for (let i = 0; i < list.length; i++) {
				const mon = list[i];
				const conn = mon.connector || `Monitor ${i + 1}`;
				const mdl = mon.model ?? '';
				const mfr = mon.manufacturer ?? '';
				const edidKey =
					mon.connector || mfr || mdl ? `${mfr}:${mdl}:${mon.connector ?? ''}` : conn;
				out.push({
					edidKey,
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

	#persist(flushNow = false): void {
		this.#store.set({
			currentPath: this.currentPath,
			byOutput: { ...this.byOutput },
			preferredEngine: this.preferredEngine,
			matugenSync: this.matugenSync,
			customDirs: this.#store.current.customDirs ?? [],
			configEngine: this.#configEngine,
			configMatugenSync: this.#configMatugenSync
		});
		if (flushNow) {
			void this.#store.flushAsync();
		}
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
		const lumKey = !edidKey || edidKey === 'all' ? 'all' : edidKey;
		const seq = (this.#lumSeq.get(lumKey) ?? 0) + 1;
		this.#lumSeq.set(lumKey, seq);

		const lum = await sampleTopStripLuminanceAsync(imagePath);
		if (lum === null || this.#lumSeq.get(lumKey) !== seq) return;
		const isLight = lum >= LIGHT_TOP_STRIP_THRESHOLD;
		if (lumKey === 'all') {
			this.topStripLuminance = lum;
			this.isLightTopStrip = isLight;
		} else {
			this.lightTopStripByOutput = { ...this.lightTopStripByOutput, [lumKey]: isLight };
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
		this.#enginesCache = detectEngines();
		const seq = ++this.#scanSeq;
		this.#hasScanned = true;
		this.scanning = true;
		try {
			const home = getHomeDir();
			const rawFolders = cfgValue(this.ctx?.config, 'folders');
			const cfgFolders = Array.isArray(rawFolders) ? (rawFolders as string[]) : [];

			const dirs = new Set<string>();
			if (this.currentPath) {
				const slash = this.currentPath.lastIndexOf('/');
				if (slash > 0) dirs.add(this.currentPath.slice(0, slash));
				else if (slash === 0) dirs.add('/');
			}
			const defaultHomeDirs = home
				? [
						`${home}/Pictures/Wallpapers`,
						`${home}/Wallpapers`,
						`${home}/Pictures`,
						`${home}/Downloads`
					]
				: [];
			for (const raw of [
				...cfgFolders,
				...defaultHomeDirs,
				...(this.#store.current.customDirs ?? [])
			]) {
				const expanded = home ? String(raw).replace(/^~(?=\/|$)/, home) : String(raw);
				if (expanded && (await isDirAsync(expanded))) dirs.add(expanded);
			}

			const found = new Map<string, WallpaperItem>();
			for (const d of dirs) {
				if (seq !== this.#scanSeq) return;
				await scanDirectoryImagesAsync(d, 1, home, found);
			}
			if (seq !== this.#scanSeq) return;

			if (this.currentPath && (await isRegularFileAsync(this.currentPath)) && !found.has(this.currentPath)) {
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
			if (seq === this.#scanSeq) {
				this.scanning = false;
			}
		}
	}

	/**
	 * Reconciles `ctx.config` (`settings.json`) against `wallpaper_state.json`.
	 * Changes coming from `settings.json` / profiles / Settings UI always override stale
	 * persisted state, while preserving picker overrides when `settings.json` has not changed.
	 */
	#syncFromConfig(ctx: ModuleContext, opts: { applyLive: boolean }): void {
		this.#enginesCache = detectEngines();
		const saved = this.#store.current;
		const cfg = ctx.config as Record<string, unknown> | undefined;
		const validCfgEngine = parseEngineId(cfgValue(cfg, 'engine'));
		const rawCfgMatugenSync = cfgValue(cfg, 'matugenSync');
		const cfgMatugenSync = typeof rawCfgMatugenSync === 'boolean' ? rawCfgMatugenSync : null;

		const savedEngine = parseEngineId(saved.preferredEngine) ?? 'auto';
		let nextEngine: WallpaperEngineId;
		if (saved.configEngine === undefined) {
			nextEngine =
				validCfgEngine !== null && validCfgEngine !== 'auto' ? validCfgEngine : savedEngine;
		} else if (validCfgEngine !== saved.configEngine) {
			nextEngine = validCfgEngine ?? 'auto';
		} else {
			nextEngine = savedEngine;
		}

		let nextMatugenSync: boolean;
		if (saved.configMatugenSync === undefined) {
			nextMatugenSync = cfgMatugenSync !== null ? cfgMatugenSync : Boolean(saved.matugenSync);
		} else if (cfgMatugenSync !== saved.configMatugenSync) {
			nextMatugenSync = cfgMatugenSync ?? false;
		} else {
			nextMatugenSync = Boolean(saved.matugenSync);
		}

		const nextOverviewBlur = parseOverviewBlur(cfgValue(cfg, 'overviewBlur'));
		const nextMatugenScheme = parseMatugenScheme(cfgValue(cfg, 'matugenScheme'));
		const nextMatugenContrast = parseMatugenContrast(cfgValue(cfg, 'matugenContrast'));

		const prevEngine = this.preferredEngine;
		const prevActiveEngine = this.activeEngine;
		const prevMatugenSync = this.matugenSync;
		const prevScheme = this.matugenScheme;
		const prevContrast = this.matugenContrast;

		this.preferredEngine = nextEngine;
		this.overviewBlur = nextOverviewBlur;
		this.matugenScheme = nextMatugenScheme;
		this.matugenContrast = nextMatugenContrast;
		this.matugenSync = nextMatugenSync;
		this.#configEngine = validCfgEngine;
		this.#configMatugenSync = cfgMatugenSync;

		if (
			nextEngine !== saved.preferredEngine ||
			nextMatugenSync !== Boolean(saved.matugenSync) ||
			validCfgEngine !== saved.configEngine ||
			cfgMatugenSync !== saved.configMatugenSync
		) {
			this.#persist(true);
		}

		if (opts.applyLive) {
			if (nextEngine !== prevEngine) {
				this.runtimeFallbackToBuiltin = false;
				if (prevActiveEngine === 'swaybg' && this.activeEngine !== 'swaybg') {
					this.#killSwaybg();
				}
				if (
					this.activeEngine !== 'builtin' &&
					(this.currentPath || Object.keys(this.byOutput).length > 0)
				) {
					void this.#syncExternalEngineOnStartup(++this.#startupSyncSeq);
				}
			}
			if (
				nextMatugenSync &&
				this.matugenAvailable &&
				this.currentPath &&
				(nextMatugenSync !== prevMatugenSync ||
					nextMatugenScheme !== prevScheme ||
					nextMatugenContrast !== prevContrast)
			) {
				void this.#runMatugen(this.currentPath);
			}
		}
	}

	/** Applies one owned-setting change live (shared by Settings UI, `sauce set`, config edits, and panel controls). */
	#applySettingChange(key: string, value: unknown): void {
		switch (key) {
			case 'engine':
				this.setEngineFromSettings(value);
				break;
			case 'overviewBlur':
				this.overviewBlur = parseOverviewBlur(value);
				break;
			case 'matugenScheme':
				this.matugenScheme = parseMatugenScheme(value);
				if (this.matugenSync && this.matugenAvailable && this.currentPath) {
					void this.#runMatugen(this.currentPath);
				}
				break;
			case 'matugenContrast':
				this.matugenContrast = parseMatugenContrast(value);
				if (this.matugenSync && this.matugenAvailable && this.currentPath) {
					void this.#runMatugen(this.currentPath);
				}
				break;
			case 'matugenSync':
				this.setMatugenSyncFromSettings(value);
				break;
			case 'autoTheme':
				// Turning auto-theme on re-extracts the accent from the current wallpaper immediately.
				if (value !== false && this.currentPath && fileExists(this.currentPath)) {
					this.ctx?.emit('theme:apply-image', { path: this.currentPath, force: true });
				}
				break;
		}
	}

	/** Notifies the Settings window that a store-owned value changed outside the Settings UI. */
	#announceSetting(key: string, value: unknown): void {
		this.#suppressSelfSettingEvent = true;
		try {
			this.ctx?.emit('host:setting-changed', { moduleId: 'wallpaper', key, value });
		} finally {
			this.#suppressSelfSettingEvent = false;
		}
	}

	/** Applies an `engine` change coming from Settings / `settings.json`, overriding stale state cleanly. */
	setEngineFromSettings(rawValue: unknown): void {
		this.#enginesCache = detectEngines();
		const parsed = parseEngineId(rawValue);
		const next: WallpaperEngineId = parsed ?? 'auto';
		const nextCfgEngine: WallpaperEngineId | null = parsed;
		const engineChanged = next !== this.preferredEngine;
		const cfgChanged = nextCfgEngine !== this.#configEngine;
		if (!engineChanged && !cfgChanged) return;

		const beforeActive = this.activeEngine;
		this.preferredEngine = next;
		this.#configEngine = nextCfgEngine;
		if (engineChanged) {
			this.runtimeFallbackToBuiltin = false;
		}
		this.#persist(true);

		if (engineChanged && this.ctx) {
			if (beforeActive === 'swaybg' && this.activeEngine !== 'swaybg') this.#killSwaybg();
			if (this.activeEngine !== 'builtin' && (this.currentPath || Object.keys(this.byOutput).length > 0)) {
				void this.#syncExternalEngineOnStartup(++this.#startupSyncSeq);
			}
		}
	}

	/** Applies a `matugenSync` change coming from Settings / `settings.json`, overriding stale state cleanly. */
	setMatugenSyncFromSettings(rawValue: unknown): void {
		const next = rawValue === true;
		const nextCfgSync: boolean | null = typeof rawValue === 'boolean' ? rawValue : null;
		const syncChanged = next !== this.matugenSync;
		const cfgChanged = nextCfgSync !== this.#configMatugenSync;
		if (!syncChanged && !cfgChanged) return;

		this.matugenSync = next;
		this.#configMatugenSync = nextCfgSync;
		this.#persist(true);

		if (syncChanged && next && this.ctx && this.matugenAvailable && this.currentPath) {
			void this.#runMatugen(this.currentPath);
		}
	}

	/**
	 * Switches the preferred wallpaper backend live: persists it, re-syncs the active engine,
	 * and (when `announce`) refreshes any open Settings page.
	 */
	setPreferredEngine(next: WallpaperEngineId, announce = true): void {
		this.#enginesCache = detectEngines();
		if (next === this.preferredEngine) return;
		const before = this.activeEngine;
		this.preferredEngine = next;
		this.runtimeFallbackToBuiltin = false;
		this.#persist(true);
		if (before === 'swaybg' && this.activeEngine !== 'swaybg') this.#killSwaybg();
		if (this.activeEngine !== 'builtin' && (this.currentPath || Object.keys(this.byOutput).length > 0)) {
			void this.#syncExternalEngineOnStartup(++this.#startupSyncSeq);
		}
		if (announce) this.#announceSetting('engine', next);
	}

	cycleEngine(): void {
		const available: WallpaperEngineId[] = [
			'auto',
			...this.engines.filter((e) => e.available).map((e) => e.id)
		];
		const idx = available.indexOf(this.preferredEngine);
		this.setPreferredEngine(available[(idx + 1) % available.length]);
	}

	setMatugenSync(next: boolean, announce = true): void {
		if (next === this.matugenSync) return;
		this.matugenSync = next;
		this.#persist(true);
		if (next && this.matugenAvailable && this.currentPath) {
			void this.#runMatugen(this.currentPath);
		}
		if (announce) this.#announceSetting('matugenSync', next);
	}

	toggleMatugenSync(): void {
		this.setMatugenSync(!this.matugenSync);
	}

	async #runMatugen(imagePath: string): Promise<void> {
		const args = [
			'matugen',
			'image',
			'--mode',
			this.#themeIsLight ? 'light' : 'dark',
			'--type',
			this.matugenScheme,
			'--contrast',
			String(this.matugenContrast),
			imagePath
		];
		await execAsync(args).catch(() => {});
	}

	async #ensureDaemonRunning(
		daemonBin: 'awww-daemon' | 'swww-daemon',
		queryBin: 'awww' | 'swww'
	): Promise<boolean> {
		try {
			await execAsync([queryBin, 'query']);
			return true;
		} catch {
			// Daemon socket not active yet; attempt to start if installed
		}
		if (!findBinary(daemonBin)) return false;
		try {
			const proc = spawn([daemonBin], { stdout: 'ignore', stderr: 'ignore', isolate: 'background' });
			void proc.closeStdin().catch(() => {});
		} catch {
			return false;
		}
		for (let i = 0; i < 8; i++) {
			await new Promise((r) => setTimeout(r, 150));
			try {
				await execAsync([queryBin, 'query']);
				return true;
			} catch {
				// Keep waiting until socket is ready
			}
		}
		return false;
	}

	async #syncExternalEngineOnStartup(seq: number): Promise<void> {
		const engine = this.activeEngine;
		if (engine === 'builtin') {
			this.runtimeFallbackToBuiltin = false;
			return;
		}
		try {
			let allOk = true;
			let queryOut = '';
			if (engine === 'awww' || engine === 'swww') {
				const daemonBin = engine === 'awww' ? 'awww-daemon' : 'swww-daemon';
				const ready = await this.#ensureDaemonRunning(daemonBin, engine);
				if (seq !== this.#startupSyncSeq) return;
				if (!ready) {
					this.runtimeFallbackToBuiltin = true;
					return;
				}
				queryOut = await execAsync([engine, 'query']).catch(() => '');
				if (seq !== this.#startupSyncSeq) return;
			}

			const hasPerOutput = Object.keys(this.byOutput).length > 0;
			if (!hasPerOutput) {
				if (this.currentPath) {
					const alreadySet =
						(engine === 'awww' || engine === 'swww') &&
						queryOut.includes(`image: ${this.currentPath}`);
					if (!alreadySet) {
						allOk = await this.#runEngine(engine, this.currentPath);
					}
				}
			} else {
				const targets = this.listOutputTargets();
				for (const t of targets) {
					const imgPath = this.byOutput[t.edidKey] || this.byOutput[t.connector] || this.currentPath;
					if (!imgPath) continue;
					const alreadySet =
						(engine === 'awww' || engine === 'swww') &&
						queryOut
							.split('\n')
							.some((ln) => ln.includes(`${t.connector}:`) && ln.includes(`image: ${imgPath}`));
					if (!alreadySet) {
						const ok = await this.#runEngine(engine, imgPath, t.connector);
						if (!ok) allOk = false;
					}
				}
				if (targets.length === 0 && this.currentPath) {
					const alreadySet =
						(engine === 'awww' || engine === 'swww') &&
						queryOut.includes(`image: ${this.currentPath}`);
					if (!alreadySet) {
						allOk = await this.#runEngine(engine, this.currentPath);
					}
				}
			}

			if (seq !== this.#startupSyncSeq) return;
			this.runtimeFallbackToBuiltin = !allOk;
		} catch {
			if (seq === this.#startupSyncSeq) {
				this.runtimeFallbackToBuiltin = true;
			}
		}
	}

	async #runEngine(
		engine: ResolvedWallpaperEngine,
		path: string,
		connector?: string
	): Promise<boolean> {
		try {
			switch (engine) {
				case 'awww': {
					const ready = await this.#ensureDaemonRunning('awww-daemon', 'awww');
					if (!ready) return false;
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
					const ready = await this.#ensureDaemonRunning('swww-daemon', 'swww');
					if (!ready) return false;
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
					const proc = spawn(argv, { stdout: 'ignore', stderr: 'ignore', isolate: 'background' });
					void proc.closeStdin().catch(() => {});
					this.#swaybgProcs.set(key, proc);
					void proc.exited.then(() => {
						if (this.#swaybgProcs.get(key) === proc) {
							this.#swaybgProcs.delete(key);
						}
					});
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
		if (!trimmed || !(await isRegularFileAsync(trimmed))) return false;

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

		const seq = ++this.#applySeq;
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
		this.runtimeFallbackToBuiltin = engine !== 'builtin' && !ok;

		if (this.matugenSync && this.matugenAvailable) {
			void this.#runMatugen(trimmed);
		}

		void this.#updateLuminance(trimmed, resolvedEdidKey);
		this.ctx?.emit('wallpaper:changed', {
			path: this.currentPath,
			target: resolvedEdidKey ?? 'all',
			byOutput: { ...this.byOutput }
		});
		// `autoTheme` (default on) is read fresh on every apply so toggling it takes effect immediately.
		if (cfgValue(this.ctx?.config, 'autoTheme') !== false) {
			this.ctx?.emit('theme:apply-image', { path: trimmed, force: true });
		}

		if (seq === this.#applySeq) {
			this.applyingPath = '';
			this.#setStatus(
				ok
					? resolvedConnector
						? `Applied to ${resolvedConnector} via ${engine}`
						: `Applied via ${engine}`
					: `Using native layer (${engine} failed)`
			);
		}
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
