/**
 * Silent, Zero-Clipboard Live Window Thumbnail Service (`src/modules/window-switcher/thumbs.svelte.ts`).
 *
 * Lazily spawns `dist/native/shell-thumbs` (which uses Wayland `ext-image-copy-capture-v1` +
 * `ext-foreign-toplevel-image-capture-source-v1` + `ext-foreign-toplevel-list-v1`), communicates
 * over async stdin/stdout NDJSON with zero idle CPU, and exposes reactive thumbnail lookup +
 * cached `Gdk.Texture` instances for `WindowSwitcherOverlay` and `DockSurface`.
 */

import { getGI } from '#gtk';
import { getEnv, getHomeDir, isExecutableSync } from '#host/env';
import type {
	WindowThumbEntry,
	WindowThumbLookupTarget,
	WindowThumbsContract
} from './types.ts';

interface ShellThumbMsg {
	type?: string;
	id?: string;
	appId?: string;
	title?: string;
	path?: string;
	width?: number;
	height?: number;
}

function normalizePosixPath(rawPath: string): string {
	const cleaned = rawPath.replace(/\/+/g, '/');
	const isAbs = cleaned.startsWith('/');
	const parts = cleaned.split('/');
	const out: string[] = [];
	for (const part of parts) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
			else if (!isAbs) out.push('..');
		} else {
			out.push(part);
		}
	}
	return (isAbs ? '/' : '') + out.join('/');
}

function findNativeHelper(name: string): string | null {
	if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
		return null;
	}

	const GLib = getGI('GLib', '2.0');
	const candidates: string[] = [];
	const pushCandidate = (p: string) => {
		const norm = normalizePosixPath(p);
		if (norm && !candidates.includes(norm)) candidates.push(norm);
	};

	const envDir = getEnv('SHELL_NATIVE_DIR');
	if (envDir) {
		pushCandidate(`${envDir.replace(/\/+$/, '')}/${name}`);
	}

	const programPath = (globalThis as Record<string, any>).imports?.system?.programPath;
	if (typeof programPath === 'string' && programPath.trim()) {
		const dir =
			typeof GLib?.path_get_dirname === 'function'
				? String(GLib.path_get_dirname(programPath))
				: programPath.replace(/\/[^/]*$/, '') || '.';
		pushCandidate(`${dir}/native/${name}`);
		pushCandidate(`${dir}/dist/native/${name}`);
		pushCandidate(`${dir}/../dist/native/${name}`);
		pushCandidate(`${dir}/../native/${name}`);
	}

	const cwd =
		typeof GLib?.get_current_dir === 'function'
			? String(GLib.get_current_dir())
			: typeof process !== 'undefined' && typeof process.cwd === 'function'
				? process.cwd()
				: '';
	if (cwd) {
		pushCandidate(`${cwd}/dist/native/${name}`);
	}

	const userConfigDir =
		typeof GLib?.get_user_config_dir === 'function'
			? String(GLib.get_user_config_dir())
			: getEnv('XDG_CONFIG_HOME') || `${getHomeDir()}/.config`;
	pushCandidate(`${userConfigDir}/shell/native/${name}`);

	const userDataDir =
		typeof GLib?.get_user_data_dir === 'function'
			? String(GLib.get_user_data_dir())
			: getEnv('XDG_DATA_HOME') || `${getHomeDir()}/.local/share`;
	pushCandidate(`${userDataDir}/shell/native/${name}`);
	pushCandidate(`${getHomeDir()}/.local/share/shell/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/native/${name}`);
	pushCandidate(`/usr/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/lib/shell/native/${name}`);

	for (const candidate of candidates) {
		if (isExecutableSync(candidate)) {
			return candidate;
		}
	}
	return null;
}

const MAX_TEXTURE_CACHE_ENTRIES = 48;
const MAX_CAPTURE_APP_CACHE_ENTRIES = 64;

class WindowThumbsService implements WindowThumbsContract {
	available = $state(true);
	version = $state(0);

	private proc: any = null;
	private stdinStream: any = null;
	private stdoutStream: any = null;
	private cancellable: any = null;
	private started = false;
	private destroyed = false;
	private entrySeq = 0;

	private readonly byId = new Map<string, WindowThumbEntry>();
	private readonly textureCache = new Map<string, { version: number; texture: any }>();
	private readonly pendingLoads = new Set<string>();
	private readonly writeQueue: string[] = [];
	private writing = false;
	private lastCaptureAllMs = 0;
	private readonly lastCaptureAppMs = new Map<string, number>();
	private versionBumpTimer: ReturnType<typeof setTimeout> | null = null;

	private scheduleVersionBump(): void {
		if (this.versionBumpTimer !== null) return;
		this.versionBumpTimer = setTimeout(() => {
			this.versionBumpTimer = null;
			if (!this.destroyed) {
				this.version += 1;
			}
		}, 16);
	}

	private ensureStarted(): boolean {
		if (!this.available || this.destroyed) return false;
		if (this.started && this.proc) return true;

		const Gio = getGI('Gio', '2.0');
		if (!Gio?.SubprocessLauncher || !Gio?.DataInputStream) {
			this.available = false;
			return false;
		}

		const binPath = findNativeHelper('shell-thumbs');
		if (!binPath) {
			this.available = false;
			return false;
		}

		try {
			const flags =
				Gio.SubprocessFlags.STDIN_PIPE |
				Gio.SubprocessFlags.STDOUT_PIPE |
				Gio.SubprocessFlags.STDERR_SILENCE;
			const launcher = new Gio.SubprocessLauncher({ flags });
			launcher.unsetenv?.('LD_PRELOAD');
			launcher.unsetenv?.('FONTCONFIG_FILE');
			const proc = launcher.spawnv([binPath]);
			if (!proc) {
				this.available = false;
				return false;
			}

			this.proc = proc;
			this.started = true;
			this.cancellable = new Gio.Cancellable();
			this.stdinStream = proc.get_stdin_pipe?.() ?? null;
			const rawStdout = proc.get_stdout_pipe?.() ?? null;
			this.stdoutStream = rawStdout ? new Gio.DataInputStream({ base_stream: rawStdout }) : null;

			this.readNextLine();
			if (typeof proc.wait_async === 'function') {
				proc.wait_async(this.cancellable, () => {
					if (this.proc === proc) {
						this.cleanupProcess();
					}
				});
			}
			return true;
		} catch {
			this.available = false;
			this.cleanupProcess();
			return false;
		}
	}

	private cleanupProcess(): void {
		const proc = this.proc;
		const cancel = this.cancellable;
		this.proc = null;
		this.stdinStream = null;
		this.stdoutStream = null;
		this.cancellable = null;
		this.started = false;
		this.writing = false;
		this.writeQueue.length = 0;

		try {
			cancel?.cancel?.();
		} catch {
			// ignore
		}
		try {
			proc?.force_exit?.();
		} catch {
			// ignore
		}
	}

	private readNextLine(): void {
		const stream = this.stdoutStream;
		const cancel = this.cancellable;
		if (!stream || !cancel || cancel.is_cancelled?.()) return;

		const GLib = getGI('GLib', '2.0');
		const prio = GLib?.PRIORITY_DEFAULT ?? 0;

		try {
			stream.read_line_async(prio, cancel, (src: any, res: any) => {
				try {
					const [lineBytes] = src.read_line_finish_utf8
						? [src.read_line_finish_utf8(res)[0]]
						: src.read_line_finish(res);
					if (lineBytes === null || lineBytes === undefined) {
						this.cleanupProcess();
						return;
					}
					const text =
						typeof lineBytes === 'string'
							? lineBytes
							: new TextDecoder().decode(lineBytes);
					if (text.trim().length > 0) {
						this.handleLine(text);
					}
					this.readNextLine();
				} catch {
					if (!cancel.is_cancelled?.()) {
						this.cleanupProcess();
					}
				}
			});
		} catch {
			this.cleanupProcess();
		}
	}

	private handleLine(rawLine: string): void {
		let msg: ShellThumbMsg;
		try {
			msg = JSON.parse(rawLine) as ShellThumbMsg;
		} catch {
			return;
		}

		if (msg.type === 'unsupported') {
			this.available = false;
			this.cleanupProcess();
			return;
		}

		if (msg.type === 'closed' && typeof msg.id === 'string' && msg.id) {
			const deleted = this.byId.delete(msg.id);
			this.textureCache.delete(msg.id);
			if (deleted) {
				this.version += 1;
			}
			return;
		}

		if (
			msg.type === 'thumb' &&
			typeof msg.id === 'string' &&
			msg.id &&
			typeof msg.path === 'string' &&
			msg.path
		) {
			this.entrySeq += 1;
			const entry: WindowThumbEntry = {
				id: msg.id,
				appId: typeof msg.appId === 'string' ? msg.appId : '',
				title: typeof msg.title === 'string' ? msg.title : '',
				path: msg.path,
				width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : 0,
				height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : 0,
				version: this.entrySeq
			};
			this.byId.set(entry.id, entry);
			// Keep any previous decoded Gdk.Texture in textureCache while decoding the updated PPM
			// asynchronously so LiveThumbFrame never flashes back to a fallback icon mid-refresh,
			// and avoid bumping `version` until the decoded Gdk.Texture is ready (single atomic swap).
			this.decodePpmTextureAsync(entry);
		}
	}

	private enqueueCommand(cmd: string): void {
		if (!this.ensureStarted() || !this.stdinStream) return;
		const line = cmd.endsWith('\n') ? cmd : `${cmd}\n`;
		if (this.writeQueue.length < 16) {
			this.writeQueue.push(line);
		}
		if (!this.writing) {
			this.drainWriteQueue();
		}
	}

	private drainWriteQueue(): void {
		if (this.writing || this.writeQueue.length === 0) return;
		const stream = this.stdinStream;
		const cancel = this.cancellable;
		const GLib = getGI('GLib', '2.0');
		if (!stream || !GLib?.Bytes) {
			this.writeQueue.length = 0;
			return;
		}

		const next = this.writeQueue.shift()!;
		this.writing = true;
		const bytes = new TextEncoder().encode(next);
		const gbytes = new GLib.Bytes(bytes);
		const prio = GLib.PRIORITY_DEFAULT ?? 0;

		try {
			stream.write_bytes_async(gbytes, prio, cancel, (s: any, res: any) => {
				try {
					s.write_bytes_finish(res);
				} catch {
					// stream closed
				}
				this.writing = false;
				if (this.writeQueue.length > 0 && this.stdinStream === s) {
					this.drainWriteQueue();
				}
			});
		} catch {
			this.writing = false;
		}
	}

	requestCaptureAll(): void {
		if (!this.available || this.destroyed) return;
		const now = Date.now();
		const cooldownMs = this.textureCache.size > 0 ? 1200 : 180;
		if (now - this.lastCaptureAllMs < cooldownMs) return;
		this.lastCaptureAllMs = now;
		this.enqueueCommand('capture-all');
	}

	requestCaptureApp(appId: string): void {
		if (!this.available || this.destroyed) return;
		const clean = appId.trim().replace(/[\r\n]/g, '');
		if (!clean) return;
		const now = Date.now();
		const key = clean.toLowerCase();
		const last = this.lastCaptureAppMs.get(key) ?? 0;
		if (now - last < 180) return;
		this.lastCaptureAppMs.delete(key);
		this.lastCaptureAppMs.set(key, now);
		while (this.lastCaptureAppMs.size > MAX_CAPTURE_APP_CACHE_ENTRIES) {
			const oldest = this.lastCaptureAppMs.keys().next().value;
			if (oldest === undefined) break;
			this.lastCaptureAppMs.delete(oldest);
		}
		this.enqueueCommand(`capture-app ${clean}`);
	}

	requestCaptureWindow(id: number | string): void {
		if (!this.available || this.destroyed) return;
		const clean = String(id).trim().replace(/[\r\n]/g, '');
		if (!clean) return;
		this.enqueueCommand(`capture ${clean}`);
	}

	getThumb(win: WindowThumbLookupTarget): WindowThumbEntry | null {
		// Touch reactive version so Svelte $derived / $effect tracks updates
		void this.version;

		const idKey = String(win.id);
		const exact = this.byId.get(idKey);
		if (exact) return exact;

		// Fallback for compositors whose ext-foreign-toplevel identifier differs from IPC window ID
		const appLower = (win.appId ?? '').trim().toLowerCase();
		const title = (win.title ?? '').trim();
		if (!appLower && !title) return null;

		let appMatch: WindowThumbEntry | null = null;
		for (const entry of this.byId.values()) {
			const eApp = entry.appId.trim().toLowerCase();
			const eTitle = entry.title.trim();
			if (appLower && eApp === appLower) {
				if (title && eTitle === title) return entry;
				if (!appMatch) appMatch = entry;
			}
		}
		return appMatch;
	}

	getThumbPath(win: WindowThumbLookupTarget): string | null {
		return this.getThumb(win)?.path ?? null;
	}

	/**
	 * Decodes a binary PPM (`P6`) file directly into a `Gdk.MemoryTexture` asynchronously —
	 * ZERO `gdk-pixbuf`, ZERO `glycin`/`bwrap` sandbox subprocesses, ZERO main-thread blocking!
	 */
	private decodePpmTextureAsync(entry: WindowThumbEntry): void {
		const loadKey = `${entry.id}:${entry.version}`;
		if (this.pendingLoads.has(loadKey)) return;
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gio?.File?.new_for_path || !GLib?.Bytes || !Gdk?.MemoryTexture?.new) return;

		this.pendingLoads.add(loadKey);
		const file = Gio.File.new_for_path(entry.path);
		file.load_contents_async(this.cancellable, (src: any, res: any) => {
			this.pendingLoads.delete(loadKey);
			if (this.destroyed) return;
			try {
				const [ok, raw] = src.load_contents_finish(res);
				if (!ok || !raw || raw.length < 12) return;
				const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
				// Header format: "P6\n<width> <height>\n255\n" followed by w*h*3 RGB bytes
				if (bytes[0] !== 0x50 || bytes[1] !== 0x36) return;
				let pos = 2;
				const tokens: number[] = [];
				const len = bytes.length;
				while (tokens.length < 3 && pos < len) {
					// Skip whitespace & comments
					while (pos < len) {
						const c = bytes[pos];
						if (c === 0x23) {
							while (pos < len && bytes[pos] !== 0x0a) pos++;
						} else if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
							pos++;
						} else {
							break;
						}
					}
					let val = 0;
					let digits = 0;
					while (pos < len && bytes[pos] >= 0x30 && bytes[pos] <= 0x39) {
						val = val * 10 + (bytes[pos] - 0x30);
						digits++;
						pos++;
					}
					if (digits === 0) return;
					tokens.push(val);
				}
				if (tokens.length !== 3) return;
				// Exactly one whitespace byte separates maxval from raw RGB payload
				if (pos >= len) return;
				pos += 1;
				const [w, h, maxVal] = tokens;
				if (w <= 0 || h <= 0 || w > 2048 || h > 2048 || maxVal !== 255) return;
				const expectedBytes = w * h * 3;
				if (pos + expectedBytes > len) return;

				const rgb = bytes.subarray(pos, pos + expectedBytes);
				const gbytes = GLib.Bytes.new(rgb);
				const fmt = Gdk.MemoryFormat?.R8G8B8;
				if (fmt === undefined) return;
				const tex = Gdk.MemoryTexture.new(w, h, fmt, gbytes, w * 3);
				if (!tex) return;

				// Only cache if this entry is still current
				const cur = this.byId.get(entry.id);
				if (cur && cur.version === entry.version) {
					this.textureCache.delete(entry.id);
					this.textureCache.set(entry.id, { version: entry.version, texture: tex });
					while (this.textureCache.size > MAX_TEXTURE_CACHE_ENTRIES) {
						const oldest = this.textureCache.keys().next().value;
						if (oldest === undefined) break;
						this.textureCache.delete(oldest);
					}
					this.scheduleVersionBump();
				}
			} catch {
				// File may have been unlinked between events; ignore cleanly
			}
		});
	}

	getThumbTexture(win: WindowThumbLookupTarget): any | null {
		const entry = this.getThumb(win);
		if (!entry) return null;

		const cached = this.textureCache.get(entry.id);
		if (cached && cached.version === entry.version) {
			// Refresh LRU order on cache hit
			this.textureCache.delete(entry.id);
			this.textureCache.set(entry.id, cached);
			return cached.texture;
		}

		// Kick off zero-subprocess async decode; returns cached previous frame (if any) until ready
		this.decodePpmTextureAsync(entry);
		return cached?.texture ?? null;
	}

	reset(): void {
		this.destroyed = false;
		this.available = true;
	}

	destroy(): void {
		this.destroyed = true;
		if (this.versionBumpTimer !== null) {
			clearTimeout(this.versionBumpTimer);
			this.versionBumpTimer = null;
		}
		if (this.stdinStream) {
			try {
				const GLib = getGI('GLib', '2.0');
				if (GLib?.Bytes && typeof this.stdinStream.write_bytes === 'function') {
					this.stdinStream.write_bytes(
						new GLib.Bytes(new TextEncoder().encode('quit\n')),
						null
					);
				}
			} catch {
				// ignore
			}
		}
		this.cleanupProcess();
		this.byId.clear();
		this.textureCache.clear();
		this.lastCaptureAppMs.clear();
		this.version += 1;
	}
}

export const windowThumbsService = new WindowThumbsService();
