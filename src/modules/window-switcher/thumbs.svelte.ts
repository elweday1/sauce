/**
 * Silent, Zero-Clipboard Live Window Thumbnail Service (`src/modules/window-switcher/thumbs.svelte.ts`).
 *
 * Lazily spawns `dist/native/thumbs` (which uses Wayland `ext-image-copy-capture-v1` +
 * `ext-foreign-toplevel-image-capture-source-v1` + `ext-foreign-toplevel-list-v1`), communicates
 * over async stdin/stdout NDJSON with zero idle CPU, and exposes reactive thumbnail lookup +
 * cached `Gdk.Texture` instances for `WindowSwitcherOverlay` and `DockSurface`.
 */

import { findNativeBinary } from '#host/native';
import {
	createDmabufSocketServer,
	type DmabufFrameMetadata,
	type DmabufFramePayload,
	type DmabufReceiverHandle
} from '#sys/dmabuf';
import { readBytes } from '#sys/fs';
import { spawn, type ChildProcess } from '#sys/process';
import {
	paintableFromDmabuf,
	paintableFromRgbaBytes,
	paintableFromRgbBytes,
	releasePaintable,
	supportsDmabufTexture,
	type PaintableHandle
} from '#ui/image';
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

const MAX_TEXTURE_CACHE_ENTRIES = 24;
const MAX_CAPTURE_APP_CACHE_ENTRIES = 64;
const IDLE_EXIT_MS = 45_000;

class WindowThumbsService implements WindowThumbsContract {
	available = $state(true);
	version = $state(0);

	private proc: ChildProcess | null = null;
	private dmabufServer: DmabufReceiverHandle | null = null;
	private ioAbort: AbortController | null = null;
	private started = false;
	private destroyed = false;
	private streaming = false;
	private entrySeq = 0;

	private readonly byId = new Map<string, WindowThumbEntry>();
	private readonly textureCache = new Map<string, { version: number; texture: PaintableHandle }>();
	private readonly pendingLoads = new Set<string>();
	private readonly writeQueue: string[] = [];
	private writing = false;
	private lastCaptureAllMs = 0;
	private readonly lastCaptureAppMs = new Map<string, number>();
	private versionBumpTimer: ReturnType<typeof setTimeout> | null = null;
	private idleExitTimer: ReturnType<typeof setTimeout> | null = null;

	private clearIdleExitTimer(): void {
		if (this.idleExitTimer !== null) {
			clearTimeout(this.idleExitTimer);
			this.idleExitTimer = null;
		}
	}

	private scheduleIdleExit(): void {
		this.clearIdleExitTimer();
		if (this.destroyed || this.streaming || !this.started || !this.proc) return;
		this.idleExitTimer = setTimeout(() => {
			this.idleExitTimer = null;
			if (!this.destroyed && !this.streaming && this.started && this.proc) {
				this.stopIdleProcess();
			}
		}, IDLE_EXIT_MS);
	}

	private clearTextureCache(): void {
		for (const entry of this.textureCache.values()) {
			releasePaintable(entry.texture);
		}
		this.textureCache.clear();
	}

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

		const binPath = findNativeBinary('thumbs');
		if (!binPath) {
			this.available = false;
			return false;
		}

		try {
			if (!this.ioAbort) {
				this.ioAbort = new AbortController();
			}
			this.dmabufServer?.close();
			const srv = createDmabufSocketServer(null, (meta, payload) =>
				this.handleDmabufFrame(meta, payload)
			);
			this.dmabufServer = srv?.handle ?? null;
			const args = srv
				? [
						'--dmabuf-sock',
						srv.sockPath,
						...(supportsDmabufTexture() ? ['--dmabuf-zerocopy'] : [])
					]
				: [];
			const proc = spawn([binPath, ...args], {
				stdout: 'pipe',
				stderr: 'ignore',
				env: { LD_PRELOAD: undefined, FONTCONFIG_FILE: undefined }
			});
			this.proc = proc;
			this.started = true;
			void this.consumeStdout(proc);
			void proc.exited.then(() => {
				if (this.proc === proc) {
					this.cleanupProcess();
				}
			});
			return true;
		} catch {
			this.available = false;
			this.cleanupProcess();
			return false;
		}
	}

	private shutdownProcess(proc: ChildProcess): void {
		this.dmabufServer?.close();
		this.dmabufServer = null;
		const killTimer = setTimeout(() => {
			try {
				proc.kill?.('SIGKILL');
			} catch {
				// ignore
			}
		}, 350);
		void proc.exited
			.finally(() => {
				clearTimeout(killTimer);
			})
			.catch(() => {});
		void proc
			.writeStdin('quit\n')
			.catch(() => {})
			.finally(() => {
				try {
					void proc.closeStdin?.();
				} catch {
					// ignore
				}
			});
	}

	private stopIdleProcess(): void {
		this.clearIdleExitTimer();
		const proc = this.proc;
		if (!proc) return;
		this.proc = null;
		this.started = false;
		this.writing = false;
		this.writeQueue.length = 0;
		this.shutdownProcess(proc);
	}

	private cleanupProcess(): void {
		this.clearIdleExitTimer();
		const proc = this.proc;
		this.proc = null;
		this.started = false;
		this.streaming = false;
		this.writing = false;
		this.writeQueue.length = 0;
		this.dmabufServer?.close();
		this.dmabufServer = null;

		try {
			void proc?.closeStdin?.();
		} catch {
			// ignore
		}
		try {
			proc?.kill?.('SIGKILL');
		} catch {
			// ignore
		}
	}

	private async consumeStdout(proc: ChildProcess): Promise<void> {
		try {
			for await (const line of proc.stdoutLines) {
				if (this.destroyed || this.proc !== proc) break;
				if (line.trim().length > 0) {
					this.handleLine(line);
				}
			}
		} catch {
			// stream closed
		}
		if (this.proc === proc) {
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
			const prevTex = this.textureCache.get(msg.id);
			if (prevTex) releasePaintable(prevTex.texture);
			this.textureCache.delete(msg.id);
			if (deleted) {
				this.scheduleVersionBump();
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
		if (!this.ensureStarted() || !this.proc) return;
		const line = cmd.endsWith('\n') ? cmd : `${cmd}\n`;
		if (this.writeQueue.length < 16) {
			this.writeQueue.push(line);
		}
		if (!this.writing) {
			void this.drainWriteQueue();
		}
		if (!this.streaming) {
			this.scheduleIdleExit();
		}
	}

	private async drainWriteQueue(): Promise<void> {
		if (this.writing || this.writeQueue.length === 0) return;
		const proc = this.proc;
		if (!proc) {
			this.writeQueue.length = 0;
			return;
		}

		this.writing = true;
		try {
			while (this.writeQueue.length > 0 && this.proc === proc && !this.destroyed) {
				const next = this.writeQueue.shift()!;
				await proc.writeStdin(next);
			}
		} catch {
			// stream closed
		} finally {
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

	startStreamAll(): void {
		if (!this.available || this.destroyed) return;
		this.streaming = true;
		this.clearIdleExitTimer();
		this.enqueueCommand('stream-all');
	}

	startStreamApp(appId: string): void {
		if (!this.available || this.destroyed) return;
		const clean = appId.trim().replace(/[\r\n]/g, '');
		if (!clean) return;
		this.streaming = true;
		this.clearIdleExitTimer();
		this.enqueueCommand(`stream-app ${clean}`);
	}

	startStreamWindow(id: number | string): void {
		if (!this.available || this.destroyed) return;
		const clean = String(id).trim().replace(/[\r\n]/g, '');
		if (!clean) return;
		this.streaming = true;
		this.clearIdleExitTimer();
		this.enqueueCommand(`stream ${clean}`);
	}

	stopStream(): void {
		this.streaming = false;
		if (!this.available || this.destroyed || !this.started) {
			this.clearIdleExitTimer();
			return;
		}
		this.enqueueCommand('stream-stop');
		this.scheduleIdleExit();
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
	 * Decodes a binary PPM (`P6`) file directly into an opaque GPU `PaintableHandle` asynchronously —
	 * ZERO `gdk-pixbuf`, ZERO `glycin`/`bwrap` sandbox subprocesses, ZERO main-thread blocking!
	 */
	private cacheTexture(id: string, version: number, tex: PaintableHandle): void {
		const prev = this.textureCache.get(id);
		if (prev) releasePaintable(prev.texture);
		this.textureCache.delete(id);
		this.textureCache.set(id, { version, texture: tex });
		while (this.textureCache.size > MAX_TEXTURE_CACHE_ENTRIES) {
			const oldest = this.textureCache.keys().next().value;
			if (oldest === undefined) break;
			const evicted = this.textureCache.get(oldest);
			this.textureCache.delete(oldest);
			if (evicted) releasePaintable(evicted.texture);
		}
		this.scheduleVersionBump();
	}

	private handleDmabufFrame(meta: DmabufFrameMetadata, payload: DmabufFramePayload): void {
		if (payload.kind === 'dmabuf' && (this.destroyed || !meta.id)) {
			paintableFromDmabuf({
				width: 0,
				height: 0,
				fourcc: 0,
				modifierLo: 0,
				modifierHi: 0,
				fds: payload.fds,
				offsets: [],
				strides: []
			});
			return;
		}
		if (this.destroyed || !meta.id) return;

		const tex: PaintableHandle | null =
			payload.kind === 'dmabuf'
				? paintableFromDmabuf({
						width: meta.width,
						height: meta.height,
						fourcc: meta.fourcc ?? 0,
						modifierLo: meta.modifierLo ?? 0,
						modifierHi: meta.modifierHi ?? 0,
						fds: payload.fds,
						offsets: meta.offsets ?? [],
						strides: meta.strides ?? [],
						premultiplied: true
					})
				: paintableFromRgbaBytes(payload.rgba, meta.width, meta.height, meta.width * 4);
		if (!tex) return;

		this.entrySeq += 1;
		const entry: WindowThumbEntry = {
			id: meta.id,
			appId: typeof meta.appId === 'string' ? meta.appId : '',
			title: typeof meta.title === 'string' ? meta.title : '',
			path: '',
			width: typeof meta.width === 'number' && meta.width > 0 ? meta.width : 0,
			height: typeof meta.height === 'number' && meta.height > 0 ? meta.height : 0,
			version: this.entrySeq
		};
		this.byId.set(entry.id, entry);
		this.cacheTexture(entry.id, entry.version, tex);
	}

	/**
	 * Decodes a binary PPM (`P6`) file directly into an opaque GPU `PaintableHandle` asynchronously —
	 * ZERO `gdk-pixbuf`, ZERO `glycin`/`bwrap` sandbox subprocesses, ZERO main-thread blocking!
	 */
	private decodePpmTextureAsync(entry: WindowThumbEntry): void {
		const loadKey = `${entry.id}:${entry.version}`;
		if (this.pendingLoads.has(loadKey)) return;

		if (!this.ioAbort) {
			this.ioAbort = new AbortController();
		}
		this.pendingLoads.add(loadKey);
		void readBytes(entry.path, { signal: this.ioAbort.signal })
			.then((raw) => {
				if (this.destroyed || !raw || raw.length < 12) return;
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
				const tex = paintableFromRgbBytes(rgb, w, h, w * 3);
				if (!tex) return;

				// Only cache if this entry is still current
				const cur = this.byId.get(entry.id);
				if (cur && cur.version === entry.version) {
					this.cacheTexture(entry.id, entry.version, tex);
				} else {
					releasePaintable(tex);
				}
			})
			.catch(() => {
				// File may have been unlinked between events or aborted; ignore cleanly
			})
			.finally(() => {
				this.pendingLoads.delete(loadKey);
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

		// Kick off zero-subprocess async decode for SHM/PPM fallback; DMA-BUF populates cacheTexture directly
		if (entry.path) {
			this.decodePpmTextureAsync(entry);
		}
		return cached?.texture ?? null;
	}

	reset(): void {
		this.clearIdleExitTimer();
		this.destroyed = false;
		this.available = true;
		this.streaming = false;
		this.lastCaptureAllMs = 0;
	}

	destroy(): void {
		this.destroyed = true;
		this.streaming = false;
		this.clearIdleExitTimer();
		if (this.versionBumpTimer !== null) {
			clearTimeout(this.versionBumpTimer);
			this.versionBumpTimer = null;
		}
		this.ioAbort?.abort();
		this.ioAbort = null;
		const proc = this.proc;
		if (proc) {
			this.proc = null;
			this.started = false;
			this.writing = false;
			this.writeQueue.length = 0;
			this.shutdownProcess(proc);
		} else {
			this.cleanupProcess();
		}
		this.byId.clear();
		this.clearTextureCache();
		this.pendingLoads.clear();
		this.lastCaptureAppMs.clear();
		this.lastCaptureAllMs = 0;
		this.version += 1;
	}
}

export const windowThumbsService = new WindowThumbsService();
