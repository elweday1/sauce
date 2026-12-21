/**
 * Hardened Native Wayland Clipboard History Provider (`src/modules/clipboard-daemon/index.svelte.ts`).
 *
 * Security & architecture:
 * - Primary backend: persistent native `dist/native/clipboard` (`ext-data-control-v1`)
 *   with built-in `x-kde-passwordManagerHint` privacy filtering (password managers never stored)
 *   and `0700`/`0600` image storage in `$XDG_RUNTIME_DIR/shell/clip/`.
 * - Fallback backend (`cliphist` when `dist/native/clipboard` is unavailable or unsupported by the
 *   compositor): uses `execWithStdin` / `execBinaryWithStdin` and direct `argv` arrays exclusively —
 *   ZERO `bash -lc`, 100% immune to command injection.
 * - Persistent pinned entries backed by async `JsonStore` (`~/.local/state/shell/clipboard-pins.json`),
 *   initialized lazily in `start()` and cleanly flushed/destroyed in `stop()`.
 * - ZERO import-time or constructor side effects.
 */

import type {
	ClipboardContract,
	ClipboardEntry,
	ClipboardEntryKind
} from './types.ts';
import type { SessionContract } from './deps.types.ts';
import { clipboard } from '#sys/desktop';
import { readBytes, remove, writeBytes } from '#sys/fs';
import { exec } from '#sys/process';
import { getStateDir, JsonStore } from '#sys/storage';
import { fileExistsSync, findProgramInPathSync } from '#host/env';
import {
	HOST_API_VERSION,
	type DoctorCheck,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import {
	execBinaryWithStdin,
	execWithStdin,
	findNativeBinary,
	spawnNdjsonDaemon,
	type NdjsonDaemonHandle
} from '#host/native';

interface ShellClipboardItemMsg {
	id: number;
	kind: 'text' | 'image';
	mime?: string | null;
	preview?: string | null;
	text?: string | null;
	imagePath?: string | null;
	hash?: string | null;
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
	hash?: string;
	size: number;
	timestamp: number;
}

const MAX_PINS = 32;
const MAX_HISTORY = 60;
const NATIVE_MAX_STDIN_LINE_BYTES = 32 * 1024 * 1024;
const NATIVE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const NATIVE_MAX_TEXT_BYTES = 256 * 1024;
const NATIVE_PUT_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const NATIVE_PUT_TEXT_MIMES = new Set([
	'text/plain;charset=utf-8',
	'text/plain',
	'text/html',
	'text/uri-list',
	'UTF8_STRING'
]);
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PASSWORD_MANAGER_HINT_MIMES = new Set([
	'x-kde-passwordmanagerhint',
	'application/x-kde-passwordmanagerhint'
]);

function isNativePutMimeAllowed(mime: string): boolean {
	if (NATIVE_PUT_IMAGE_MIMES.has(mime)) return true;
	if (NATIVE_PUT_TEXT_MIMES.has(mime)) return true;
	return mime.toLowerCase() === 'text/plain;charset=utf-8';
}

function encodeBase64(bytes: Uint8Array): string {
	let out = '';
	const len = bytes.length;
	for (let i = 0; i < len; i += 3) {
		const b0 = bytes[i];
		const b1 = i + 1 < len ? bytes[i + 1] : 0;
		const b2 = i + 2 < len ? bytes[i + 2] : 0;
		const triplet = (b0 << 16) | (b1 << 8) | b2;
		out += BASE64_ALPHABET[(triplet >> 18) & 0x3f];
		out += BASE64_ALPHABET[(triplet >> 12) & 0x3f];
		out += i + 1 < len ? BASE64_ALPHABET[(triplet >> 6) & 0x3f] : '=';
		out += i + 2 < len ? BASE64_ALPHABET[triplet & 0x3f] : '=';
	}
	return out;
}

async function currentClipboardHasPasswordManagerHint(): Promise<boolean> {
	if (!findProgramInPathSync('wl-paste')) return false;
	try {
		const res = await exec(['wl-paste', '--list-types']);
		if (!res.ok || !res.stdout) return false;
		for (const line of res.stdout.split('\n')) {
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

async function readFileBytesAsync(filePath: string): Promise<Uint8Array | null> {
	try {
		const bytes = await readBytes(filePath);
		return bytes.byteLength > 0 ? bytes : null;
	} catch {
		return null;
	}
}

function copyImageBytesViaDesktop(bytes: Uint8Array, mime: string): boolean {
	return Boolean(clipboard.writeBytes?.(mime || 'image/png', bytes));
}

async function copyImageFileToClipboard(filePath: string, mime: string): Promise<boolean> {
	const bytes = await readFileBytesAsync(filePath);
	if (!bytes || bytes.length === 0) return false;
	const targetMime = mime || 'image/png';
	if (copyImageBytesViaDesktop(bytes, targetMime)) return true;
	return false;
}

function copyTextViaDesktop(text: string): boolean {
	const ok = copyImageBytesViaDesktop(
		new TextEncoder().encode(text),
		'text/plain;charset=utf-8'
	);
	if (!ok) return false;
	clipboard.writeText(text);
	return true;
}

async function copyTextToClipboard(text: string): Promise<void> {
	if (copyTextViaDesktop(text)) return;
	clipboard.writeText(text);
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
	const ext = mime.includes('jpeg')
		? 'jpg'
		: mime.includes('webp')
			? 'webp'
			: mime.includes('gif')
				? 'gif'
				: 'png';
	const destPath = `${pinsDir}/${pinId}.${ext}`;
	try {
		const bytes = await readBytes(srcPath);
		await writeBytes(destPath, bytes, { mkdir: true, atomic: true, mode: 0o600 });
		return destPath;
	} catch {
		return srcPath;
	}
}

function cleanupPinnedImageIfOwned(imagePath?: string): void {
	if (!imagePath) return;
	const pinsDir = `${getPinnedImagesDir()}/`;
	if (!imagePath.startsWith(pinsDir)) return;
	void remove(imagePath).catch(() => {});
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
	#historyStore: JsonStore<ClipboardEntry[]> | null = null;
	#lockOverlayEngaged = false;
	#pendingListOnUnlock = false;
	#unsubLock: (() => void) | null = null;
	#unsubUnlock: (() => void) | null = null;
	#unsubClipboardWatch: (() => void) | null = null;

	// Live non-pinned history from `dist/native/clipboard` or `cliphist`
	#history: ClipboardEntry[] = [];
	#pins: PersistedPin[] = [];
	#liveHashes = new Map<string, string>();
	#pinLiveIds = new Map<string, string>();
	#pinningInFlight = new Set<string>();
	// Raw `cliphist list` lines indexed by entry ID for safe `execWithStdin(['cliphist', 'delete'], rawLine)`
	#cliphistRawLines = new Map<string, string>();
	#cliphistKnownIds = new Set<string>();
	#cliphistHydrated = false;
	#cliphistEpoch = 0;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	#isSessionLocked(): boolean {
		if (this.#lockOverlayEngaged) return true;
		const session = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(session?.locked);
	}

	async #activateCliphistFallback(): Promise<void> {
		if (!this.#started) return;
		this.#usingNativeDaemon = false;
		if (!this.#unsubClipboardWatch) {
			this.#unsubClipboardWatch = clipboard.watch(() => {
				if (!this.#usingNativeDaemon && this.#started) {
					void this.refresh();
				}
			});
		}
		await this.refresh();
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		this.#unsubLock = this.#ctx.on('session:locked', (payload) => {
			if (
				payload &&
				typeof payload === 'object' &&
				(payload as { locked?: unknown }).locked === false
			) {
				return;
			}
			this.#lockOverlayEngaged = true;
		});
		this.#unsubUnlock = this.#ctx.on('session:unlocked', () => {
			this.#lockOverlayEngaged = false;
			if (!this.#started || !this.#pendingListOnUnlock) return;
			this.#pendingListOnUnlock = false;
			if (this.#usingNativeDaemon && this.#daemon) {
				this.#daemon.sendLine('list');
			} else {
				void this.refresh();
			}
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
		const validPins = Array.isArray(saved)
			? saved.filter((p) => {
					if (!p || typeof p.id !== 'string' || typeof p.preview !== 'string') return false;
					if (p.kind === 'image' && p.imagePath && !fileExistsSync(p.imagePath)) return false;
					return true;
				})
			: [];
		if (validPins.length > MAX_PINS) {
			for (const evicted of validPins.slice(MAX_PINS)) {
				cleanupPinnedImageIfOwned(evicted.imagePath);
			}
		}
		this.#pins = validPins.slice(0, MAX_PINS);
		if (Array.isArray(saved) && this.#pins.length !== saved.length) {
			this.#persistPins();
		}

		// Persist recent unpinned clipboard history across restarts (text + existing image cache paths).
		const historyPath = `${getStateDir('shell')}/clipboard-history.json`;
		this.#historyStore = new JsonStore<ClipboardEntry[]>({
			path: historyPath,
			defaults: [],
			version: 1,
			debounceMs: 250
		});
		const savedHist = this.#historyStore.current;
		if (Array.isArray(savedHist) && savedHist.length > 0) {
			const restored: ClipboardEntry[] = [];
			const seenIds = new Set<string>();
			const seenContent = new Set<string>();
			let normalizedDirty = false;
			let seq = 1;
			for (const item of savedHist.slice(0, 40)) {
				if (!item || typeof item.id !== 'string' || typeof item.preview !== 'string') {
					normalizedDirty = true;
					continue;
				}
				if (item.kind === 'image' && (!item.imagePath || !fileExistsSync(item.imagePath))) {
					normalizedDirty = true;
					continue;
				}
				const contentKey = `${item.kind}\0${item.text ?? item.preview}\0${item.size}`;
				if (seenContent.has(contentKey)) {
					normalizedDirty = true;
					continue;
				}
				seenContent.add(contentKey);
				// Namespace restored IDs so they never collide with fresh daemon integer IDs or duplicates.
				let id = item.id.startsWith('hist-') ? item.id : `hist-${item.id}`;
				if (seenIds.has(id)) {
					normalizedDirty = true;
					while (seenIds.has(`hist-${seq}`)) seq += 1;
					id = `hist-${seq++}`;
				} else if (id !== item.id) {
					normalizedDirty = true;
				}
				seenIds.add(id);
				restored.push({ ...item, id, pinned: false });
			}
			if (savedHist.length > 40) normalizedDirty = true;
			this.#history = restored;
			if (normalizedDirty) {
				this.#persistHistory();
			}
		}
		this.#rebuildEntries();

		const nativeBin = findNativeBinary('clipboard');
		if (nativeBin) {
			this.#usingNativeDaemon = true;
			this.#daemon = spawnNdjsonDaemon({
				argv: [nativeBin],
				initialBackoffMs: 500,
				maxBackoffMs: 8000,
				onMessage: (msg) => {
					if (!this.#started || !msg || typeof msg !== 'object') return;
					this.#handleNativeEvent(msg as ShellClipboardEventMsg);
				},
				onExit: (info) => {
					// Exit code 2 means compositor does not expose wl_seat + ext_data_control_manager_v1:
					// stop respawning and degrade cleanly to cliphist fallback.
					if (!this.#started || info.intentional || info.status !== 2) return;
					const oldDaemon = this.#daemon;
					this.#daemon = null;
					oldDaemon?.stop();
					void this.#activateCliphistFallback();
				}
			});
		} else {
			await this.#activateCliphistFallback();
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#cliphistEpoch++;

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
		if (this.#unsubClipboardWatch) {
			try {
				this.#unsubClipboardWatch();
			} catch {
				// ignore
			}
			this.#unsubClipboardWatch = null;
		}
		this.#lockOverlayEngaged = false;
		this.#pendingListOnUnlock = false;
		this.#usingNativeDaemon = false;

		if (this.#daemon) {
			this.#daemon.stop();
			this.#daemon = null;
		}
		if (this.#pinStore) {
			this.#pinStore.destroy();
			this.#pinStore = null;
		}
		this.#history = [];
		this.#pins = [];
		this.entries = [];
		this.#liveHashes.clear();
		this.#pinLiveIds.clear();
		this.#pinningInFlight.clear();
		this.#cliphistRawLines.clear();
		this.#cliphistKnownIds.clear();
		this.#cliphistHydrated = false;
	}

	/* ---------- State Merging (Pinned First + Deduplicated Live History) ---------- */

	#matchesPin(entry: ClipboardEntry, pin: PersistedPin): boolean {
		if (entry.id === pin.id) return true;
		if (this.#pinLiveIds.get(pin.id) === entry.id) return true;
		const entryHash = this.#liveHashes.get(entry.id);
		if (entryHash && pin.hash && entry.kind === pin.kind && entryHash === pin.hash) {
			return true;
		}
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

	#persistHistory(): void {
		if (!this.#historyStore) return;
		const toSave = this.#history
			.slice(0, 40)
			.filter((it) => it.kind === 'text' || (it.kind === 'image' && Boolean(it.imagePath)));
		this.#historyStore.set(toSave);
	}

	/* ---------- `shell-clipboard` Daemon Event Handling ---------- */

	#handleNativeEvent(ev: ShellClipboardEventMsg): void {
		switch (ev.event) {
			case 'ready':
				this.#pinLiveIds.clear();
				this.#liveHashes.clear();
				this.#daemon?.sendLine('list');
				break;

			case 'list': {
				if (this.#isSessionLocked()) {
					this.#pendingListOnUnlock = true;
					break;
				}
				this.#pendingListOnUnlock = false;
				const rawList = Array.isArray(ev.items) ? ev.items : [];
				this.#liveHashes.clear();
				const mapped: ClipboardEntry[] = [];
				for (const raw of rawList.slice(0, MAX_HISTORY)) {
					const item = mapNativeItem(raw);
					if (typeof raw.hash === 'string' && raw.hash.length > 0) {
						this.#liveHashes.set(item.id, raw.hash);
					}
					mapped.push(item);
				}
				// Merge live daemon items ahead of restored history from previous sessions.
				const seenIds = new Set(mapped.map((it) => it.id));
				const seenKeys = new Set(
					mapped.map((it) => `${it.kind}\0${it.text ?? it.preview}\0${it.size}`)
				);
				const carried: ClipboardEntry[] = [];
				for (const it of this.#history) {
					if (!it.id.startsWith('hist-') || seenIds.has(it.id)) continue;
					const ck = `${it.kind}\0${it.text ?? it.preview}\0${it.size}`;
					if (seenKeys.has(ck)) continue;
					seenIds.add(it.id);
					seenKeys.add(ck);
					carried.push(it);
				}
				this.#history = [...mapped, ...carried].slice(0, MAX_HISTORY);
				this.#persistHistory();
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
				const rawItem = ev as ShellClipboardItemMsg;
				const item = mapNativeItem(rawItem);
				if (typeof rawItem.hash === 'string' && rawItem.hash.length > 0) {
					this.#liveHashes.set(item.id, rawItem.hash);
				}
				const contentKey = `${item.kind}\0${item.text ?? item.preview}\0${item.size}`;
				const next = [
					item,
					...this.#history.filter(
						(h) =>
							h.id !== item.id &&
							!(h.id.startsWith('hist-') && `${h.kind}\0${h.text ?? h.preview}\0${h.size}` === contentKey)
					)
				];
				if (next.length > MAX_HISTORY) {
					for (const dropped of next.slice(MAX_HISTORY)) {
						this.#liveHashes.delete(dropped.id);
					}
				}
				this.#history = next.slice(0, MAX_HISTORY);
				this.#persistHistory();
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
				this.#liveHashes.delete(did);
				for (const [pinId, liveId] of this.#pinLiveIds) {
					if (liveId === did) this.#pinLiveIds.delete(pinId);
				}
				this.#history = this.#history.filter((h) => h.id !== did);
				this.#persistHistory();
				this.#rebuildEntries();
				break;
			}

			case 'wiped': {
				this.#liveHashes.clear();
				this.#pinLiveIds.clear();
				this.#history = [];
				this.#persistHistory();
				this.#rebuildEntries();
				break;
			}
		}
	}

	/* ---------- Contract Methods ---------- */

	#putViaNativeDaemon(mime: string, bytes: Uint8Array): boolean {
		if (!this.#usingNativeDaemon || !this.#daemon || !this.#daemon.running) return false;
		if (bytes.byteLength === 0 || !isNativePutMimeAllowed(mime)) return false;
		// Match shell_clipboard.c MAX_STDIN_LINE_BYTES (32 MiB) / MAX_IMAGE_BYTES / MAX_TEXT_BYTES before encoding base64
		const maxBytes = NATIVE_PUT_IMAGE_MIMES.has(mime) ? NATIVE_MAX_IMAGE_BYTES : NATIVE_MAX_TEXT_BYTES;
		if (bytes.byteLength > maxBytes) return false;
		const estimatedB64Len = Math.ceil(bytes.byteLength / 3) * 4;
		const headerLen = 4 + mime.length + 1;
		if (headerLen + estimatedB64Len >= NATIVE_MAX_STDIN_LINE_BYTES) return false;
		// Match shell_clipboard.c text check: strnlen((const char *)decoded, decoded_len) > 0
		if (!NATIVE_PUT_IMAGE_MIMES.has(mime) && bytes[0] === 0) return false;
		const line = `put ${mime} ${encodeBase64(bytes)}`;
		if (line.length >= NATIVE_MAX_STDIN_LINE_BYTES) return false;
		this.#daemon.sendLine(line);
		return true;
	}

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
			// Restored pinned snippet or image not yet in current daemon session:
			// push directly via native `put <mime> <b64>` when supported & within stdin line bounds,
			// falling back to Gdk.Clipboard otherwise.
			if (entry.kind === 'text' && typeof entry.text === 'string') {
				const mime = entry.mime || 'text/plain;charset=utf-8';
				const bytes = new TextEncoder().encode(entry.text);
				if (this.#putViaNativeDaemon(mime, bytes)) return;
				await copyTextToClipboard(entry.text);
			} else if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
				const mime = entry.mime || 'image/png';
				const bytes = await readFileBytesAsync(entry.imagePath);
				if (!bytes || bytes.byteLength === 0) return;
				if (this.#putViaNativeDaemon(mime, bytes)) return;
				copyImageBytesViaDesktop(bytes, mime);
			}
			return;
		}

		// Fallback: `cliphist` (zero shell!)
		if (entry.kind === 'text' && typeof entry.text === 'string') {
			await copyTextToClipboard(entry.text);
			return;
		}

		if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
			const ok = await copyImageFileToClipboard(entry.imagePath, entry.mime || 'image/png');
			if (ok) return;
		}

		if (findProgramInPathSync('cliphist') && /^\d+$/.test(id)) {
			const decoded = await execBinaryWithStdin(['cliphist', 'decode', id], null, 5000);
			if (decoded.ok && decoded.stdout.byteLength > 0) {
				if (entry.kind === 'image') {
					const targetMime = entry.mime || 'image/png';
					copyImageBytesViaDesktop(decoded.stdout, targetMime);
				} else {
					await copyTextToClipboard(new TextDecoder('utf-8').decode(decoded.stdout));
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
				for (const rp of removedPins) {
					this.#pinLiveIds.delete(rp.id);
					cleanupPinnedImageIfOwned(rp.imagePath);
				}
				this.#persistPins();
			}
		}

		const rawLine = this.#cliphistRawLines.get(id);
		this.#cliphistRawLines.delete(id);
		this.#cliphistKnownIds.delete(id);
		this.#liveHashes.delete(id);
		for (const [pinId, liveId] of this.#pinLiveIds) {
			if (liveId === id) this.#pinLiveIds.delete(pinId);
		}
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
		if (!this.#started || this.#pinningInFlight.has(id)) return;
		const entry = this.entries.find((e) => e.id === id);
		if (!entry) return;

		const existingIdx = this.#pins.findIndex((p) => this.#matchesPin(entry, p) || p.id === id);
		if (existingIdx >= 0) {
			const removed = this.#pins[existingIdx];
			this.#pins = this.#pins.filter((_, i) => i !== existingIdx);
			if (removed) this.#pinLiveIds.delete(removed.id);
			cleanupPinnedImageIfOwned(removed?.imagePath);
			this.#persistPins();
			this.#rebuildEntries();
			return;
		}

		this.#pinningInFlight.add(id);
		let persistedImagePath = entry.imagePath;
		try {
			// Ensure full text is resolved before pinning in cliphist fallback mode
			let fullText = entry.text;
			if (entry.kind === 'text' && fullText === undefined && !this.#usingNativeDaemon) {
				if (findProgramInPathSync('cliphist') && /^\d+$/.test(id)) {
					const decoded = await execWithStdin(['cliphist', 'decode', id], '', { timeoutMs: 4000 });
					if (!this.#started) return;
					if (decoded.ok && decoded.stdout) {
						fullText = decoded.stdout;
					}
				}
				if (fullText === undefined) {
					fullText = entry.preview;
				}
			}

			const pinId = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			if (entry.kind === 'image' && entry.imagePath && fileExistsSync(entry.imagePath)) {
				persistedImagePath = await persistPinnedImageAsync(entry.imagePath, pinId, entry.mime);
			}

			if (!this.#started) {
				if (persistedImagePath !== entry.imagePath) {
					cleanupPinnedImageIfOwned(persistedImagePath);
				}
				return;
			}

			if (this.#pins.some((p) => this.#matchesPin(entry, p) || p.id === id)) {
				if (persistedImagePath !== entry.imagePath) {
					cleanupPinnedImageIfOwned(persistedImagePath);
				}
				return;
			}

			const entryHash = this.#liveHashes.get(id);
			const pin: PersistedPin = {
				id: pinId,
				kind: entry.kind,
				mime: entry.mime,
				preview: entry.preview,
				text: fullText,
				imagePath: persistedImagePath,
				...(entryHash ? { hash: entryHash } : {}),
				size: entry.size,
				timestamp: entry.timestamp
			};

			if (this.#history.some((h) => h.id === id)) {
				this.#pinLiveIds.set(pinId, id);
			}

			const nextPins = [pin, ...this.#pins];
			if (nextPins.length > MAX_PINS) {
				for (const evicted of nextPins.slice(MAX_PINS)) {
					this.#pinLiveIds.delete(evicted.id);
					cleanupPinnedImageIfOwned(evicted.imagePath);
				}
			}
			this.#pins = nextPins.slice(0, MAX_PINS);
			this.#persistPins();
			this.#rebuildEntries();
		} finally {
			this.#pinningInFlight.delete(id);
		}
	}

	async wipe(): Promise<void> {
		if (!this.#started) return;
		this.#cliphistEpoch++;
		this.#history = [];
		this.#liveHashes.clear();
		this.#pinLiveIds.clear();
		this.#cliphistRawLines.clear();
		this.#cliphistKnownIds.clear();
		this.#rebuildEntries();

		if (this.#usingNativeDaemon && this.#daemon) {
			this.#daemon.sendLine('wipe');
			return;
		}

		if (findProgramInPathSync('cliphist')) {
			await exec(['cliphist', 'wipe']).catch(() => {});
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

		const epoch = ++this.#cliphistEpoch;
		try {
			const [isSecretOffer, listRes] = await Promise.all([
				currentClipboardHasPasswordManagerHint(),
				exec(['cliphist', 'list'])
			]);
			if (!this.#started || epoch !== this.#cliphistEpoch || this.#isSessionLocked() || !listRes.ok) {
				return;
			}
			const out = listRes.stdout;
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
		return findNativeBinary('clipboard') !== null || findProgramInPathSync('cliphist') !== null;
	},

	check(): DoctorCheck[] {
		const nativeBin = findNativeBinary('clipboard');
		const cliphistBin = findProgramInPathSync('cliphist');

		if (nativeBin) {
			return [
				{
					id: 'module.clipboard-daemon.backend',
					category: 'modules',
					name: 'Clipboard Backend',
					status: 'ok',
					message: `Native Wayland ext-data-control helper ready (${nativeBin})`
				}
			];
		}

		if (cliphistBin) {
			return [
				{
					id: 'module.clipboard-daemon.backend',
					category: 'modules',
					name: 'Clipboard Backend',
					status: 'info',
					message: `Using cliphist fallback (${cliphistBin})`,
					hint: 'Build dist/native/clipboard for native ext-data-control-v1 privacy filtering'
				}
			];
		}

		return [
			{
				id: 'module.clipboard-daemon.backend',
				category: 'modules',
				name: 'Clipboard Backend',
				status: 'warn',
				message: 'Neither dist/native/clipboard nor cliphist was found',
				hint: 'Build the native clipboard helper or install cliphist'
			}
		];
	},

	async start(ctx: ModuleContext) {
		const instance = new NativeClipboardProvider(ctx);
		await instance.start();
		ctx.provide<ClipboardContract>('clipboard', instance);
		return () => instance.stop();
	}
};

export default clipboardDaemonModule;
