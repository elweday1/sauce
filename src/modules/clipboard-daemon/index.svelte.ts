/**
 * Hardened Native Wayland Clipboard History Provider (`src/providers/clipboard/native.svelte.ts`).
 *
 * Security & architecture:
 * - Primary backend: persistent native `dist/native/shell-clipboard` (`ext-data-control-v1`)
 *   with built-in `x-kde-passwordManagerHint` privacy filtering (password managers never stored)
 *   and `0700`/`0600` PNG storage in `$XDG_RUNTIME_DIR/shell/clip/`.
 * - Fallback backend (`cliphist` when `shell-clipboard` is unavailable): uses `execWithStdin`
 *   and direct `argv` arrays exclusively — ZERO `bash -lc`, 100% immune to command injection!
 * - Persistent pinned entries backed by async `JsonStore` (`~/.local/state/shell/clipboard-pins.json`),
 *   initialized lazily in `start()` and cleanly flushed/destroyed in `stop()`.
 * - ZERO import-time or constructor side effects.
 */

import type {
	ClipboardContract,
	ClipboardEntry,
	ClipboardEntryKind
} from './types.ts';
import type { SessionContract } from '#modules/logind-idle/types';
import {
	copyToClipboard,
	execAsync,
	getGI,
	getStateDir,
	JsonStore
} from '#gtk';
import { fileExistsSync, findProgramInPathSync } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import {
	createCleanSubprocessLauncher,
	execBinaryWithStdin,
	execWithStdin,
	findNativeBinary,
	spawnNdjsonDaemon,
	writeBytesAsync,
	type NdjsonDaemonHandle
} from './util.ts';

interface ShellClipboardItemMsg {
	id: number;
	kind: 'text' | 'image';
	mime?: string | null;
	preview?: string | null;
	text?: string | null;
	imagePath?: string | null;
	size?: number;
	ts?: number;
}

interface ShellClipboardEventMsg extends Partial<ShellClipboardItemMsg> {
	event?: string;
	items?: ShellClipboardItemMsg[];
}

interface PersistedPin {
	id: string;
	kind: ClipboardEntryKind;
	mime: string;
	preview: string;
	text?: string;
	imagePath?: string;
	size: number;
	timestamp: number;
}

const MAX_PINS = 32;
const MAX_HISTORY = 60;
const PASSWORD_MANAGER_HINT_MIMES = new Set([
	'x-kde-passwordmanagerhint',
	'application/x-kde-passwordmanagerhint'
]);

async function currentClipboardHasPasswordManagerHint(): Promise<boolean> {
	if (!findProgramInPathSync('wl-paste')) return false;
	try {
		const raw = await execAsync(['wl-paste', '--list-types']);
		if (!raw) return false;
		for (const line of raw.split('\n')) {
			const mime = line.trim().toLowerCase();
			if (PASSWORD_MANAGER_HINT_MIMES.has(mime)) {
				return true;
			}
		}
	} catch {
		// wl-paste empty or unavailable
	}
	return false;
}

function makePreview(text: string): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > 140 ? `${collapsed.slice(0, 140)}…` : collapsed;
}

function mapNativeItem(raw: ShellClipboardItemMsg): ClipboardEntry {
	const kind: ClipboardEntryKind = raw.kind === 'image' ? 'image' : 'text';
	const text = kind === 'text' && typeof raw.text === 'string' ? raw.text : undefined;
	const preview =
		typeof raw.preview === 'string' && raw.preview.length > 0
			? raw.preview
			: text
				? makePreview(text)
				: kind === 'image'
					? 'Image'
					: '';

	return {
		id: String(raw.id),
		kind,
		mime:
			typeof raw.mime === 'string' && raw.mime.length > 0
				? raw.mime
				: kind === 'image'
					? 'image/png'
					: 'text/plain;charset=utf-8',
		preview,
		text,
		imagePath: kind === 'image' && typeof raw.imagePath === 'string' ? raw.imagePath : undefined,
		size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : text?.length ?? 0,
		timestamp: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : Date.now(),
		pinned: false
	};
}

/**
 * Pipes raw bytes directly into `wl-copy` over `STDIN_PIPE` with zero shell invocation.
 * Closes stdin immediately after writing so `wl-copy` forks cleanly without blocking.
 */
async function pipeBytesToWlCopy(bytes: Uint8Array, mime?: string): Promise<boolean> {
	const Gio = getGI('Gio', '2.0');
	const wlCopyBin = findProgramInPathSync('wl-copy');
	if (!Gio || !wlCopyBin) return false;

	const argv = mime ? [wlCopyBin, '--type', mime] : [wlCopyBin];
	const flags =
		Gio.SubprocessFlags.STDIN_PIPE |
		Gio.SubprocessFlags.STDOUT_SILENCE |
		Gio.SubprocessFlags.STDERR_SILENCE;

	const launcher = createCleanSubprocessLauncher(flags);
	if (!launcher) return false;

	try {
		const proc = launcher.spawnv(argv);
		proc.wait_async?.(null, () => {});
		const stdin = proc.get_stdin_pipe?.();
		if (!stdin) return false;
		await writeBytesAsync(stdin, bytes);
		try {
			stdin.close(null);
		} catch {
			// ignore
		}
		return true;
	} catch {
		return false;
	}
}

function readFileBytesAsync(filePath: string): Promise<Uint8Array | null> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			const file = Gio.File.new_for_path(filePath);
			file.load_contents_async(null, (src: any, res: any) => {
				try {
					const [ok, contents] = src.load_contents_finish(res);
					resolve(ok && contents ? (contents as Uint8Array) : null);
				} catch {
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

function copyImageBytesViaGdk(bytes: Uint8Array, mime: string): boolean {
	try {
		const Gdk = getGI('Gdk', '4.0');
		const GLib = getGI('GLib', '2.0');
		const clipboard = Gdk?.Display?.get_default?.()?.get_clipboard?.();
		if (!clipboard || !Gdk?.ContentProvider?.new_for_bytes || !GLib?.Bytes) return false;
		const gbytes = GLib.Bytes.new ? GLib.Bytes.new(bytes) : new GLib.Bytes(bytes);
		const provider = Gdk.ContentProvider.new_for_bytes(mime || 'image/png', gbytes);
		clipboard.set_content(provider);
		return true;
	} catch {
		return false;
	}
}

async function copyImageFileToClipboard(filePath: string, mime: string): Promise<boolean> {
	const bytes = await readFileBytesAsync(filePath);
	if (!bytes || bytes.length === 0) return false;
	const targetMime = mime || 'image/png';
	const ok = await pipeBytesToWlCopy(bytes, targetMime);
	if (ok) return true;
	return copyImageBytesViaGdk(bytes, targetMime);
}

function getPinnedImagesDir(): string {
	return `${getStateDir('shell')}/clipboard-pins`;
}

async function persistPinnedImageAsync(
	srcPath: string,
	pinId: string,
	mime: string
): Promise<string> {
	const pinsDir = getPinnedImagesDir();
	if (srcPath.startsWith(`${pinsDir}/`)) return srcPath;
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File || !GLib) return srcPath;
	const ext = mime.includes('jpeg')
		? 'jpg'
		: mime.includes('webp')
			? 'webp'
			: mime.includes('gif')
				? 'gif'
				: 'png';
	const destPath = `${pinsDir}/${pinId}.${ext}`;
	try {
		GLib.mkdir_with_parents?.(pinsDir, 0o700);
		const srcFile = Gio.File.new_for_path(srcPath);
		const dstFile = Gio.File.new_for_path(destPath);
		const priority = GLib.PRIORITY_DEFAULT_IDLE ?? 200;
		await new Promise<void>((resolve, reject) => {
			srcFile.copy_async(
				dstFile,
				Gio.FileCopyFlags?.OVERWRITE ?? 1,
				priority,
				null,
				null,
				(s: any, res: any) => {
					try {
						s.copy_finish(res);
						resolve();
					} catch (err) {
						reject(err);
					}
				}
			);
		});
		try {
			dstFile.set_attribute_uint32?.('unix::mode', 0o600, Gio.FileQueryInfoFlags?.NONE ?? 0, null);
		} catch {
			// non-fatal
		}
		return destPath;
	} catch {
		return srcPath;
	}
}

function cleanupPinnedImageIfOwned(imagePath?: string): void {
	if (!imagePath) return;
	const pinsDir = `${getPinnedImagesDir()}/`;
	if (!imagePath.startsWith(pinsDir)) return;
	try {
		getGI('GLib', '2.0')?.unlink?.(imagePath);
	} catch {
		// ignore
	}
}

class NativeClipboardProvider implements ClipboardContract {
	readonly id = 'clipboard-daemon';
	readonly apiVersion = HOST_API_VERSION;

	entries = $state.raw<ClipboardEntry[]>([]);

	#ctx: ModuleContext;
	#started = false;
	#usingNativeDaemon = false;
	#daemon: NdjsonDaemonHandle | null = null;
	#pinStore: JsonStore<PersistedPin[]> | null = null;
	#lockOverlayEngaged = false;
	#unsubLock: (() => void) | null = null;
	#unsubUnlock: (() => void) | null = null;

	// Live non-pinned history from `shell-clipboard` or `cliphist`
	#history: ClipboardEntry[] = [];
	#pins: PersistedPin[] = [];
	// Raw `cliphist list` lines indexed by entry ID for safe `execWithStdin(['cliphist', 'delete'], rawLine)`
	#cliphistRawLines = new Map<string, string>();
	#cliphistKnownIds = new Set<string>();
	#cliphistHydrated = false;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	#isSessionLocked(): boolean {
		if (this.#lockOverlayEngaged) return true;
		const session = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(session?.locked);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		this.#unsubLock = this.#ctx.on('lock:engaged', () => {
			this.#lockOverlayEngaged = true;
		});
		this.#unsubUnlock = this.#ctx.on('lock:released', () => {
			this.#lockOverlayEngaged = false;
		});

		// Lazy-initialize async JsonStore for pinned items ONLY inside start()
		const pinsPath = `${getStateDir('shell')}/clipboard-pins.json`;
		this.#pinStore = new JsonStore<PersistedPin[]>({
			path: pinsPath,
			defaults: [],
			version: 1,
			debounceMs: 120
		});
		const saved = this.#pinStore.current;
		this.#pins = Array.isArray(saved)
			? saved
					.filter((p) => {
						if (!p || typeof p.id !== 'string' || typeof p.preview !== 'string') return false;
						if (p.kind === 'image' && p.imagePath && !fileExistsSync(p.imagePath)) return false;
						return true;
					})
					.slice(0, MAX_PINS)
			: [];
		this.#rebuildEntries();

		const nativeBin = findNativeBinary('shell-clipboard');
		if (nativeBin) {
			this.#usingNativeDaemon = true;
			this.#daemon = spawnNdjsonDaemon({
				argv: [nativeBin],
				initialBackoffMs: 500,
				maxBackoffMs: 8000,
				onMessage: (msg) => {
					if (!this.#started || !msg || typeof msg !== 'object') return;
					this.#handleNativeEvent(msg as ShellClipboardEventMsg);
				}
			});
		} else {
			this.#usingNativeDaemon = false;
			await this.refresh();
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#unsubLock) {
			try {
				this.#unsubLock();
			} catch {
				// ignore
			}
			this.#unsubLock = null;
		}
		if (this.#unsubUnlock) {
			try {
				this.#unsubUnlock();
			} catch {
				// ignore
			}
			this.#unsubUnlock = null;
		}
		this.#lockOverlayEngaged = false;

		if (this.#daemon) {
			this.#daemon.stop();
			this.#daemon = null;
		}
		if (this.#pinStore) {
			this.#pinStore.destroy();
			this.#pinStore = null;
		}
		this.#cliphistRawLines.clear();
		this.#cliphistKnownIds.clear();
		this.#cliphistHydrated = false;
	}

	/* ---------- State Merging (Pinned First + Deduplicated Live History) ---------- */

	#matchesPin(entry: ClipboardEntry, pin: PersistedPin): boolean {
		if (entry.id === pin.id) return true;
		if (entry.kind === 'text' && pin.kind === 'text' && entry.text && pin.text) {
			return entry.text === pin.text;
		}
		if (entry.kind === 'image' && pin.kind === 'image' && entry.imagePath && pin.imagePath) {
			return entry.imagePath === pin.imagePath;
		}
		return false;
	}

	#rebuildEntries(): void {
		const merged: ClipboardEntry[] = [];

		for (const pin of this.#pins) {
			// If a matching item is also in live history, keep live item's fresh ID for native `set <id>`
			const liveMatch = this.#history.find((h) => this.#matchesPin(h, pin));
			merged.push({
				id: liveMatch ? liveMatch.id : pin.id,
				kind: pin.kind,
				mime: pin.mime,
				preview: pin.preview,
				text: pin.text ?? liveMatch?.text,
				imagePath: pin.imagePath ?? liveMatch?.imagePath,
				size: pin.size,
				timestamp: pin.timestamp,
				pinned: true
			});
		}

		for (const item of this.#history) {
			if (this.#pins.some((pin) => this.#matchesPin(item, pin))) continue;
			merged.push({ ...item, pinned: false });
		}

		this.entries = merged;
	}

	#persistPins(): void {
		this.#pinStore?.set([...this.#pins]);
	}

	/* ---------- `shell-clipboard` Daemon Event Handling ---------- */

	#handleNativeEvent(ev: ShellClipboardEventMsg): void {
		switch (ev.event) {
			case 'ready':
				this.#daemon?.sendLine('list');
				break;

			case 'list': {
				if (this.#isSessionLocked()) break;
				const rawList = Array.isArray(ev.items) ? ev.items : [];
				this.#history = rawList.map(mapNativeItem).slice(0, MAX_HISTORY);
				this.#rebuildEntries();
				break;
			}

			case 'added': {
				if (typeof ev.id !== 'number') break;
				if (this.#isSessionLocked()) {
					// Never record clipboard updates while the session is locked; purge from native daemon too
					this.#daemon?.sendLine(`delete ${ev.id}`);
					break;
				}
				const item = mapNativeItem(ev as ShellClipboardItemMsg);
				this.#history = [item, ...this.#history.filter((h) => h.id !== item.id)].slice(0, MAX_HISTORY);
				this.#rebuildEntries();
				break;
			}

			case 'selected': {
				if (typeof ev.id !== 'number') break;
				const sid = String(ev.id);
				const idx = this.#history.findIndex((h) => h.id === sid);
				if (idx > 0) {
					const [picked] = this.#history.splice(idx, 1);
					this.#history = [picked, ...this.#history];
					this.#rebuildEntries();
				}
				break;
			}

			case 'deleted': {
				if (typeof ev.id !== 'number') break;
				const did = String(ev.id);
				this.#history = this.#history.filter((h) => h.id !== did);
				this.#rebuildEntries();
				break;
			}

			case 'wiped': {
				this.#history = [];
				this.#rebuildEntries();
				break;
			}
		}
	}

	/* ---------- Contract Methods ---------- */

	async select(id: string): Promise<void> {
		if (!this.#started) return;
		const entry = this.entries.find((e) => e.id === id);
		if (!entry) return;

		if (this.#usingNativeDaemon && this.#daemon) {
			// If entry exists in live daemon history with a positive integer ID, select natively via ext-data-control-v1
			const isLive = this.#history.some((h) => h.id === id);
			if (isLive && /^\d+$/.test(id)) {
				this.#daemon.sendLine(`set ${id}`);
				return;
			}
			// Restored pinned snippet or image not yet in current daemon session: re-serve via wl-copy / GDK
			// (shell-clipboard immediately captures Wayland clipboard updates over ext-data-control-v1)
			if (entry.kind === 'text' && typeof entry.text === 'string') {
				const ok = await pipeBytesToWlCopy(new TextEncoder().encode(entry.text), 'text/plain;charset=utf-8');
				if (!ok) copyToClipboard(entry.text);
			} else if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
				await copyImageFileToClipboard(entry.imagePath, entry.mime || 'image/png');
			}
			return;
		}

		// Fallback: `cliphist` (zero shell!)
		if (entry.kind === 'text' && typeof entry.text === 'string') {
			const ok = await pipeBytesToWlCopy(new TextEncoder().encode(entry.text), 'text/plain;charset=utf-8');
			if (!ok) copyToClipboard(entry.text);
			return;
		}

		if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
			const ok = await copyImageFileToClipboard(entry.imagePath, entry.mime || 'image/png');
			if (ok) return;
		}

		if (findProgramInPathSync('cliphist') && /^\d+$/.test(id)) {
			const decoded = await execBinaryWithStdin(['cliphist', 'decode', id], null, 5000);
			if (decoded.ok && decoded.stdout.byteLength > 0) {
				const ok = await pipeBytesToWlCopy(
					decoded.stdout,
					entry.kind === 'image' ? entry.mime : 'text/plain;charset=utf-8'
				);
				if (!ok && entry.kind === 'text') {
					copyToClipboard(new TextDecoder('utf-8').decode(decoded.stdout));
				}
			}
		}
	}

	async remove(id: string): Promise<void> {
		if (!this.#started) return;

		// Remove from pins if present
		const entry = this.entries.find((e) => e.id === id);
		if (entry) {
			const removedPins = this.#pins.filter((p) => this.#matchesPin(entry, p) || p.id === id);
			if (removedPins.length > 0) {
				this.#pins = this.#pins.filter((p) => !this.#matchesPin(entry, p) && p.id !== id);
				for (const rp of removedPins) cleanupPinnedImageIfOwned(rp.imagePath);
				this.#persistPins();
			}
		}

		const rawLine = this.#cliphistRawLines.get(id);
		this.#cliphistRawLines.delete(id);
		this.#history = this.#history.filter((h) => h.id !== id);
		this.#rebuildEntries();

		if (this.#usingNativeDaemon && this.#daemon) {
			if (/^\d+$/.test(id)) {
				this.#daemon.sendLine(`delete ${id}`);
			}
			return;
		}

		// Safe zero-shell `cliphist delete` via STDIN_PIPE (NEVER `bash -lc`!)
		if (rawLine && findProgramInPathSync('cliphist')) {
			await execWithStdin(['cliphist', 'delete'], `${rawLine}\n`, { timeoutMs: 4000 });
		}
	}

	async togglePin(id: string): Promise<void> {
		if (!this.#started) return;
		const entry = this.entries.find((e) => e.id === id);
		if (!entry) return;

		const existingIdx = this.#pins.findIndex((p) => this.#matchesPin(entry, p) || p.id === id);
		if (existingIdx >= 0) {
			const removed = this.#pins[existingIdx];
			this.#pins = this.#pins.filter((_, i) => i !== existingIdx);
			cleanupPinnedImageIfOwned(removed?.imagePath);
			this.#persistPins();
			this.#rebuildEntries();
			return;
		}

		// Ensure full text is resolved before pinning in cliphist fallback mode
		let fullText = entry.text;
		if (entry.kind === 'text' && fullText === undefined && !this.#usingNativeDaemon) {
			if (findProgramInPathSync('cliphist') && /^\d+$/.test(id)) {
				const decoded = await execWithStdin(['cliphist', 'decode', id], '', { timeoutMs: 4000 });
				if (decoded.ok && decoded.stdout) {
					fullText = decoded.stdout;
				}
			}
			if (fullText === undefined) {
				fullText = entry.preview;
			}
		}

		const pinId = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
		let persistedImagePath = entry.imagePath;
		if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
			persistedImagePath = await persistPinnedImageAsync(entry.imagePath, pinId, entry.mime);
		}

		const pin: PersistedPin = {
			id: pinId,
			kind: entry.kind,
			mime: entry.mime,
			preview: entry.preview,
			text: fullText,
			imagePath: persistedImagePath,
			size: entry.size,
			timestamp: entry.timestamp
		};

		this.#pins = [pin, ...this.#pins].slice(0, MAX_PINS);
		this.#persistPins();
		this.#rebuildEntries();
	}

	async wipe(): Promise<void> {
		if (!this.#started) return;
		this.#history = [];
		this.#cliphistRawLines.clear();
		this.#cliphistKnownIds.clear();
		this.#rebuildEntries();

		if (this.#usingNativeDaemon && this.#daemon) {
			this.#daemon.sendLine('wipe');
			return;
		}

		if (findProgramInPathSync('cliphist')) {
			await execAsync(['cliphist', 'wipe']).catch(() => {});
		}
	}

	async refresh(): Promise<void> {
		if (!this.#started || this.#isSessionLocked()) return;
		if (this.#usingNativeDaemon && this.#daemon) {
			this.#daemon.sendLine('list');
			return;
		}

		if (!findProgramInPathSync('cliphist')) {
			this.#rebuildEntries();
			return;
		}

		try {
			const [isSecretOffer, out] = await Promise.all([
				currentClipboardHasPasswordManagerHint(),
				execAsync(['cliphist', 'list'])
			]);
			if (!this.#started) return;
			let lines = out
				.split('\n')
				.map((l) => l.trimEnd())
				.filter(Boolean)
				.slice(0, MAX_HISTORY);

			// Privacy filter for cliphist fallback: if the active Wayland offer advertises
			// `x-kde-passwordManagerHint` or `application/x-kde-passwordManagerHint`, skip storing
			// and purge any newly recorded top entry from cliphist.
			if (isSecretOffer && lines.length > 0) {
				const topLine = lines[0];
				const topTab = topLine.indexOf('\t');
				const topId = topTab > 0 ? topLine.slice(0, topTab).trim() : '';
				if (topId && (!this.#cliphistHydrated || !this.#cliphistKnownIds.has(topId))) {
					lines = lines.slice(1);
					void execWithStdin(['cliphist', 'delete'], `${topLine}\n`, { timeoutMs: 4000 }).catch(
						() => {}
					);
				}
			}

			const nextHistory: ClipboardEntry[] = [];
			this.#cliphistRawLines.clear();
			this.#cliphistKnownIds.clear();
			const now = Date.now();

			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx];
				const tab = line.indexOf('\t');
				if (tab <= 0) continue;
				const entryId = line.slice(0, tab).trim();
				const rest = line.slice(tab + 1);
				const binMatch = rest.match(/^\[\[\s*binary data\s+([^\]]+)\s*\]\]$/i);
				const isImage = Boolean(binMatch && /(png|jpe?g|webp|bmp|gif)/i.test(binMatch[1]));
				const mime = isImage
					? /jpe?g/i.test(binMatch?.[1] ?? '')
						? 'image/jpeg'
						: /webp/i.test(binMatch?.[1] ?? '')
							? 'image/webp'
							: 'image/png'
					: 'text/plain;charset=utf-8';

				this.#cliphistRawLines.set(entryId, line);
				this.#cliphistKnownIds.add(entryId);
				nextHistory.push({
					id: entryId,
					kind: isImage ? 'image' : 'text',
					mime,
					preview: isImage ? `Image (${binMatch?.[1]?.trim() ?? 'binary'})` : rest.trim(),
					size: rest.length,
					timestamp: now - idx * 1000,
					pinned: false
				});
			}

			this.#cliphistHydrated = true;
			this.#history = nextHistory;
			this.#rebuildEntries();
		} catch {
			// cliphist empty or unavailable
		}
	}
}

/** Headless module for native Wayland clipboard history (`provides: 'clipboard'`). */
export const clipboardDaemonModule: ModuleBehavior = {
	probe(): boolean {
		return findNativeBinary('shell-clipboard') !== null || findProgramInPathSync('cliphist') !== null;
	},

	async start(ctx: ModuleContext) {
		const instance = new NativeClipboardProvider(ctx);
		await instance.start();
		ctx.provide<ClipboardContract>('clipboard', instance);
		return () => instance.stop();
	}
};

export default clipboardDaemonModule;
