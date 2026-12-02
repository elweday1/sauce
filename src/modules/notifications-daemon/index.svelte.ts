/**
 * Standalone Native `org.freedesktop.Notifications` Daemon Provider (`shell.notifications` -> `daemon`).
 *
 * - 100% Standalone-Capable: claims `org.freedesktop.Notifications` on session D-Bus ONLY
 *   inside `start()`, and cleanly unexports / releases the bus name and all timers in `stop()`.
 * - Fixes all audit defects:
 *   - `CloseNotification(id)` matches strictly by `numericId`.
 *   - `unreadCount` uses an explicit unseen ID set (never corrupted by dismissals).
 *   - Honors client `expire_timeout` (`> 0` ms, `0` persistent, `-1` server default).
 *   - Parses `value` (0–100), `transient`, `resident`, `urgency`, `suppress-sound`,
 *     `x-canonical-private-synchronous`, `inline-reply`, `image-path`, and `image-data`
 *     (downscaled & persisted as bounded PNG thumbnails; zero retained `GdkPixbuf`s in RAM).
 *   - ZERO 62.5 Hz polling: schedules a SINGLE `GLib.timeout_add` to the exact next popup
 *     expiry deadline (0 Hz between popups).
 *   - Focus Modes (`none | dnd | work | gaming | presentation | sleep`) + optional
 *     auto-Presentation detection via `'compositor'` / `'audio'` providers.
 *   - Snooze (`snooze(id, durationMs)`), 8-second undoable `clearAll()` / `undoClearAll()`,
 *     500 ms debounced async disk persistence, and strictly bounded caches (100 items).
 */

import {
	execAsync,
	exportDbusService,
	getCacheDir,
	getGI,
	getStateDir,
	unpackVariant,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from '#gtk';
import type { AudioContract } from '#modules/pipewire/types';
import type { CompositorContract } from '#modules/niri/types';
import type { SessionContract } from '#modules/logind-idle/types';
import type {
	FocusModeId,
	NotificationAction,
	NotificationAppRule,
	NotificationEntry,
	NotificationUrgency,
	NotificationsContract
} from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

const NOTIF_BUS_NAME = 'org.freedesktop.Notifications';
const NOTIF_OBJ_PATH = '/org/freedesktop/Notifications';

const MAX_HISTORY_ITEMS = 100;
const MAX_ACTIVE_POPUPS = 16;
const MAX_THUMB_FILES = 64;
const MAX_THUMB_DIM = 192;
const PERSIST_DEBOUNCE_MS = 500;
const UNDO_WINDOW_MS = 8000;
const DEFAULT_EXPIRE_MS = 5000;

const NOTIF_IFACE_SPEC: DbusInterfaceSpec = {
	name: NOTIF_BUS_NAME,
	methods: [
		{
			name: 'GetCapabilities',
			args: [{ name: 'capabilities', type: 'as', direction: 'out' }]
		},
		{
			name: 'Notify',
			args: [
				{ name: 'app_name', type: 's', direction: 'in' },
				{ name: 'replaces_id', type: 'u', direction: 'in' },
				{ name: 'app_icon', type: 's', direction: 'in' },
				{ name: 'summary', type: 's', direction: 'in' },
				{ name: 'body', type: 's', direction: 'in' },
				{ name: 'actions', type: 'as', direction: 'in' },
				{ name: 'hints', type: 'a{sv}', direction: 'in' },
				{ name: 'expire_timeout', type: 'i', direction: 'in' },
				{ name: 'id', type: 'u', direction: 'out' }
			]
		},
		{
			name: 'CloseNotification',
			args: [{ name: 'id', type: 'u', direction: 'in' }]
		},
		{
			name: 'GetServerInformation',
			args: [
				{ name: 'name', type: 's', direction: 'out' },
				{ name: 'vendor', type: 's', direction: 'out' },
				{ name: 'version', type: 's', direction: 'out' },
				{ name: 'spec_version', type: 's', direction: 'out' }
			]
		}
	],
	signals: [
		{ name: 'NotificationClosed', args: [{ name: 'id', type: 'u' }, { name: 'reason', type: 'u' }] },
		{ name: 'ActionInvoked', args: [{ name: 'id', type: 'u' }, { name: 'action_key', type: 's' }] },
		{ name: 'NotificationReplied', args: [{ name: 'id', type: 'u' }, { name: 'text', type: 's' }] }
	]
};

interface InternalNotification extends NotificationEntry {
	numericId: number | null;
	bodyMarkup?: string | null;
	transient: boolean;
	resident: boolean;
	suppressSound: boolean;
	syncKey: string | null;
	progressValue: number | null;
}

interface PopupDeadline {
	expiresAtMs: number | null; // null = persistent
	durationMs: number;
	pausedRemainingMs: number | null;
}

interface PersistedRules {
	mutedApps: Record<string, number>; // 0 = forever, >0 = epoch ms expiry
	bypassApps: string[];
	privacyMask: boolean;
	focusMode: FocusModeId;
}

interface PersistedPayload {
	version: number;
	items: InternalNotification[];
	unseenIds: string[];
	rules: PersistedRules;
}

interface ClearAllUndoSnapshot {
	items: InternalNotification[];
	unseenIds: Set<string>;
	timer: ReturnType<typeof setTimeout>;
}

interface FocusModeRuleDef {
	suppressPopups: boolean;
	privacyMask?: boolean;
	allowApps: string[];
}

const DEFAULT_FOCUS_MODES: Record<string, FocusModeRuleDef> = {
	none: { suppressPopups: false, allowApps: [] },
	dnd: { suppressPopups: true, allowApps: [] },
	work: {
		suppressPopups: true,
		allowApps: ['calendar', 'slack', 'teams', 'zoom', 'thunderbird', 'geary', 'mail', 'element']
	},
	gaming: { suppressPopups: true, allowApps: [] },
	presentation: { suppressPopups: true, privacyMask: true, allowApps: [] },
	sleep: { suppressPopups: true, allowApps: ['clock', 'alarm', 'clocks'] }
};

function normAppKey(appName: string): string {
	return appName.trim().toLowerCase();
}

function clampUrgency(raw: unknown): NotificationUrgency {
	const n = Number(raw);
	if (n <= 0) return 0;
	if (n >= 2) return 2;
	return 1;
}

function decodeBasicEntities(text: string): string {
	return text
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;|&#39;/g, "'")
		.replace(/&amp;/g, '&');
}

function escapePangoText(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

function stripMarkup(text: string): string {
	return decodeBasicEntities(text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')).trim();
}

function hasControlChar(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function validateSafeHref(rawHref: string): string | null {
	const href = decodeBasicEntities(rawHref).trim();
	if (!href || hasControlChar(href) || /[\s<>"]/.test(href)) return null;
	if (/^https?:\/\/[^\s<>"]+$/i.test(href)) return href;
	if (/^mailto:[^\s<>"]+$/i.test(href)) return href;
	return null;
}

/**
 * Sanitizes incoming Freedesktop `body-markup` text to the safe Pango markup subset
 * (`<b>`, `<i>`, `<u>`, `<a href="...">` with strict `http://`/`https://`/`mailto:` scheme
 * validation) while escaping all text outside allowed tags and guaranteeing well-formed XML
 * nesting. Also returns plain text for non-markup consumers (search, copy, AT-SPI2).
 */
function sanitizeNotificationMarkup(raw: string): { text: string; markup: string | null } {
	if (!raw) return { text: '', markup: null };

	const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^<>]*)?(\/?)>/g;
	const openStack: Array<'b' | 'i' | 'u' | 'a'> = [];
	const plainParts: string[] = [];
	const markupParts: string[] = [];
	let hasAllowedTag = false;
	let lastIdx = 0;

	const pushLiteral = (chunk: string) => {
		if (!chunk) return;
		const decoded = decodeBasicEntities(chunk);
		plainParts.push(decoded);
		markupParts.push(escapePangoText(decoded));
	};

	let match: RegExpExecArray | null;
	while ((match = tagRe.exec(raw)) !== null) {
		if (match.index > lastIdx) {
			pushLiteral(raw.slice(lastIdx, match.index));
		}
		lastIdx = tagRe.lastIndex;

		const isClosing = match[1] === '/';
		const tagName = match[2].toLowerCase();
		const rawAttrs = match[3] ?? '';
		const isSelfClosing = match[4] === '/';

		if (tagName === 'br') {
			plainParts.push('\n');
			markupParts.push('\n');
			continue;
		}

		if (tagName === 'b' || tagName === 'i' || tagName === 'u') {
			if (isSelfClosing) continue;
			if (!isClosing) {
				openStack.push(tagName);
				markupParts.push(`<${tagName}>`);
				hasAllowedTag = true;
			} else {
				const idx = openStack.lastIndexOf(tagName);
				if (idx >= 0) {
					for (let j = openStack.length - 1; j >= idx; j--) {
						markupParts.push(`</${openStack[j]}>`);
					}
					openStack.length = idx;
				}
			}
			continue;
		}

		if (tagName === 'a') {
			if (isSelfClosing) continue;
			if (!isClosing) {
				if (openStack.includes('a')) continue;
				const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rawAttrs);
				const safeHref = hrefMatch ? validateSafeHref(hrefMatch[1] ?? hrefMatch[2] ?? '') : null;
				if (safeHref) {
					openStack.push('a');
					markupParts.push(`<a href="${escapePangoText(safeHref)}">`);
					hasAllowedTag = true;
				}
			} else {
				const idx = openStack.lastIndexOf('a');
				if (idx >= 0) {
					for (let j = openStack.length - 1; j >= idx; j--) {
						markupParts.push(`</${openStack[j]}>`);
					}
					openStack.length = idx;
				}
			}
			continue;
		}

		// Disallowed tags (e.g. <script>, <span>, <img>, <font>) are stripped; inner text remains.
	}

	if (lastIdx < raw.length) {
		pushLiteral(raw.slice(lastIdx));
	}

	while (openStack.length > 0) {
		markupParts.push(`</${openStack.pop()}>`);
	}

	const text = plainParts.join('').trim();
	if (!text) return { text: '', markup: null };
	const markup = hasAllowedTag ? markupParts.join('').trim() : null;
	return { text, markup };
}

function fnv1aHex(input: string): string {
	let h = 2166136261;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}

function parseActions(
	rawActions: unknown,
	useActionIcons: boolean
): { actions: NotificationAction[]; supportsReply: boolean; replyLabel: string } {
	const actions: NotificationAction[] = [];
	let supportsReply = false;
	let replyLabel = '';

	if (!Array.isArray(rawActions)) return { actions, supportsReply, replyLabel };

	for (let i = 0; i + 1 < rawActions.length; i += 2) {
		const key = String(rawActions[i] ?? '').trim();
		const label = String(rawActions[i + 1] ?? '').trim();
		if (!key) continue;
		if (key === 'inline-reply') {
			supportsReply = true;
			if (label) replyLabel = label;
			continue;
		}
		if (key === 'default' && !label) continue;
		actions.push({
			key,
			label: label || 'Open',
			...(useActionIcons ? { iconName: key } : {})
		});
	}

	return { actions, supportsReply, replyLabel };
}

const MAX_IMAGE_DATA_DIM = 4096;
const MAX_IMAGE_DATA_BYTES = 64 * 1024 * 1024; // 64 MiB ceiling for raw D-Bus image-data payloads

function ensurePrivateDir(dirPath: string): void {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	try {
		GLib?.mkdir_with_parents?.(dirPath, 0o700);
		if (Gio?.File) {
			Gio.File.new_for_path(dirPath).set_attribute_uint32?.(
				'unix::mode',
				0o700,
				Gio.FileQueryInfoFlags?.NONE ?? 0,
				null
			);
		}
	} catch {
		// ignore in headless/read-only environments
	}
}

function enforcePrivateFileMode(file: any): void {
	const Gio = getGI('Gio', '2.0');
	try {
		file?.set_attribute_uint32?.(
			'unix::mode',
			0o600,
			Gio?.FileQueryInfoFlags?.NONE ?? 0,
			null
		);
	} catch {
		// ignore if filesystem does not support unix::mode
	}
}

function toUint8Array(raw: unknown): Uint8Array | null {
	if (!raw) return null;
	if (raw instanceof Uint8Array) return raw;
	if (ArrayBuffer.isView(raw)) {
		return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	}
	if (Array.isArray(raw)) {
		return Uint8Array.from(raw as number[]);
	}
	const anyRaw = raw as any;
	if (typeof anyRaw.get_data === 'function') {
		const d = anyRaw.get_data();
		if (d instanceof Uint8Array) return d;
		if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
	}
	if (typeof anyRaw.toArray === 'function') {
		const a = anyRaw.toArray();
		if (a instanceof Uint8Array) return a;
		if (Array.isArray(a)) return Uint8Array.from(a);
	}
	return null;
}

let thumbEvictInFlight = false;

function evictOldestFilesAsync(dirPath: string, maxFiles: number): void {
	if (thumbEvictInFlight) return;
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File) return;

	const dir = Gio.File.new_for_path(dirPath);
	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
	if (typeof dir.enumerate_children_async !== 'function') return;

	thumbEvictInFlight = true;
	const done = () => {
		thumbEvictInFlight = false;
	};

	try {
		dir.enumerate_children_async(
			'standard::name,standard::type,time::modified',
			Gio.FileQueryInfoFlags?.NONE ?? 0,
			priority,
			null,
			(src: any, res: any) => {
				let enumerator: any = null;
				try {
					enumerator = src.enumerate_children_finish(res);
				} catch {
					done();
					return;
				}
				if (!enumerator) {
					done();
					return;
				}

				const files: Array<{ name: string; mtime: number }> = [];

				const closeEnumerator = () => {
					try {
						if (typeof enumerator.close_async === 'function') {
							enumerator.close_async(priority, null, (e: any, r: any) => {
								try {
									e.close_finish?.(r);
								} catch {
									// ignore
								}
							});
						} else {
							enumerator.close?.(null);
						}
					} catch {
						// ignore
					}
				};

				const pumpBatch = () => {
					try {
						enumerator.next_files_async(64, priority, null, (e: any, batchRes: any) => {
							try {
								const list = e.next_files_finish(batchRes);
								if (!Array.isArray(list) || list.length === 0) {
									closeEnumerator();
									if (files.length > maxFiles) {
										files.sort((a, b) => a.mtime - b.mtime);
										const toDelete = files.slice(0, files.length - maxFiles);
										let pending = toDelete.length;
										for (const item of toDelete) {
											try {
												const target = Gio.File.new_for_path(`${dirPath}/${item.name}`);
												if (typeof target.delete_async === 'function') {
													target.delete_async(priority, null, (f: any, delRes: any) => {
														try {
															f.delete_finish?.(delRes);
														} catch {
															// ignore
														}
														if (--pending <= 0) done();
													});
												} else {
													target.delete?.(null);
													if (--pending <= 0) done();
												}
											} catch {
												if (--pending <= 0) done();
											}
										}
									} else {
										done();
									}
									return;
								}

								for (const info of list) {
									if (info?.get_file_type?.() !== Gio.FileType.REGULAR) continue;
									const name = String(info.get_name?.() ?? '');
									if (!name) continue;
									files.push({
										name,
										mtime: Number(info.get_attribute_uint64?.('time::modified') ?? 0)
									});
								}
								pumpBatch();
							} catch {
								closeEnumerator();
								done();
							}
						});
					} catch {
						closeEnumerator();
						done();
					}
				};

				pumpBatch();
			}
		);
	} catch {
		done();
	}
}

/**
 * Strictly validates Freedesktop D-Bus `image-data` `(iiibiiay)` BEFORE touching GdkPixbuf,
 * downscales to <=192px, and writes a private `0600` PNG thumbnail asynchronously into `0700`
 * `notif-thumbs/` so we NEVER segfault on malformed D-Bus payloads, leak thumbnails, or stall
 * the GTK main loop.
 */
function prepareHintImageDataPng(imgData: unknown): Uint8Array | null {
	if (!Array.isArray(imgData) || imgData.length < 7) return null;
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!GdkPixbuf?.Pixbuf?.new_from_bytes || !GLib?.Bytes) return null;

	try {
		const w = Number(imgData[0]);
		const h = Number(imgData[1]);
		const rowstride = Number(imgData[2]);
		const hasAlpha = Boolean(imgData[3]);
		const bitsPerSample = Number(imgData[4]);
		const channels = Number(imgData[5]);
		const pixelBytes = toUint8Array(imgData[6]);

		// Strict bounds & invariant validation BEFORE calling C GdkPixbuf.Pixbuf.new_from_bytes()
		if (
			!Number.isInteger(w) ||
			!Number.isInteger(h) ||
			w <= 0 ||
			w > MAX_IMAGE_DATA_DIM ||
			h <= 0 ||
			h > MAX_IMAGE_DATA_DIM
		) {
			return null;
		}
		if (bitsPerSample !== 8) return null;
		if (channels !== 3 && channels !== 4) return null;
		if (hasAlpha !== (channels === 4)) return null;
		if (!Number.isInteger(rowstride) || rowstride < w * channels) return null;

		const requiredBytes = (h - 1) * rowstride + w * channels;
		if (
			!Number.isSafeInteger(requiredBytes) ||
			requiredBytes <= 0 ||
			requiredBytes > MAX_IMAGE_DATA_BYTES
		) {
			return null;
		}
		if (!pixelBytes || pixelBytes.byteLength < requiredBytes) return null;

		const bytes = new GLib.Bytes(pixelBytes);
		let pb = GdkPixbuf.Pixbuf.new_from_bytes(
			bytes,
			GdkPixbuf.Colorspace?.RGB ?? 0,
			hasAlpha,
			bitsPerSample,
			w,
			h,
			rowstride
		);
		if (!pb) return null;

		if (w > MAX_THUMB_DIM || h > MAX_THUMB_DIM) {
			const scale = MAX_THUMB_DIM / Math.max(w, h);
			const tw = Math.max(1, Math.round(w * scale));
			const th = Math.max(1, Math.round(h * scale));
			pb = pb.scale_simple(tw, th, GdkPixbuf.InterpType?.BILINEAR ?? 2) ?? pb;
		}

		if (typeof pb.save_to_bufferv === 'function') {
			const saved = pb.save_to_bufferv('png', [], []);
			const ok = Array.isArray(saved) ? Boolean(saved[0]) : false;
			const pngBuf = Array.isArray(saved) ? toUint8Array(saved[1]) : null;
			if (ok && pngBuf && pngBuf.byteLength > 0) {
				return pngBuf;
			}
		}
		return null;
	} catch {
		return null;
	}
}

function saveHintImageDataThumbnailAsync(
	imgData: unknown,
	thumbDir: string,
	uniqueTag: string
): Promise<string | null> {
	const pngBytes = prepareHintImageDataPng(imgData);
	if (!pngBytes) return Promise.resolve(null);

	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File || !GLib) return Promise.resolve(null);

	ensurePrivateDir(thumbDir);
	const destPath = `${thumbDir}/n_${fnv1aHex(uniqueTag)}.png`;
	const file = Gio.File.new_for_path(destPath);
	const flags = (Gio.FileCreateFlags?.PRIVATE ?? 1) | (Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);

	return new Promise<string | null>((resolve) => {
		const onDone = (f: any, res: any) => {
			try {
				f.replace_contents_finish(res);
				enforcePrivateFileMode(f);
				evictOldestFilesAsync(thumbDir, MAX_THUMB_FILES);
				resolve(destPath);
			} catch {
				resolve(null);
			}
		};

		try {
			if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
				file.replace_contents_bytes_async(
					new GLib.Bytes(pngBytes),
					null,
					false,
					flags,
					null,
					onDone
				);
			} else if (typeof file.replace_contents_async === 'function') {
				file.replace_contents_async(pngBytes, null, false, flags, null, onDone);
			} else {
				resolve(null);
			}
		} catch {
			resolve(null);
		}
	});
}

function readFileTextAsync(filePath: string): Promise<string | null> {
	const Gio = getGI('Gio', '2.0');
	if (Gio?.File) {
		return new Promise((resolve) => {
			try {
				const file = Gio.File.new_for_path(filePath);
				file.load_contents_async(null, (_f: any, res: any) => {
					try {
						const [ok, bytes] = file.load_contents_finish(res);
						if (!ok || !bytes) {
							resolve(null);
							return;
						}
						resolve(new TextDecoder('utf-8').decode(bytes));
					} catch {
						resolve(null);
					}
				});
			} catch {
				resolve(null);
			}
		});
	}
	return Promise.resolve(null);
}

function writeFileTextAsync(filePath: string, content: string): Promise<boolean> {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File || !GLib) return Promise.resolve(false);

	return new Promise((resolve) => {
		try {
			const slash = filePath.lastIndexOf('/');
			if (slash > 0) ensurePrivateDir(filePath.slice(0, slash));
			const file = Gio.File.new_for_path(filePath);
			const encoded = new TextEncoder().encode(content);
			const flags =
				(Gio.FileCreateFlags?.PRIVATE ?? 1) | (Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
			const onDone = (f: any, res: any) => {
				try {
					f.replace_contents_finish(res);
					enforcePrivateFileMode(f);
					resolve(true);
				} catch {
					resolve(false);
				}
			};
			if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
				file.replace_contents_bytes_async(
					new GLib.Bytes(encoded),
					null,
					false,
					flags,
					null,
					onDone
				);
			} else {
				file.replace_contents_async(encoded, null, false, flags, null, onDone);
			}
		} catch {
			resolve(false);
		}
	});
}

class NotificationsDaemonProvider implements NotificationsContract {
	readonly id = 'notifications-daemon';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#started = false;
	#exported: ExportedDbusService | null = null;
	#bootNonce = Date.now().toString(36);
	#nextNumericId = 1;

	#defaultTimeoutMs: number;
	#autoPresentation: boolean;
	#visualFlash: boolean;
	#customFocusModes: Record<string, FocusModeRuleDef> = {};
	#soundBinsResolved = false;
	#canberraBin: string | null = null;
	#pwPlayBin: string | null = null;

	// Reactive state
	#items = $state.raw<InternalNotification[]>([]);
	#popups = $state.raw<InternalNotification[]>([]);
	#unseenIds = $state.raw<Set<string>>(new Set());
	#dnd = $state(false);
	#dndUntilMs = $state<number | null>(null);
	#quietMode = $state(false);
	#focusMode = $state<FocusModeId>('none');
	#privacyMask = $state(false);
	#mutedAppsMap = $state.raw<Record<string, number>>({});
	#bypassApps = $state.raw<string[]>([]);

	// Event bus subscriptions (cleared in stop())
	#unsubQuiet: (() => void) | null = null;
	#unsubLock: (() => void) | null = null;
	#unsubUnlock: (() => void) | null = null;
	#lockOverlayEngaged = false;

	// 0 Hz single-deadline popup scheduler
	#popupDeadlines = new Map<string, PopupDeadline>();
	#deadlineSourceId: number | null = null;
	#deadlineFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	// Timers (all tracked & cleared in stop())
	#dndTimer: ReturnType<typeof setTimeout> | null = null;
	#persistTimer: ReturnType<typeof setTimeout> | null = null;
	#snoozeTimers = new Map<string, ReturnType<typeof setTimeout>>();
	#undoSnapshot: ClearAllUndoSnapshot | null = null;
	#dirty = false;

	// Bounded LRU icon-path resolution cache (max 256)
	#iconLru = new Map<string, string | null>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		const cfgTimeout = Number(ctx.config.timeoutMs ?? ctx.config['timeout-ms'] ?? DEFAULT_EXPIRE_MS);
		this.#defaultTimeoutMs = Number.isFinite(cfgTimeout) && cfgTimeout >= 500 ? cfgTimeout : DEFAULT_EXPIRE_MS;
		this.#autoPresentation = ctx.config.autoPresentation !== false && ctx.config['auto-presentation'] !== false;
		const vfRaw = ctx.config.visualFlash ?? ctx.config['visual-flash'];
		this.#visualFlash = vfRaw === true || vfRaw === 'true' || vfRaw === 'on';
		if (ctx.config.privacyMode === true || ctx.config['privacy-mode'] === true) {
			this.#privacyMask = true;
		}
		this.#loadCustomFocusModes(ctx.config.focusModes ?? ctx.config['focus-modes']);
		ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId !== 'notifications' && ev.moduleId !== 'notifications-daemon') return;
			if (ev.key === 'timeoutMs' && typeof ev.value === 'number' && Number.isFinite(ev.value) && ev.value >= 500) {
				this.#defaultTimeoutMs = ev.value;
			} else if (ev.key === 'privacyMode') {
				this.#privacyMask = Boolean(ev.value);
			} else if (ev.key === 'visualFlash') {
				this.#visualFlash = Boolean(ev.value);
			}
		});
	}

	#loadCustomFocusModes(raw: unknown): void {
		if (!raw || typeof raw !== 'object') return;
		for (const [name, entry] of Object.entries(raw as Record<string, any>)) {
			if (!entry || typeof entry !== 'object') continue;
			const allowApps = Array.isArray(entry.allowApps ?? entry['allow-apps'])
				? (entry.allowApps ?? entry['allow-apps']).map((a: unknown) => normAppKey(String(a))).filter(Boolean)
				: [];
			this.#customFocusModes[name] = {
				suppressPopups: entry.dnd !== false,
				privacyMask: Boolean(entry.privacyMask ?? entry['privacy-mask']),
				allowApps
			};
		}
	}

	#getStateFilePath(): string {
		return `${getStateDir('shell')}/notifications_daemon.json`;
	}

	#getThumbCacheDir(): string {
		return `${getCacheDir('shell')}/notif-thumbs`;
	}

	#isAutoPresentationActive(): boolean {
		if (!this.#autoPresentation) return false;
		const comp = this.#ctx.useOptional<CompositorContract>('compositor');
		if (comp?.isFullscreen) return true;
		if (comp?.screencast?.casts?.some((c) => c.isActive)) return true;
		const audio = this.#ctx.useOptional<AudioContract>('audio');
		if (audio?.privacy?.screenShareActive) return true;
		return false;
	}

	#effectiveFocusMode(): FocusModeId {
		if (this.#focusMode !== 'none') return this.#focusMode;
		if (this.#isAutoPresentationActive()) return 'presentation';
		return 'none';
	}

	#getFocusRule(mode: FocusModeId): FocusModeRuleDef {
		return this.#customFocusModes[mode] ?? DEFAULT_FOCUS_MODES[mode] ?? { suppressPopups: true, allowApps: [] };
	}

	#toPublicEntry(item: InternalNotification): NotificationEntry {
		const entry: NotificationEntry & { bodyMarkup?: string } = {
			id: item.id,
			appName: item.appName,
			...(item.appIcon ? { appIcon: item.appIcon } : {}),
			...(item.desktopEntry ? { desktopEntry: item.desktopEntry } : {}),
			summary: item.summary,
			body: item.body,
			...(item.bodyMarkup ? { bodyMarkup: item.bodyMarkup } : {}),
			urgency: item.urgency,
			timestampMs: item.timestampMs,
			read: !this.#unseenIds.has(item.id),
			imagePath: item.imagePath ?? null,
			actions: item.actions,
			...(item.supportsReply ? { supportsReply: true } : {}),
			...(item.replyPlaceholder ? { replyPlaceholder: item.replyPlaceholder } : {}),
			...(item.repliedText !== undefined ? { repliedText: item.repliedText } : {}),
			...(item.snoozedUntilMs !== undefined ? { snoozedUntilMs: item.snoozedUntilMs } : {})
		};
		return entry;
	}

	get items(): NotificationEntry[] {
		return this.#items.map((n) => this.#toPublicEntry(n));
	}

	get popups(): NotificationEntry[] {
		return this.#popups.map((n) => this.#toPublicEntry(n));
	}

	get unreadCount(): number {
		let count = 0;
		for (const item of this.#items) {
			if (this.#unseenIds.has(item.id)) count++;
		}
		return count;
	}

	get dnd(): boolean {
		return this.#dnd || this.#effectiveFocusMode() === 'dnd';
	}

	get dndUntilMs(): number | null {
		return this.#dndUntilMs;
	}

	get focusMode(): FocusModeId {
		return this.#effectiveFocusMode();
	}

	get privacyMask(): boolean {
		if (this.#privacyMask) return true;
		const mode = this.#effectiveFocusMode();
		return Boolean(this.#getFocusRule(mode).privacyMask);
	}

	get mutedApps(): string[] {
		const now = Date.now();
		const active: string[] = [];
		for (const [app, until] of Object.entries(this.#mutedAppsMap)) {
			if (until === 0 || until > now) active.push(app);
		}
		return active.sort();
	}

	get bypassApps(): string[] {
		return [...this.#bypassApps];
	}

	/** Optional helper for UI hover-pause without any polling timer. */
	pausePopup(id: string): void {
		const dl = this.#popupDeadlines.get(id);
		if (!dl || dl.expiresAtMs === null || dl.pausedRemainingMs !== null) return;
		dl.pausedRemainingMs = Math.max(0, dl.expiresAtMs - Date.now());
		dl.expiresAtMs = null;
		this.#rescheduleNextDeadline();
	}

	/** Optional helper for UI hover-resume with 1.5s grace floor. */
	resumePopup(id: string): void {
		const dl = this.#popupDeadlines.get(id);
		if (!dl || dl.pausedRemainingMs === null) return;
		const rem = Math.max(1500, dl.pausedRemainingMs);
		dl.pausedRemainingMs = null;
		dl.expiresAtMs = Date.now() + rem;
		this.#rescheduleNextDeadline();
	}

	/** Optional helper exposing exact popup deadline state for CSS/GPU animations. */
	getPopupDeadline(id: string): Readonly<PopupDeadline> | null {
		return this.#popupDeadlines.get(id) ?? null;
	}

	/** Optional helper exposing Freedesktop `value` (0–100) progress hint for an item. */
	getProgressValue(id: string): number | null {
		const item = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		return item?.progressValue ?? null;
	}

	/** Optional helper exposing sanitized Pango markup for notification bodies when present. */
	getBodyMarkup(id: string): string | null {
		const item = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		return item?.bodyMarkup ?? null;
	}

	/** Marks one or all notifications as read cleanly. */
	markRead(id?: string): void {
		const next = new Set(this.#unseenIds);
		if (id) {
			next.delete(id);
		} else {
			next.clear();
		}
		this.#unseenIds = next;
		this.#schedulePersist();
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		this.#unsubQuiet = this.#ctx.on('notifications:quiet', (payload: unknown) => {
			if (!this.#started) return;
			const active = Boolean(
				payload && typeof payload === 'object'
					? (payload as { active?: unknown }).active
					: payload
			);
			// Transient fullscreen quiet flag: suppresses popup toasts without mutating explicit persistent `#dnd`
			this.#quietMode = active;
		});

		this.#unsubLock = this.#ctx.on('lock:engaged', () => {
			if (!this.#started) return;
			this.#lockOverlayEngaged = true;
			// Clear active ephemeral popup banners on lock so nothing lingers or announces while locked
			if (this.#popups.length > 0) {
				this.#popups = [];
				this.#popupDeadlines.clear();
				this.#clearDeadlineTimer();
			}
		});
		this.#unsubUnlock = this.#ctx.on('lock:released', () => {
			if (!this.#started) return;
			this.#lockOverlayEngaged = false;
		});

		await this.#hydrateFromDisk();
		if (!this.#started) return;

		this.#startDbusDaemon();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#unsubQuiet) {
			try {
				this.#unsubQuiet();
			} catch {
				// ignore
			}
			this.#unsubQuiet = null;
		}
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
		this.#quietMode = false;

		this.#clearDeadlineTimer();

		if (this.#dndTimer !== null) {
			clearTimeout(this.#dndTimer);
			this.#dndTimer = null;
		}
		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
			this.#persistTimer = null;
		}
		for (const t of this.#snoozeTimers.values()) {
			clearTimeout(t);
		}
		this.#snoozeTimers.clear();

		if (this.#undoSnapshot) {
			clearTimeout(this.#undoSnapshot.timer);
			this.#undoSnapshot = null;
		}

		if (this.#exported) {
			try {
				this.#exported.unexport();
			} catch {
				// ignore
			}
			this.#exported = null;
		}

		if (this.#dirty) {
			this.#dirty = false;
			void this.#flushPersistAsync();
		}
	}

	#resolveImagePath(rawPath: string): string | null {
		if (!rawPath) return null;
		const cleaned = rawPath.replace(/^file:\/\//, '').trim();
		if (!cleaned.startsWith('/')) return null;

		const cached = this.#iconLru.get(cleaned);
		if (cached !== undefined) {
			// Refresh LRU recency
			this.#iconLru.delete(cleaned);
			this.#iconLru.set(cleaned, cached);
			return cached;
		}

		const GLib = getGI('GLib', '2.0');
		const valid = GLib?.file_test?.(cleaned, GLib.FileTest.IS_REGULAR) ? cleaned : null;
		if (this.#iconLru.size >= 256) {
			const oldestKey = this.#iconLru.keys().next().value;
			if (oldestKey !== undefined) this.#iconLru.delete(oldestKey);
		}
		this.#iconLru.set(cleaned, valid);
		return valid;
	}

	#startDbusDaemon(): void {
		const replace = Boolean(this.#ctx.config.replace ?? false);
		try {
			const impl = {
				GetCapabilities: () => [
					'actions',
					'action-icons',
					'body',
					'body-markup',
					'icon-static',
					'persistence',
					'inline-reply',
					'sound'
				],
				GetServerInformation: () => ['shell', 'svelte-gjs', '1.0', '1.2'],
				Notify: (
					appName: string,
					replacesId: number,
					appIcon: string,
					summary: string,
					body: string,
					rawActions: string[],
					rawHints: Record<string, any>,
					expireTimeout: number
				) => {
					return this.#handleIncomingNotify(
						appName,
						replacesId,
						appIcon,
						summary,
						body,
						rawActions,
						rawHints,
						expireTimeout
					);
				},
				CloseNotification: (id: number) => {
					this.#handleCloseNotification(Number(id));
				}
			};

			this.#exported = exportDbusService({
				bus: 'session',
				ownName: NOTIF_BUS_NAME,
				replace,
				path: NOTIF_OBJ_PATH,
				interfaceSpec: NOTIF_IFACE_SPEC,
				implementation: impl,
				onNameLost: () => {
					if (this.#exported) {
						this.#exported.unexport();
						this.#exported = null;
					}
				}
			});
		} catch {
			// D-Bus session bus unavailable (e.g. headless test environment)
		}
	}

	#isAppMuted(appName: string): boolean {
		const key = normAppKey(appName);
		if (!key) return false;
		const exp = this.#mutedAppsMap[key];
		if (exp === undefined) return false;
		if (exp === 0) return true;
		return exp > Date.now();
	}

	#isSessionLocked(): boolean {
		if (this.#lockOverlayEngaged) return true;
		const session = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(session?.locked);
	}

	#shouldShowPopup(entry: InternalNotification): boolean {
		// Never present popups (or trigger AT-SPI2 announcements) while the session is locked
		if (this.#isSessionLocked()) return false;
		if (this.#isAppMuted(entry.appName)) return false;

		const appKey = normAppKey(entry.appName);
		const desktopKey = normAppKey(entry.desktopEntry ?? '');
		const bypassed = this.#bypassApps.some((a) => a === appKey || (desktopKey && a === desktopKey));

		if (entry.urgency >= 2) {
			// In Presentation or fullscreen quiet mode, suppress even critical popups unless explicitly bypassed
			if ((this.#effectiveFocusMode() === 'presentation' || this.#quietMode) && !bypassed) {
				return false;
			}
			return true;
		}

		if (this.#dnd || this.#quietMode) {
			return bypassed;
		}

		const mode = this.#effectiveFocusMode();
		if (mode === 'none') return true;

		const rule = this.#getFocusRule(mode);
		if (!rule.suppressPopups) return true;
		if (bypassed) return true;
		return rule.allowApps.some((a) => a === appKey || (desktopKey && a === desktopKey));
	}

	#resolveSoundBins(): void {
		if (this.#soundBinsResolved) return;
		this.#soundBinsResolved = true;
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.find_program_in_path) return;
		try {
			this.#canberraBin = GLib.find_program_in_path('canberra-gtk-play') || null;
		} catch {
			this.#canberraBin = null;
		}
		try {
			this.#pwPlayBin = GLib.find_program_in_path('pw-play') || null;
		} catch {
			this.#pwPlayBin = null;
		}
	}

	#playNotificationSound(soundNameRaw: string, soundFileRaw: string): void {
		this.#resolveSoundBins();
		if (!this.#canberraBin && !this.#pwPlayBin) return;

		const GLib = getGI('GLib', '2.0');
		const cleanFile = soundFileRaw.replace(/^file:\/\//i, '').trim();
		const validSoundFile =
			cleanFile &&
			cleanFile.startsWith('/') &&
			!hasControlChar(cleanFile) &&
			Boolean(GLib?.file_test?.(cleanFile, GLib.FileTest.IS_REGULAR))
				? cleanFile
				: null;

		if (validSoundFile) {
			if (this.#canberraBin) {
				void execAsync([this.#canberraBin, '-f', validSoundFile]).catch(() => {});
				return;
			}
			if (this.#pwPlayBin) {
				void execAsync([this.#pwPlayBin, validSoundFile]).catch(() => {});
				return;
			}
		}

		const candidateName = soundNameRaw.trim();
		const safeName = /^[a-zA-Z0-9._-]+$/.test(candidateName)
			? candidateName
			: 'message-new-instant';

		if (this.#canberraBin) {
			void execAsync([this.#canberraBin, '-i', safeName]).catch(() => {});
			return;
		}

		if (this.#pwPlayBin && GLib?.file_test) {
			const searchDirs = [
				'/usr/share/sounds/freedesktop/stereo',
				'/usr/local/share/sounds/freedesktop/stereo'
			];
			const exts = ['.oga', '.ogg', '.wav'];
			for (const dir of searchDirs) {
				for (const ext of exts) {
					const path = `${dir}/${safeName}${ext}`;
					if (GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
						void execAsync([this.#pwPlayBin, path]).catch(() => {});
						return;
					}
				}
			}
		}
	}

	#handleIncomingNotify(
		appName: string,
		replacesId: number,
		appIcon: string,
		summary: string,
		body: string,
		rawActions: string[],
		rawHints: Record<string, any>,
		expireTimeout: number
	): number {
		const getHint = (k: string, fallback: any = undefined) => {
			const v = rawHints?.[k];
			if (v === undefined || v === null) return fallback;
			return unpackVariant(v);
		};

		const cleanApp = String(appName || 'Notification').trim() || 'Notification';
		const desktopEntry = String(getHint('desktop-entry', '') ?? '').trim();
		const urgency = clampUrgency(getHint('urgency', 1));
		const transient = Boolean(getHint('transient', false));
		const resident = Boolean(getHint('resident', false));
		const suppressSound = Boolean(getHint('suppress-sound', false));
		const soundNameHint = String(getHint('sound-name', '') ?? '').trim();
		const soundFileHint = String(getHint('sound-file', '') ?? '').trim();
		const actionIcons = Boolean(getHint('action-icons', false));
		const syncKeyRaw = String(
			getHint('x-canonical-private-synchronous', '') ?? getHint('synchronous', '') ?? ''
		).trim();
		const syncKey = syncKeyRaw ? `${normAppKey(cleanApp)}::${syncKeyRaw}` : null;

		const rawVal = getHint('value', null);
		const progressValue =
			rawVal !== null && Number.isFinite(Number(rawVal))
				? Math.max(0, Math.min(100, Math.round(Number(rawVal))))
				: null;

		// Check synchronous replacement if replacesId === 0
		let matchedExisting: InternalNotification | undefined;
		if (replacesId > 0) {
			matchedExisting =
				this.#items.find((n) => n.numericId === replacesId) ??
				this.#popups.find((n) => n.numericId === replacesId);
		} else if (syncKey) {
			matchedExisting =
				this.#items.find((n) => n.syncKey === syncKey) ??
				this.#popups.find((n) => n.syncKey === syncKey);
		}

		const numId =
			replacesId > 0
				? replacesId
				: matchedExisting?.numericId ?? this.#nextNumericId++;
		if (numId >= this.#nextNumericId) {
			this.#nextNumericId = numId + 1;
		}
		const id = matchedExisting?.id ?? `live_${this.#bootNonce}_${numId}`;

		const { actions, supportsReply, replyLabel } = parseActions(rawActions, actionIcons);
		const replyPlaceholder = String(
			getHint('x-kde-reply-placeholder-text', '') || replyLabel || 'Reply…'
		);

		const imagePathRaw = String(getHint('image-path', '') ?? getHint('image_path', '') ?? '');
		const imageDataRaw =
			getHint('image-data', null) ?? getHint('image_data', null) ?? getHint('icon_data', null);
		const imagePath = this.#resolveImagePath(imagePathRaw);
		const shouldWriteAsyncThumb = !imagePath && Boolean(imageDataRaw);
		const entryTimestampMs = Date.now();

		const sanitizedBody = sanitizeNotificationMarkup(String(body || ''));
		const entry: InternalNotification = {
			id,
			numericId: numId,
			appName: cleanApp,
			appIcon: String(appIcon || '').trim() || undefined,
			desktopEntry: desktopEntry || undefined,
			summary: stripMarkup(String(summary || '')),
			body: sanitizedBody.text,
			bodyMarkup: sanitizedBody.markup,
			urgency,
			timestampMs: entryTimestampMs,
			read: false,
			imagePath,
			actions,
			supportsReply,
			replyPlaceholder: supportsReply ? replyPlaceholder : undefined,
			repliedText: null,
			snoozedUntilMs: null,
			transient,
			resident,
			suppressSound,
			syncKey,
			progressValue
		};

		if (shouldWriteAsyncThumb) {
			void saveHintImageDataThumbnailAsync(
				imageDataRaw,
				this.#getThumbCacheDir(),
				`${id}_${entryTimestampMs}`
			).then((savedPath) => {
				if (!savedPath || !this.#started) return;
				let updatedItems = false;
				const nextItems = this.#items.map((n) => {
					if (n.id === id && n.timestampMs === entryTimestampMs && !n.imagePath) {
						updatedItems = true;
						return { ...n, imagePath: savedPath };
					}
					return n;
				});
				if (updatedItems) {
					this.#items = nextItems;
					this.#schedulePersist();
				}
				let updatedPopups = false;
				const nextPopups = this.#popups.map((p) => {
					if (p.id === id && p.timestampMs === entryTimestampMs && !p.imagePath) {
						updatedPopups = true;
						return { ...p, imagePath: savedPath };
					}
					return p;
				});
				if (updatedPopups) {
					this.#popups = nextPopups;
				}
			});
		}

		if (!transient) {
			const filtered = this.#items.filter(
				(n) => n.id !== id && n.numericId !== numId && (!syncKey || n.syncKey !== syncKey)
			);
			const nextItems = [entry, ...filtered].slice(0, MAX_HISTORY_ITEMS);
			const retainedIds = new Set(nextItems.map((n) => n.id));
			const nextUnseen = new Set<string>();
			for (const uid of this.#unseenIds) {
				if (retainedIds.has(uid)) nextUnseen.add(uid);
			}
			nextUnseen.add(id);
			this.#items = nextItems;
			this.#unseenIds = nextUnseen;
			this.#schedulePersist();
		}

		const willShowPopup = this.#shouldShowPopup(entry);
		if (willShowPopup) {
			this.#enqueuePopup(entry, expireTimeout);
			if (!entry.suppressSound) {
				this.#playNotificationSound(soundNameHint, soundFileHint);
			}
			if (entry.urgency >= 2) {
				this.#ctx.emit('notifications:critical', {
					id: entry.id,
					appName: entry.appName,
					summary: entry.summary
				});
				if (this.#visualFlash) {
					this.#ctx.emit('osd:visual-flash', { force: true, tone: 'danger' });
				}
			}
		}

		this.#ctx.emit('notifications:received', {
			id: entry.id,
			appName: entry.appName,
			urgency: entry.urgency,
			suppressSound: entry.suppressSound,
			transient: entry.transient
		});

		return numId;
	}

	#handleCloseNotification(numericId: number): void {
		if (!Number.isFinite(numericId) || numericId <= 0) return;

		const matchedIds = new Set<string>();
		for (const item of this.#items) {
			if (item.numericId === numericId) matchedIds.add(item.id);
		}
		for (const popup of this.#popups) {
			if (popup.numericId === numericId) matchedIds.add(popup.id);
		}

		if (matchedIds.size > 0) {
			this.#items = this.#items.filter((n) => n.numericId !== numericId);
			this.#popups = this.#popups.filter((n) => n.numericId !== numericId);
			const nextUnseen = new Set(this.#unseenIds);
			for (const mid of matchedIds) {
				nextUnseen.delete(mid);
				this.#popupDeadlines.delete(mid);
				const snoozeT = this.#snoozeTimers.get(mid);
				if (snoozeT) {
					clearTimeout(snoozeT);
					this.#snoozeTimers.delete(mid);
				}
			}
			this.#unseenIds = nextUnseen;
			this.#rescheduleNextDeadline();
			this.#schedulePersist();
		}

		try {
			// Reason 3 = closed by CloseNotification call
			this.#exported?.emitSignal('NotificationClosed', '(uu)', [numericId, 3]);
		} catch {
			// ignore
		}
	}

	#enqueuePopup(entry: InternalNotification, expireTimeout: number): void {
		const filtered = this.#popups.filter(
			(p) =>
				p.id !== entry.id &&
				(entry.numericId === null || p.numericId !== entry.numericId) &&
				(!entry.syncKey || p.syncKey !== entry.syncKey)
		);
		const nextPopups = [entry, ...filtered].slice(0, MAX_ACTIVE_POPUPS);
		const keptIds = new Set(nextPopups.map((p) => p.id));
		for (const k of this.#popupDeadlines.keys()) {
			if (!keptIds.has(k)) this.#popupDeadlines.delete(k);
		}
		this.#popups = nextPopups;

		// Honor exact Freedesktop expire_timeout semantics:
		// > 0: explicit ms, === 0: persistent (never auto-expire), < 0: server default (critical = persistent)
		let durationMs: number;
		let expiresAtMs: number | null;
		if (expireTimeout === 0 || (expireTimeout < 0 && entry.urgency >= 2)) {
			durationMs = 0;
			expiresAtMs = null;
		} else if (expireTimeout > 0) {
			durationMs = Math.max(500, Math.min(600_000, Math.round(expireTimeout)));
			expiresAtMs = Date.now() + durationMs;
		} else {
			durationMs = this.#defaultTimeoutMs;
			expiresAtMs = Date.now() + durationMs;
		}

		this.#popupDeadlines.set(entry.id, {
			expiresAtMs,
			durationMs,
			pausedRemainingMs: null
		});
		this.#rescheduleNextDeadline();
	}

	#clearDeadlineTimer(): void {
		if (this.#deadlineSourceId !== null) {
			const GLib = getGI('GLib', '2.0');
			try {
				GLib?.Source?.remove?.(this.#deadlineSourceId);
			} catch {
				// ignore
			}
			this.#deadlineSourceId = null;
		}
		if (this.#deadlineFallbackTimer !== null) {
			clearTimeout(this.#deadlineFallbackTimer);
			this.#deadlineFallbackTimer = null;
		}
	}

	/**
	 * Schedules ONE single timer to the exact earliest expiring popup deadline (0 Hz idle!).
	 */
	#rescheduleNextDeadline(): void {
		this.#clearDeadlineTimer();
		if (!this.#started) return;

		let earliestMs = Infinity;
		for (const dl of this.#popupDeadlines.values()) {
			if (dl.expiresAtMs !== null && dl.pausedRemainingMs === null && dl.expiresAtMs < earliestMs) {
				earliestMs = dl.expiresAtMs;
			}
		}

		if (!Number.isFinite(earliestMs)) return;

		const delayMs = Math.max(16, Math.min(2_147_483_000, Math.ceil(earliestMs - Date.now())));
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			this.#deadlineSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delayMs, () => {
				this.#deadlineSourceId = null;
				this.#expireDuePopups();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			this.#deadlineFallbackTimer = setTimeout(() => {
				this.#deadlineFallbackTimer = null;
				this.#expireDuePopups();
			}, delayMs);
		}
	}

	#expireDuePopups(): void {
		if (!this.#started) return;
		const now = Date.now();
		const expiredIds = new Set<string>();
		const expiredNumericIds: number[] = [];

		for (const [id, dl] of this.#popupDeadlines.entries()) {
			if (dl.expiresAtMs !== null && dl.pausedRemainingMs === null && dl.expiresAtMs <= now + 10) {
				expiredIds.add(id);
			}
		}

		if (expiredIds.size > 0) {
			for (const p of this.#popups) {
				if (expiredIds.has(p.id) && p.transient && p.numericId !== null) {
					expiredNumericIds.push(p.numericId);
				}
			}
			for (const id of expiredIds) {
				this.#popupDeadlines.delete(id);
			}
			this.#popups = this.#popups.filter((p) => !expiredIds.has(p.id));
			for (const numId of expiredNumericIds) {
				try {
					// Reason 1 = expired
					this.#exported?.emitSignal('NotificationClosed', '(uu)', [numId, 1]);
				} catch {
					// ignore
				}
			}
		}

		this.#rescheduleNextDeadline();
	}

	async dismiss(id: string): Promise<void> {
		const target = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		this.#items = this.#items.filter((n) => n.id !== id);
		this.#popups = this.#popups.filter((n) => n.id !== id);
		this.#popupDeadlines.delete(id);

		const snoozeT = this.#snoozeTimers.get(id);
		if (snoozeT) {
			clearTimeout(snoozeT);
			this.#snoozeTimers.delete(id);
		}

		if (this.#unseenIds.has(id)) {
			const nextUnseen = new Set(this.#unseenIds);
			nextUnseen.delete(id);
			this.#unseenIds = nextUnseen;
		}

		this.#rescheduleNextDeadline();
		this.#schedulePersist();

		if (target?.numericId !== null && target?.numericId !== undefined) {
			try {
				// Reason 2 = dismissed by user
				this.#exported?.emitSignal('NotificationClosed', '(uu)', [target.numericId, 2]);
			} catch {
				// ignore
			}
		}
	}

	async dismissPopup(id: string): Promise<void> {
		this.#popups = this.#popups.filter((p) => p.id !== id);
		this.#popupDeadlines.delete(id);
		this.#rescheduleNextDeadline();
	}

	async invokeAction(id: string, key: string): Promise<void> {
		const target = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		if (!target) return;

		if (this.#unseenIds.has(id)) {
			const nextUnseen = new Set(this.#unseenIds);
			nextUnseen.delete(id);
			this.#unseenIds = nextUnseen;
		}

		if (target.numericId !== null) {
			try {
				this.#exported?.emitSignal('ActionInvoked', '(us)', [target.numericId, key]);
			} catch {
				// ignore
			}
		}

		if (!target.resident) {
			await this.dismissPopup(id);
		}
		this.#schedulePersist();
	}

	async sendReply(id: string, text: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) return;
		const target = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		if (!target) return;

		if (target.numericId !== null) {
			try {
				this.#exported?.emitSignal('NotificationReplied', '(us)', [target.numericId, trimmed]);
			} catch {
				// ignore
			}
		}

		this.#items = this.#items.map((n) => (n.id === id ? { ...n, repliedText: trimmed } : n));
		if (this.#unseenIds.has(id)) {
			const nextUnseen = new Set(this.#unseenIds);
			nextUnseen.delete(id);
			this.#unseenIds = nextUnseen;
		}
		await this.dismissPopup(id);
		this.#schedulePersist();
	}

	#resurfaceSnoozed(id: string): void {
		this.#snoozeTimers.delete(id);
		if (!this.#started) return;
		const current = this.#items.find((n) => n.id === id);
		if (!current || !current.snoozedUntilMs) return;
		const resurfaced: InternalNotification = {
			...current,
			snoozedUntilMs: null,
			timestampMs: Date.now()
		};
		this.#items = [resurfaced, ...this.#items.filter((n) => n.id !== id)];
		const nextUnseen = new Set(this.#unseenIds);
		nextUnseen.add(id);
		this.#unseenIds = nextUnseen;
		if (this.#shouldShowPopup(resurfaced)) {
			this.#enqueuePopup(resurfaced, -1);
		}
		this.#schedulePersist();
	}

	#armSnoozeTimer(id: string, wakeAtMs: number): void {
		const prevTimer = this.#snoozeTimers.get(id);
		if (prevTimer) {
			clearTimeout(prevTimer);
			this.#snoozeTimers.delete(id);
		}
		if (!this.#started) return;

		const remainingMs = wakeAtMs - Date.now();
		const delayMs = remainingMs <= 0 ? 0 : Math.min(2_147_483_000, Math.ceil(remainingMs));
		const timer = setTimeout(() => {
			if (!this.#started) {
				this.#snoozeTimers.delete(id);
				return;
			}
			if (Date.now() < wakeAtMs) {
				this.#armSnoozeTimer(id, wakeAtMs);
				return;
			}
			this.#resurfaceSnoozed(id);
		}, delayMs);
		this.#snoozeTimers.set(id, timer);
	}

	async snooze(id: string, durationMs: number): Promise<void> {
		const target = this.#items.find((n) => n.id === id) ?? this.#popups.find((n) => n.id === id);
		if (!target) return;

		const safeMs = Math.max(1000, Math.min(24 * 3600_000, Math.round(durationMs)));
		const wakeAt = Date.now() + safeMs;

		await this.dismissPopup(id);

		this.#items = this.#items.map((n) => (n.id === id ? { ...n, snoozedUntilMs: wakeAt } : n));
		if (this.#unseenIds.has(id)) {
			const nextUnseen = new Set(this.#unseenIds);
			nextUnseen.delete(id);
			this.#unseenIds = nextUnseen;
		}
		this.#schedulePersist();
		this.#armSnoozeTimer(id, wakeAt);
	}

	async clearAll(): Promise<void> {
		if (this.#undoSnapshot) {
			clearTimeout(this.#undoSnapshot.timer);
			this.#undoSnapshot = null;
		}

		const prevItems = [...this.#items];
		const prevUnseen = new Set(this.#unseenIds);
		if (prevItems.length > 0) {
			const timer = setTimeout(() => {
				if (this.#undoSnapshot?.timer === timer) {
					this.#undoSnapshot = null;
				}
			}, UNDO_WINDOW_MS);
			this.#undoSnapshot = {
				items: prevItems,
				unseenIds: prevUnseen,
				timer
			};
		}

		for (const item of prevItems) {
			if (item.numericId !== null) {
				try {
					this.#exported?.emitSignal('NotificationClosed', '(uu)', [item.numericId, 2]);
				} catch {
					// ignore
				}
			}
		}

		this.#items = [];
		this.#popups = [];
		this.#unseenIds = new Set();
		this.#popupDeadlines.clear();
		this.#clearDeadlineTimer();
		this.#schedulePersist();
	}

	async undoClearAll(): Promise<void> {
		const snap = this.#undoSnapshot;
		if (!snap) return;
		clearTimeout(snap.timer);
		this.#undoSnapshot = null;

		// Merge any newly arrived items on top of the restored snapshot cleanly
		const existingIds = new Set(this.#items.map((n) => n.id));
		const restored = [
			...this.#items,
			...snap.items.filter((n) => !existingIds.has(n.id))
		].slice(0, MAX_HISTORY_ITEMS);

		const mergedUnseen = new Set(this.#unseenIds);
		for (const uid of snap.unseenIds) {
			if (restored.some((n) => n.id === uid)) mergedUnseen.add(uid);
		}
		this.#items = restored;
		this.#unseenIds = mergedUnseen;
		this.#schedulePersist();
	}

	async setDnd(on: boolean, durationMs?: number): Promise<void> {
		if (this.#dndTimer !== null) {
			clearTimeout(this.#dndTimer);
			this.#dndTimer = null;
		}
		this.#dnd = Boolean(on);
		if (this.#dnd && durationMs && durationMs > 0) {
			const safeMs = Math.min(2_147_483_000, Math.max(1000, Math.round(durationMs)));
			this.#dndUntilMs = Date.now() + safeMs;
			this.#dndTimer = setTimeout(() => {
				this.#dndTimer = null;
				this.#dnd = false;
				this.#dndUntilMs = null;
				this.#ctx.emit('notifications:dnd-changed', { dnd: false });
			}, safeMs);
		} else {
			this.#dndUntilMs = null;
		}
		this.#ctx.emit('notifications:dnd-changed', { dnd: this.#dnd, untilMs: this.#dndUntilMs });
	}

	async setFocusMode(mode: FocusModeId): Promise<void> {
		this.#focusMode = mode || 'none';
		if (mode === 'dnd') {
			this.#dnd = true;
		} else if (mode === 'none') {
			this.#dnd = false;
			this.#dndUntilMs = null;
			if (this.#dndTimer !== null) {
				clearTimeout(this.#dndTimer);
				this.#dndTimer = null;
			}
		}
		this.#schedulePersist();
		this.#ctx.emit('notifications:focus-mode-changed', { mode: this.#focusMode });
	}

	async setAppRule(appName: string, rule: NotificationAppRule): Promise<void> {
		const key = normAppKey(appName);
		if (!key) return;

		const nextMuted = { ...this.#mutedAppsMap };
		if (rule.muted === true) {
			nextMuted[key] = 0;
		} else if (rule.muted === false) {
			delete nextMuted[key];
		}
		if (rule.mutedUntilMs !== undefined) {
			if (rule.mutedUntilMs === null || rule.mutedUntilMs <= Date.now()) {
				delete nextMuted[key];
			} else {
				nextMuted[key] = rule.mutedUntilMs;
			}
		}
		this.#mutedAppsMap = nextMuted;

		if (rule.bypassDnd !== undefined) {
			const set = new Set(this.#bypassApps);
			if (rule.bypassDnd) set.add(key);
			else set.delete(key);
			this.#bypassApps = [...set].sort();
		}

		this.#schedulePersist();
	}

	async setPrivacyMask(enabled: boolean): Promise<void> {
		this.#privacyMask = Boolean(enabled);
		this.#schedulePersist();
	}

	#schedulePersist(): void {
		this.#dirty = true;
		if (!this.#started) return;
		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
		}
		this.#persistTimer = setTimeout(() => {
			this.#persistTimer = null;
			if (!this.#dirty) return;
			this.#dirty = false;
			void this.#flushPersistAsync();
		}, PERSIST_DEBOUNCE_MS);
	}

	async #flushPersistAsync(): Promise<void> {
		const payload: PersistedPayload = {
			version: 1,
			items: this.#items.slice(0, MAX_HISTORY_ITEMS),
			unseenIds: [...this.#unseenIds],
			rules: {
				mutedApps: this.#mutedAppsMap,
				bypassApps: this.#bypassApps,
				privacyMask: this.#privacyMask,
				focusMode: this.#focusMode
			}
		};
		await writeFileTextAsync(this.#getStateFilePath(), JSON.stringify(payload));
	}

	async #hydrateFromDisk(): Promise<void> {
		try {
			const raw = await readFileTextAsync(this.#getStateFilePath());
			if (!raw || !this.#started) return;
			const parsed = JSON.parse(raw) as Partial<PersistedPayload>;
			if (Array.isArray(parsed.items)) {
				let maxNum = 0;
				const hydrated: InternalNotification[] = [];
				for (const item of parsed.items.slice(0, MAX_HISTORY_ITEMS)) {
					if (!item || typeof item.id !== 'string') continue;
					if (typeof item.numericId === 'number' && item.numericId > maxNum) {
						maxNum = item.numericId;
					}
					const restoredMarkup =
						typeof item.bodyMarkup === 'string' && item.bodyMarkup.length > 0
							? sanitizeNotificationMarkup(item.bodyMarkup).markup
							: null;
					hydrated.push({
						...item,
						numericId: typeof item.numericId === 'number' ? item.numericId : null,
						bodyMarkup: restoredMarkup,
						urgency: clampUrgency(item.urgency),
						actions: Array.isArray(item.actions) ? item.actions : [],
						transient: false,
						resident: Boolean(item.resident),
						suppressSound: Boolean(item.suppressSound),
						syncKey: typeof item.syncKey === 'string' ? item.syncKey : null,
						progressValue: typeof item.progressValue === 'number' ? item.progressValue : null
					});
				}
				if (maxNum >= this.#nextNumericId) this.#nextNumericId = maxNum + 1;
				this.#items = hydrated;

				const validIds = new Set(hydrated.map((n) => n.id));
				const unseen = new Set<string>();
				if (Array.isArray(parsed.unseenIds)) {
					for (const uid of parsed.unseenIds) {
						if (typeof uid === 'string' && validIds.has(uid)) unseen.add(uid);
					}
				}
				this.#unseenIds = unseen;

				// Re-arm pending persisted snooze timers (firing immediately if already past due)
				for (const item of hydrated) {
					if (
						typeof item.snoozedUntilMs === 'number' &&
						Number.isFinite(item.snoozedUntilMs) &&
						item.snoozedUntilMs > 0
					) {
						this.#armSnoozeTimer(item.id, item.snoozedUntilMs);
					}
				}
			}

			if (parsed.rules && typeof parsed.rules === 'object') {
				if (parsed.rules.mutedApps && typeof parsed.rules.mutedApps === 'object') {
					this.#mutedAppsMap = parsed.rules.mutedApps;
				}
				if (Array.isArray(parsed.rules.bypassApps)) {
					this.#bypassApps = parsed.rules.bypassApps.map((a) => normAppKey(String(a))).filter(Boolean);
				}
				if (typeof parsed.rules.privacyMask === 'boolean') {
					this.#privacyMask = parsed.rules.privacyMask;
				}
				if (typeof parsed.rules.focusMode === 'string') {
					this.#focusMode = parsed.rules.focusMode;
				}
			}
		} catch {
			// Start cleanly with empty history if state file is missing or malformed
		}
	}
}

export const notificationsDaemonModule: ModuleBehavior = {
	probe: () => true,
	async start(ctx: ModuleContext) {
		const instance = new NotificationsDaemonProvider(ctx);
		await instance.start();
		ctx.provide<NotificationsContract>('notifications', instance);
		return () => instance.stop();
	}
};

export default notificationsDaemonModule;
