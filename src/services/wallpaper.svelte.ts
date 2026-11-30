/**
 * Pluggable DMS Wallpaper Service — supports external Wayland wallpaper daemons
 * (`awww`, `swww`, `swaybg`, `hyprpaper`, `dms`) AND a built-in native Wayland
 * `layer="background"` fallback surface, plus optional `matugen` palette sync.
 *
 * Uses zero-subprocess `GLib.find_program_in_path` + `Gio.File.enumerate_children`
 * so idle CPU stays at 0.0%.
 */

import { execAsync, getGI } from 'svelte-gjs';
import { getHomeDir, readJsonFile } from '../lib/theme.js';
import { readShellState, writeShellState } from '../shell/lib/state-store.js';
import { shellConfig } from './config.svelte.ts';

export type WallpaperEngineId = 'auto' | 'awww' | 'swww' | 'dms' | 'hyprpaper' | 'swaybg' | 'builtin';
export type ResolvedWallpaperEngine = Exclude<WallpaperEngineId, 'auto'>;

export interface WallpaperItem {
	path: string;
	name: string;
	folder: string;
	folderLabel: string;
	mtime: number;
	sizeBytes: number;
}

export interface WallpaperEngineInfo {
	id: ResolvedWallpaperEngine;
	label: string;
	available: boolean;
	description: string;
}

interface PersistedWallpaperState {
	currentPath?: string;
	preferredEngine?: WallpaperEngineId;
	matugenSync?: boolean;
	customDirs?: string[];
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'jxl', 'bmp']);
const MIN_WALLPAPER_BYTES = 20 * 1024; // skip tiny icons/thumbnails

function findBinary(name: string): boolean {
	const GLib = getGI('GLib', '2.0');
	try {
		return Boolean(GLib?.find_program_in_path?.(name));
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
			id: 'dms',
			label: 'External IPC',
			available: findBinary('dms'),
			description: 'External desktop wallpaper daemon'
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

function resolveEngine(preferred: WallpaperEngineId, engines: WallpaperEngineInfo[]): ResolvedWallpaperEngine {
	if (preferred !== 'auto') {
		const found = engines.find((e) => e.id === preferred && e.available);
		if (found) return found.id;
	}
	// Prefer dedicated Wayland wallpaper daemons when installed; otherwise render natively on layer="background"
	const order: ResolvedWallpaperEngine[] = ['awww', 'swww', 'hyprpaper', 'swaybg', 'builtin'];
	for (const id of order) {
		if (engines.find((e) => e.id === id && e.available)) return id;
	}
	return 'builtin';
}

function readDmsWallpaperPath(): string {
	const home = getHomeDir();
	const session = readJsonFile<any>(`${home}/.local/state/dms/session.json`);
	if (typeof session?.wallpaperPath === 'string' && fileExists(session.wallpaperPath)) {
		return session.wallpaperPath;
	}
	return '';
}

function shortFolderLabel(dir: string, home: string): string {
	if (dir === home) return 'Home';
	const rel = dir.startsWith(home + '/') ? dir.slice(home.length + 1) : dir;
	const parts = rel.split('/').filter(Boolean);
	return parts[parts.length - 1] || dir;
}

function scanDirectoryImages(dirPath: string, depth: number, home: string, out: Map<string, WallpaperItem>): void {
	if (depth < 0 || !dirExists(dirPath)) return;
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return;

	try {
		const dir = Gio.File.new_for_path(dirPath);
		const enumerator = dir.enumerate_children(
			'standard::name,standard::type,standard::size,time::modified',
			Gio.FileQueryInfoFlags.NONE,
			null
		);
		let info: any;
		let count = 0;
		while ((info = enumerator.next_file(null)) !== null && count < 300) {
			count++;
			const name = String(info.get_name() ?? '');
			if (!name || name.startsWith('.')) continue;
			const fullPath = `${dirPath}/${name}`;
			const ftype = info.get_file_type();
			if (ftype === Gio.FileType.DIRECTORY) {
				if (name === 'Screenshots' || name === 'Snaps' || name === 'thumbnails') continue;
				if (depth > 0) scanDirectoryImages(fullPath, depth - 1, home, out);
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
		enumerator.close(null);
	} catch {
		// unreadable dir
	}
}

export class WallpaperService {
	readonly #home = getHomeDir();
	readonly #persisted = readShellState<PersistedWallpaperState>('wallpaper_state.json', {});
	readonly engines = detectEngines();
	readonly matugenAvailable = findBinary('matugen');

	currentPath = $state<string>('');
	preferredEngine = $state<WallpaperEngineId>('auto');
	matugenSync = $state<boolean>(false);
	items = $state<WallpaperItem[]>([]);
	applyingPath = $state<string>('');
	statusMessage = $state<string>('');
	pickerOpen = $state<boolean>(false);

	openPicker(): void {
		this.ensureScanned();
		this.pickerOpen = true;
	}

	closePicker(): void {
		this.pickerOpen = false;
	}

	togglePicker(): boolean {
		if (this.pickerOpen) {
			this.pickerOpen = false;
		} else {
			this.ensureScanned();
			this.pickerOpen = true;
		}
		return this.pickerOpen;
	}

	activeEngine = $derived.by<ResolvedWallpaperEngine>(() => {
		const kdlEngine = shellConfig.current.wallpaper.engine;
		const effectivePref: WallpaperEngineId =
			this.preferredEngine !== 'auto'
				? this.preferredEngine
				: kdlEngine === 'native'
					? 'builtin'
					: (kdlEngine as WallpaperEngineId);
		return resolveEngine(effectivePref, this.engines);
	});
	folders = $derived.by(() => {
		const counts = new Map<string, { path: string; label: string; count: number }>();
		for (const item of this.items) {
			const existing = counts.get(item.folder);
			if (existing) existing.count++;
			else counts.set(item.folder, { path: item.folder, label: item.folderLabel, count: 1 });
		}
		return Array.from(counts.values()).sort((a, b) => b.count - a.count);
	});

	#hasScanned = false;
	#listeners = new Set<(path: string) => void>();

	constructor() {
		const initialPath =
			(this.#persisted.currentPath && fileExists(this.#persisted.currentPath)
				? this.#persisted.currentPath
				: '') || readDmsWallpaperPath();
		this.currentPath = initialPath;
		this.preferredEngine = this.#persisted.preferredEngine ?? 'auto';
		this.matugenSync = Boolean(this.#persisted.matugenSync);
	}

	onChanged(fn: (path: string) => void): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	#persist() {
		writeShellState('wallpaper_state.json', {
			currentPath: this.currentPath,
			preferredEngine: this.preferredEngine,
			matugenSync: this.matugenSync,
			customDirs: this.#persisted.customDirs ?? []
		});
	}

	#scan() {
		this.#hasScanned = true;
		const GLib = getGI('GLib', '2.0');
		const dirs = new Set<string>();
		if (this.currentPath && GLib?.path_get_dirname) {
			dirs.add(GLib.path_get_dirname(this.currentPath));
		}
		for (const d of [
			...shellConfig.current.wallpaper.folders,
			`${this.#home}/Pictures/Wallpapers`,
			`${this.#home}/Wallpapers`,
			`${this.#home}/Pictures`,
			`${this.#home}/Downloads`,
			...(this.#persisted.customDirs ?? [])
		]) {
			if (dirExists(d)) dirs.add(d);
		}

		const found = new Map<string, WallpaperItem>();
		for (const d of dirs) {
			scanDirectoryImages(d, 1, this.#home, found);
		}
		if (this.currentPath && fileExists(this.currentPath) && !found.has(this.currentPath)) {
			const base = this.currentPath.slice(this.currentPath.lastIndexOf('/') + 1);
			const dot = base.lastIndexOf('.');
			const dir = this.currentPath.slice(0, this.currentPath.lastIndexOf('/'));
			found.set(this.currentPath, {
				path: this.currentPath,
				name: dot > 0 ? base.slice(0, dot) : base,
				folder: dir,
				folderLabel: shortFolderLabel(dir, this.#home),
				mtime: Math.floor(Date.now() / 1000),
				sizeBytes: MIN_WALLPAPER_BYTES
			});
		}

		this.items = Array.from(found.values()).sort((a, b) => b.mtime - a.mtime);
		if (!this.currentPath && this.items.length > 0) {
			this.currentPath = this.items[0].path;
		}
	}

	async #runEngine(engine: ResolvedWallpaperEngine, path: string): Promise<boolean> {
		try {
			switch (engine) {
				case 'awww':
					await execAsync([
						'awww',
						'img',
						path,
						'--transition-type',
						'grow',
						'--transition-fps',
						'60',
						'--transition-duration',
						'0.8'
					]);
					return true;
				case 'swww':
					await execAsync([
						'swww',
						'img',
						path,
						'--transition-type',
						'grow',
						'--transition-fps',
						'60',
						'--transition-duration',
						'0.8'
					]);
					return true;
				case 'dms':
					await execAsync(['dms', 'ipc', 'call', 'wallpaper', 'set', path]);
					return true;
				case 'hyprpaper':
					await execAsync(['hyprctl', 'hyprpaper', 'preload', path]);
					await execAsync(['hyprctl', 'hyprpaper', 'wallpaper', `,${path}`]);
					return true;
				case 'swaybg':
					await execAsync(['pkill', '-x', 'swaybg']).catch(() => {});
					execAsync(['swaybg', '-i', path, '-m', 'fill']).catch(() => {});
					return true;
				case 'builtin':
					return true;
			}
		} catch {
			return false;
		}
	}

	ensureScanned() {
		if (!this.#hasScanned) this.#scan();
	}

	refresh() {
		this.#scan();
	}

	setPreferredEngine(engine: WallpaperEngineId) {
		this.preferredEngine = engine;
		this.#persist();
	}

	cycleEngine() {
		const available: WallpaperEngineId[] = [
			'auto',
			...this.engines.filter((e) => e.available).map((e) => e.id)
		];
		const idx = available.indexOf(this.preferredEngine);
		this.preferredEngine = available[(idx + 1) % available.length];
		this.#persist();
	}

	toggleMatugenSync() {
		this.matugenSync = !this.matugenSync;
		this.#persist();
	}

	async applyWallpaper(path: string) {
		if (!path || !fileExists(path)) return;
		this.applyingPath = path;
		this.currentPath = path;
		this.#persist();

		const engine = this.activeEngine;
		const ok = await this.#runEngine(engine, path);
		if (this.matugenSync && this.matugenAvailable) {
			execAsync(['matugen', 'image', path]).catch(() => {});
		}
		for (const fn of this.#listeners) {
			try {
				fn(path);
			} catch {
				// ignore listener error
			}
		}
		this.statusMessage = ok ? `Applied via ${engine}` : `Using native layer (${engine} failed)`;
		this.applyingPath = '';
		setTimeout(() => {
			if (this.statusMessage) this.statusMessage = '';
		}, 2600);
	}

	nextWallpaper() {
		if (!this.#hasScanned) this.#scan();
		if (this.items.length === 0) return;
		const idx = this.items.findIndex((i) => i.path === this.currentPath);
		const next = this.items[(idx + 1) % this.items.length];
		if (next) void this.applyWallpaper(next.path);
	}

	prevWallpaper() {
		if (!this.#hasScanned) this.#scan();
		if (this.items.length === 0) return;
		const idx = this.items.findIndex((i) => i.path === this.currentPath);
		const prev = this.items[(idx - 1 + this.items.length) % this.items.length];
		if (prev) void this.applyWallpaper(prev.path);
	}

	randomWallpaper() {
		if (!this.#hasScanned) this.#scan();
		if (this.items.length <= 1) return;
		const candidates = this.items.filter((i) => i.path !== this.currentPath);
		const pick = candidates[Math.floor(Math.random() * candidates.length)];
		if (pick) void this.applyWallpaper(pick.path);
	}
}

export const wallpaper = new WallpaperService();
