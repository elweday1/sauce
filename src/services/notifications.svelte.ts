/**
 * Full-featured Notification Center service with upstream Dux Shell parity:
 *  - Coexistence with DMS (`~/.cache/dms/notification_history.json` via zero-poll `Gio.FileMonitor`)
 *  - Standalone native `org.freedesktop.Notifications` D-Bus daemon when no other daemon owns the bus:
 *    - Advertises `actions`, `action-icons`, `body`, `body-markup`, `icon-static`, `persistence`, `inline-reply`
 *    - Decodes `image-path` and raw `image-data` `(iiibiiay)` RGB/RGBA buffers into `GdkPixbuf`
 *    - Emits `ActionInvoked(id, actionKey)`, `NotificationReplied(id, text)`, and `NotificationClosed(id, reason)`
 *  - Grouped-by-app notification stacks (`groupedItems`) with clean deduplicated content images
 *  - Full DND presets + remaining-time query + persistent per-app mute & DND-bypass rules
 */

import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { getGI, monitorFile } from 'svelte-gjs';
import {
	exportDbusService,
	unpackVariant,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from 'svelte-gjs/dbus';
import { getHomeDir, shouldAutoOpen } from '../lib/theme.js';
import { readShellState, writeShellState } from '../shell/index.js';
import { shellConfig } from './config.svelte.ts';

export interface NotificationActionItem {
	id: string;
	label: string;
}

export interface NotificationItem {
	id: string;
	sourceId: string;
	liveNumericId: number | null;
	appName: string;
	appIcon: string;
	desktopEntry: string;
	resolvedIconName: string | null;
	resolvedIconFile: string | null;
	imagePath: string | null;
	imagePixbuf: any;
	summary: string;
	body: string;
	urgency: number;
	timestamp: number;
	timeAgo: string;
	actions: NotificationActionItem[];
	actionIcons: boolean;
	hasInlineReply: boolean;
	replyPlaceholder: string;
	repliedText: string | null;
}

export interface NotificationGroup {
	key: string;
	appName: string;
	resolvedIconName: string | null;
	resolvedIconFile: string | null;
	items: NotificationItem[];
	latest: NotificationItem;
	count: number;
}

export interface PopupGroup {
	key: string;
	appName: string;
	items: NotificationItem[];
	latest: NotificationItem;
	count: number;
	hasCritical: boolean;
}

/**
 * Semantic Material icon fallback for notifications without a native desktop icon file/theme match.
 * Returns `null` when an app monogram letter is a cleaner choice.
 */
export function resolveNotificationGlyph(appName: string, summary = ''): string | null {
	const hay = `${appName} ${summary}`.toLowerCase();
	if (/\b(messages?|chat|whatsapp|telegram|signal|discord|slack|element|matrix|sms)\b/.test(hay)) {
		return 'chat_bubble';
	}
	if (/\b(spotify|music|tidal|rhythmbox|elisa|amberol|mpd|now playing|audio|player)\b/.test(hay)) {
		return 'music_note';
	}
	if (/\b(calendar|standup|meeting|event|reminder)\b/.test(hay)) {
		return 'calendar_today';
	}
	if (/\b(mail|gmail|thunderbird|geary|email|inbox)\b/.test(hay)) {
		return 'mail';
	}
	if (/\b(github|gitlab|git|code|vscode|neovim|antigravity|build|pr\b|commit)\b/.test(hay)) {
		return 'code';
	}
	if (/\b(terminal|kitty|ghostty|alacritty|wezterm|foot|konsole|bash|zsh)\b/.test(hay)) {
		return 'terminal';
	}
	if (/\b(shell|desktop|system|hyprland|niri|sway|gnome)\b/.test(hay)) {
		return 'auto_awesome';
	}
	if (/\b(battery|power|charging|charger|upower)\b/.test(hay)) {
		return 'bolt';
	}
	if (/\b(wifi|wi-fi|network|vpn|ethernet|nm-applet)\b/.test(hay)) {
		return 'wifi';
	}
	if (/\b(bluetooth|bluez|headphone|earbud)\b/.test(hay)) {
		return 'bluetooth';
	}
	if (/\b(screenshot|capture|grim|record|screencast|camera)\b/.test(hay)) {
		return 'screenshot_region';
	}
	if (/\b(download|update|upgrade|pacman|flatpak|yay|paru|depot)\b/.test(hay)) {
		return 'system_update_alt';
	}
	if (/\b(alarm|timer|clock|stopwatch|prayer)\b/.test(hay)) {
		return 'alarm';
	}
	if (/\b(firefox|chrome|chromium|brave|zen|browser)\b/.test(hay)) {
		return 'public';
	}
	if (/\b(notify-send)\b/.test(hay)) {
		return 'notifications';
	}
	return null;
}

interface NotifRuleState {
	mutedApps: Record<string, number>;
	dndBypassApps: string[];
	privacyMode: boolean;
}

const DEFAULT_RULES: NotifRuleState = {
	mutedApps: {},
	dndBypassApps: [],
	privacyMode: false
};

let rulesState = $state<NotifRuleState>({
	...DEFAULT_RULES,
	...readShellState<Partial<NotifRuleState>>('notif_rules.json', DEFAULT_RULES)
});

function saveRules(next: NotifRuleState): void {
	rulesState = next;
	writeShellState('notif_rules.json', next);
}

function normApp(appName: string): string {
	return appName.trim().toLowerCase();
}

function isAppMutedNow(appName: string): boolean {
	const key = normApp(appName);
	if (!key) return false;
	if (shellConfig.current.notifications.mutedApps.some((a) => normApp(a) === key)) {
		return true;
	}
	const exp = rulesState.mutedApps[key];
	if (exp === undefined) return false;
	if (exp === 0) return true;
	return exp > Date.now();
}

function isAppDndBypassedNow(appName: string): boolean {
	const key = normApp(appName);
	if (!key) return false;
	if (rulesState.dndBypassApps.includes(key)) return true;
	return shellConfig.current.notifications.dndBypassApps.some((a) => normApp(a) === key);
}

function formatRemainingMs(expiresAt: number): string {
	const ms = expiresAt - Date.now();
	if (ms <= 0) return '';
	const mins = Math.ceil(ms / 60_000);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const rem = mins % 60;
	return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function formatClockUntil(tsMs: number): string {
	if (!tsMs || tsMs <= Date.now()) return '';
	try {
		const d = new Date(tsMs);
		const hh = d.getHours();
		const mm = String(d.getMinutes()).padStart(2, '0');
		const ampm = hh >= 12 ? 'PM' : 'AM';
		const h12 = hh % 12 || 12;
		return `${h12}:${mm} ${ampm}`;
	} catch {
		return '';
	}
}

function relativeTime(ts: number): string {
	if (!ts) return '';
	const ms = ts > 1e12 ? ts : ts * 1000;
	const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (sec < 60) return 'now';
	if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
	return `${Math.floor(sec / 86400)}d ago`;
}

function stripHtml(text: string): string {
	return text
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<[^>]*>/g, '')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.trim();
}

const iconCache = new Map<string, { iconName: string | null; iconFile: string | null }>();

function resolveAppIcon(appIcon: string, desktopEntry: string, appName: string): {
	iconName: string | null;
	iconFile: string | null;
} {
	const cacheKey = `${appIcon}|${desktopEntry}|${appName}`;
	const cached = iconCache.get(cacheKey);
	if (cached) return cached;

	const GLib = getGI('GLib', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');

	const candidates = [
		appIcon,
		desktopEntry,
		desktopEntry.toLowerCase(),
		appName.toLowerCase().replace(/\s+/g, '-')
	].filter(Boolean);

	for (const raw of candidates) {
		const cleaned = raw.replace(/^file:\/\//, '');
		if (cleaned.startsWith('/') && GLib?.file_test?.(cleaned, GLib.FileTest.IS_REGULAR)) {
			const res = { iconName: null, iconFile: cleaned };
			iconCache.set(cacheKey, res);
			return res;
		}
	}

	if (Gtk && Gdk) {
		const display = Gdk.Display.get_default();
		const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
		if (theme) {
			for (const name of candidates) {
				if (!name.startsWith('/') && theme.has_icon(name)) {
					const res = { iconName: name, iconFile: null };
					iconCache.set(cacheKey, res);
					return res;
				}
			}
		}
	}

	const res = { iconName: null, iconFile: null };
	iconCache.set(cacheKey, res);
	return res;
}

function resolveContentImagePath(
	rawImage: string,
	resolvedIconFile: string | null,
	appIcon: string,
	desktopEntry: string
): string | null {
	if (!rawImage) return null;
	const cleaned = rawImage.replace(/^file:\/\//, '').trim();
	if (!cleaned.startsWith('/')) return null;

	// Avoid duplicating the app's own icon as a separate right-side content thumbnail
	if (resolvedIconFile && cleaned === resolvedIconFile) return null;
	const lowerPath = cleaned.toLowerCase();
	const base = lowerPath.slice(lowerPath.lastIndexOf('/') + 1).replace(/\.(png|svg|jpe?g|webp)$/, '');
	const normHints = [appIcon, desktopEntry].map((s) => s.toLowerCase().trim()).filter(Boolean);
	if (normHints.some((h) => h === base || lowerPath.includes(`/${h}.`))) {
		return null;
	}

	const GLib = getGI('GLib', '2.0');
	if (GLib?.file_test?.(cleaned, GLib.FileTest.IS_REGULAR)) return cleaned;
	return null;
}

function decodeHintImageData(imgData: any): any {
	if (!Array.isArray(imgData) || imgData.length < 7) return null;
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!GdkPixbuf?.Pixbuf?.new_from_bytes || !GLib?.Bytes) return null;
	try {
		const [w, h, rowstride, hasAlpha, bitsPerSample, _channels, rawBytes] = imgData;
		if (!w || !h || !rawBytes) return null;
		const bytes = new GLib.Bytes(rawBytes);
		return GdkPixbuf.Pixbuf.new_from_bytes(
			bytes,
			GdkPixbuf.Colorspace?.RGB ?? 0,
			Boolean(hasAlpha),
			Number(bitsPerSample) || 8,
			Number(w),
			Number(h),
			Number(rowstride)
		);
	} catch {
		return null;
	}
}

function parseActionList(rawActions: any): {
	actions: NotificationActionItem[];
	hasInlineReply: boolean;
	replyLabel: string;
} {
	const actions: NotificationActionItem[] = [];
	let hasInlineReply = false;
	let replyLabel = '';
	if (!Array.isArray(rawActions)) return { actions, hasInlineReply, replyLabel };

	// Support both D-Bus flat pairs `[id, label, id, label]` and object arrays `[{ identifier, text }]`
	if (rawActions.length > 0 && typeof rawActions[0] === 'string') {
		for (let i = 0; i + 1 < rawActions.length; i += 2) {
			const id = String(rawActions[i] ?? '').trim();
			const label = String(rawActions[i + 1] ?? '').trim();
			if (!id) continue;
			if (id === 'inline-reply') {
				hasInlineReply = true;
				if (label) replyLabel = label;
				continue;
			}
			if (id === 'default' && !label) continue;
			actions.push({ id, label: label || 'Open' });
		}
	} else {
		for (const a of rawActions) {
			if (!a || typeof a !== 'object') continue;
			const id = String(a.identifier ?? a.id ?? '').trim();
			const label = String(a.text ?? a.label ?? '').trim();
			if (!id) continue;
			if (id === 'inline-reply') {
				hasInlineReply = true;
				if (label) replyLabel = label;
				continue;
			}
			if (id === 'default' && !label) continue;
			actions.push({ id, label: label || 'Open' });
		}
	}

	return { actions, hasInlineReply, replyLabel };
}

function parseHistory(content: string | null): NotificationItem[] {
	if (!content) return [];
	try {
		const parsed = JSON.parse(content);
		const list = Array.isArray(parsed) ? parsed : (parsed?.notifications ?? parsed?.history ?? []);
		if (!Array.isArray(list)) return [];
		const seenIds = new Set<string>();
		return list.slice(0, 60).map((item: any, idx: number) => {
			const appName =
				String(item.appName ?? item.app_name ?? item.app ?? 'Notification').trim() ||
				'Notification';
			const appIcon = String(item.appIcon ?? item.app_icon ?? '').trim();
			const desktopEntry = String(item.desktopEntry ?? item.desktop_entry ?? '').trim();
			const rawTs = Number(item.timestamp ?? item.time ?? 0);
			const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
			const resolved = resolveAppIcon(appIcon, desktopEntry, appName);
			const bodyRaw = String(item.body ?? item.message ?? '');
			const summaryRaw = String(item.summary ?? item.title ?? '');
			const { actions, hasInlineReply, replyLabel } = parseActionList(item.actions);
			const rawImg = String(item.persistedImagePath ?? item.image ?? '');
			const baseId = String(item.id ?? item.timestamp ?? idx);
			let uniqueId = baseId;
			let dup = 1;
			while (seenIds.has(uniqueId)) {
				uniqueId = `${baseId}#${dup++}`;
			}
			seenIds.add(uniqueId);

			return {
				id: uniqueId,
				sourceId: String(item.sourceNotificationId ?? item.id ?? idx),
				liveNumericId: null,
				appName,
				appIcon,
				desktopEntry,
				resolvedIconName: resolved.iconName,
				resolvedIconFile: resolved.iconFile,
				imagePath: resolveContentImagePath(rawImg, resolved.iconFile, appIcon, desktopEntry),
				imagePixbuf: null,
				summary: stripHtml(summaryRaw),
				body: stripHtml(bodyRaw),
				urgency: Number(item.urgency ?? 1),
				timestamp: tsMs,
				timeAgo: relativeTime(tsMs),
				actions,
				actionIcons: Boolean(item.actionIcons),
				hasInlineReply: hasInlineReply || Boolean(item.hasInlineReply),
				replyPlaceholder: String(item.replyPlaceholder || replyLabel || 'Reply…'),
				repliedText: null
			};
		});
	} catch {
		return [];
	}
}

// === Native standalone `org.freedesktop.Notifications` D-Bus Daemon (via `svelte-gjs/dbus`) ===
const NOTIF_IFACE_SPEC: DbusInterfaceSpec = {
	name: 'org.freedesktop.Notifications',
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

let liveDaemonItems = $state<NotificationItem[]>([]);
let dbusExportedObj: ExportedDbusService | null = null;
const BOOT_NONCE = Date.now().toString(36);
let nextLiveNotifId = 1;
let daemonStarted = false;

function startStandaloneDaemonIfFree(): void {
	if (daemonStarted) return;
	daemonStarted = true;

	try {
		const impl = {
			GetCapabilities() {
				return [
					'actions',
					'action-icons',
					'body',
					'body-markup',
					'icon-static',
					'persistence',
					'inline-reply'
				];
			},
			GetServerInformation() {
				return ['shell', 'svelte-gjs', '1.0', '1.2'];
			},
			Notify(
				appName: string,
				replacesId: number,
				appIcon: string,
				summary: string,
				body: string,
				rawActions: string[],
				rawHints: Record<string, any>,
				_expireTimeout: number
			) {
				const numId = replacesId > 0 ? replacesId : nextLiveNotifId++;
				const getHint = (k: string, fallback: any = undefined) => {
					const v = rawHints?.[k];
					if (v === undefined || v === null) return fallback;
					return unpackVariant(v);
				};

				const desktopEntry = String(getHint('desktop-entry', '') ?? '');
				const urgency = Number(getHint('urgency', 1));
				const actionIcons = Boolean(getHint('action-icons', false));
				const { actions, hasInlineReply, replyLabel } = parseActionList(rawActions);
				const replyPlaceholder = String(
					getHint('x-kde-reply-placeholder-text', '') || replyLabel || 'Reply…'
				);
				const imagePathRaw = String(getHint('image-path', '') ?? getHint('image_path', '') ?? '');
				const imageDataRaw = getHint('image-data', null) ?? getHint('image_data', null);

				const cleanApp = String(appName || 'Notification').trim() || 'Notification';
				const resolved = resolveAppIcon(String(appIcon || ''), desktopEntry, cleanApp);
				const imagePath = resolveContentImagePath(
					imagePathRaw,
					resolved.iconFile,
					String(appIcon || ''),
					desktopEntry
				);
				const imagePixbuf = imagePath ? null : decodeHintImageData(imageDataRaw);
				const now = Date.now();

				const entry: NotificationItem = {
					id: replacesId > 0 ? `live_${numId}` : `live_${BOOT_NONCE}_${numId}`,
					sourceId: String(numId),
					liveNumericId: numId,
					appName: cleanApp,
					appIcon: String(appIcon || ''),
					desktopEntry,
					resolvedIconName: resolved.iconName,
					resolvedIconFile: resolved.iconFile,
					imagePath,
					imagePixbuf,
					summary: stripHtml(String(summary || '')),
					body: stripHtml(String(body || '')),
					urgency: Number.isFinite(urgency) ? urgency : 1,
					timestamp: now,
					timeAgo: 'now',
					actions,
					actionIcons,
					hasInlineReply,
					replyPlaceholder,
					repliedText: null
				};

				liveDaemonItems = [entry, ...liveDaemonItems.filter((n) => n.liveNumericId !== numId)].slice(
					0,
					60
				);
				persistNativeNotifications();
				enqueuePopup(entry);
				return numId;
			},
			CloseNotification(id: number) {
				liveDaemonItems = liveDaemonItems.filter((n) => n.liveNumericId !== id);
				persistNativeNotifications();
				dismissPopupById(`live_${id}`);
				try {
					dbusExportedObj?.emitSignal('NotificationClosed', '(uu)', [id, 3]);
				} catch {
					// ignore
				}
			}
		};

		dbusExportedObj = exportDbusService({
			bus: 'session',
			ownName: 'org.freedesktop.Notifications',
			replace: false,
			path: '/org/freedesktop/Notifications',
			interfaceSpec: NOTIF_IFACE_SPEC,
			implementation: impl,
			onNameLost: () => {
				// Another daemon owns org.freedesktop.Notifications -> coexistence mode
				if (dbusExportedObj) {
					dbusExportedObj.unexport();
					dbusExportedObj = null;
				}
			}
		});
	} catch {
		// ignore
	}
}

startStandaloneDaemonIfFree();

// Optional visual-testing fixture (ONLY active when SVELTE_GJS_NOTIF_DEMO=1 is explicitly set)
const DEMO_NOTIF_FIXTURE = Boolean(getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_NOTIF_DEMO'));
if (DEMO_NOTIF_FIXTURE) {
	const now = Date.now();
	liveDaemonItems = [
		{
			id: 'demo_reply_1',
			sourceId: 'demo_reply_1',
			liveNumericId: 9001,
			appName: 'Messages',
			appIcon: 'org.gnome.Chat',
			desktopEntry: 'org.gnome.Chat',
			resolvedIconName: null,
			resolvedIconFile: null,
			imagePath: null,
			imagePixbuf: null,
			summary: 'Nasser · Design Review',
			body: 'Can we ship the new Notification Center with inline replies, actions, and smooth collapsible groups today?',
			urgency: 1,
			timestamp: now - 35_000,
			timeAgo: 'now',
			actions: [
				{ id: 'mark-read', label: 'Mark as Read' },
				{ id: 'open', label: 'Open Chat' }
			],
			actionIcons: false,
			hasInlineReply: true,
			replyPlaceholder: 'Reply to Nasser…',
			repliedText: null
		}
	];
}

const historyPath = `${getHomeDir()}/.cache/dms/notification_history.json`;
const historyBox = monitorFile<NotificationItem[]>(historyPath, [], (content) => parseHistory(content));

function persistNativeNotifications() {
	try {
		const serializable = liveDaemonItems.slice(0, 60).map((n) => ({
			...n,
			imagePixbuf: null
		}));
		writeShellState('notification_history.json', serializable);
	} catch {
		// ignore
	}
}

// Restore persisted standalone shell notifications on startup (deduplicating IDs safely)
try {
	const saved = readShellState<NotificationItem[]>('notification_history.json', []);
	if (Array.isArray(saved) && saved.length > 0 && liveDaemonItems.length === 0) {
		const seenSaved = new Set<string>();
		let maxNumeric = 0;
		liveDaemonItems = saved.slice(0, 60).map((n, idx) => {
			if (typeof n.liveNumericId === 'number' && n.liveNumericId > maxNumeric) {
				maxNumeric = n.liveNumericId;
			}
			const baseId = String(n.id || `saved_${idx}`);
			let uid = baseId;
			let k = 1;
			while (seenSaved.has(uid)) {
				uid = `${baseId}#${k++}`;
			}
			seenSaved.add(uid);
			return {
				...n,
				id: uid,
				actionIcons: Boolean(n.actionIcons),
				timeAgo: relativeTime(n.timestamp || Date.now()),
				imagePixbuf: null
			};
		});
		if (maxNumeric >= nextLiveNotifId) {
			nextLiveNotifId = maxNumeric + 1;
		}
	}
} catch {
	// ignore
}

interface PopupTimerState {
	totalMs: number;
	remainingMs: number;
	startedAt: number;
	paused: boolean;
	persistent: boolean;
	timer: ReturnType<typeof setTimeout> | null;
}

let dndState = $state(false);
let quietSuppressedState = $state(false);
let dndUntilMs = $state(0);
let dndExpireTimer: ReturnType<typeof setTimeout> | null = null;
const locallyDismissed = new SvelteSet<string>();
const repliedMap = new SvelteMap<string, string>();
let activePopupsState = $state<NotificationItem[]>([]);
let popupGroupOrder = $state<string[]>([]);
const closingPopupIds = new SvelteSet<string>();
const closingPopupGroupKeys = new SvelteSet<string>();
const closingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const popupTimerStates = new Map<string, PopupTimerState>();
let popupProgressClock = $state(0);
let popupProgressInterval: ReturnType<typeof setInterval> | null = null;

const POPUP_EXIT_MS = 210;

function syncPopupProgressTicker() {
	let anyTicking = false;
	for (const st of popupTimerStates.values()) {
		if (!st.paused && !st.persistent && st.timer !== null) {
			anyTicking = true;
			break;
		}
	}
	if (anyTicking && !popupProgressInterval) {
		// Smooth ~60fps countdown bar only while popups are visible & active (0% CPU when idle!)
		popupProgressInterval = setInterval(() => {
			popupProgressClock = Date.now();
		}, 16);
	} else if (!anyTicking && popupProgressInterval) {
		clearInterval(popupProgressInterval);
		popupProgressInterval = null;
	}
}

function clearPopupTimerState(id: string) {
	const st = popupTimerStates.get(id);
	if (st?.timer) clearTimeout(st.timer);
	popupTimerStates.delete(id);
	syncPopupProgressTicker();
}

function cancelClosing(token: string) {
	const t = closingTimers.get(token);
	if (t) {
		clearTimeout(t);
		closingTimers.delete(token);
	}
}

function pruneEmptyPopupGroups() {
	const present = new Set(activePopupsState.map((p) => normApp(p.appName) || p.id));
	const next = popupGroupOrder.filter((k) => present.has(k));
	if (next.length !== popupGroupOrder.length) {
		popupGroupOrder = next;
	}
}

function finalizeRemovePopupId(id: string) {
	cancelClosing(`id:${id}`);
	closingPopupIds.delete(id);
	clearPopupTimerState(id);
	activePopupsState = activePopupsState.filter((p) => p.id !== id);
	pruneEmptyPopupGroups();
}

function finalizeRemovePopupGroup(appKey: string) {
	cancelClosing(`grp:${appKey}`);
	closingPopupGroupKeys.delete(appKey);
	const toRemove = activePopupsState.filter((p) => (normApp(p.appName) || p.id) === appKey);
	for (const p of toRemove) {
		cancelClosing(`id:${p.id}`);
		closingPopupIds.delete(p.id);
		clearPopupTimerState(p.id);
	}
	activePopupsState = activePopupsState.filter((p) => (normApp(p.appName) || p.id) !== appKey);
	pruneEmptyPopupGroups();
}

function dismissPopupById(id: string, immediate = false) {
	clearPopupTimerState(id);
	const target = activePopupsState.find((p) => p.id === id);
	if (!target) return;
	if (immediate) {
		finalizeRemovePopupId(id);
		return;
	}
	const appKey = normApp(target.appName) || target.id;
	const groupSiblings = activePopupsState.filter(
		(p) => (normApp(p.appName) || p.id) === appKey && !closingPopupIds.has(p.id)
	);
	// If this is the last item in its app group, smoothly collapse the entire group slot!
	if (groupSiblings.length <= 1) {
		dismissPopupGroupByKey(appKey, false);
		return;
	}
	if (closingPopupIds.has(id)) return;
	closingPopupIds.add(id);
	const tok = `id:${id}`;
	cancelClosing(tok);
	closingTimers.set(
		tok,
		setTimeout(() => finalizeRemovePopupId(id), POPUP_EXIT_MS)
	);
}

function dismissPopupGroupByKey(appKey: string, immediate = false) {
	const matching = activePopupsState.filter((p) => (normApp(p.appName) || p.id) === appKey);
	if (matching.length === 0) return;
	for (const p of matching) clearPopupTimerState(p.id);
	if (immediate) {
		finalizeRemovePopupGroup(appKey);
		return;
	}
	if (closingPopupGroupKeys.has(appKey)) return;
	closingPopupGroupKeys.add(appKey);
	const tok = `grp:${appKey}`;
	cancelClosing(tok);
	closingTimers.set(
		tok,
		setTimeout(() => finalizeRemovePopupGroup(appKey), POPUP_EXIT_MS)
	);
}

function startPopupCountdown(id: string, ms: number, totalMs?: number) {
	const prev = popupTimerStates.get(id);
	if (prev?.timer) clearTimeout(prev.timer);
	const total = totalMs ?? prev?.totalMs ?? ms;
	const remaining = Math.max(200, ms);
	const st: PopupTimerState = {
		totalMs: Math.max(total, remaining),
		remainingMs: remaining,
		startedAt: Date.now(),
		paused: false,
		persistent: false,
		timer: setTimeout(() => {
			popupTimerStates.delete(id);
			syncPopupProgressTicker();
			dismissPopupById(id, false);
		}, remaining)
	};
	popupTimerStates.set(id, st);
	popupProgressClock = Date.now();
	syncPopupProgressTicker();
}

function pausePopupState(id: string) {
	const st = popupTimerStates.get(id);
	if (!st || st.paused || st.persistent) return;
	if (st.timer) {
		clearTimeout(st.timer);
		st.timer = null;
	}
	const elapsed = Math.max(0, Date.now() - st.startedAt);
	st.remainingMs = Math.max(0, st.remainingMs - elapsed);
	st.paused = true;
	popupProgressClock = Date.now();
	syncPopupProgressTicker();
}

function resumePopupState(id: string) {
	const st = popupTimerStates.get(id);
	if (!st || !st.paused || st.persistent) return;
	if (!activePopupsState.some((p) => p.id === id)) {
		popupTimerStates.delete(id);
		syncPopupProgressTicker();
		return;
	}
	// Preserve exact remaining progress with a fair 1.6s grace floor on unhover
	const nextMs = Math.max(1600, st.remainingMs);
	startPopupCountdown(id, nextMs, st.totalMs);
}

function enqueuePopup(entry: NotificationItem, persistent = false) {
	const cfg = shellConfig.current.notifications;
	const muted = isAppMutedNow(entry.appName);
	const bypass = isAppDndBypassedNow(entry.appName);
	if (muted) return;
	if ((dndState || quietSuppressedState) && !bypass && entry.urgency < 2) return;

	const groupKey = normApp(entry.appName) || entry.id;
	const timeoutMs = Math.max(800, cfg.timeoutMs || 5200);
	const isPersistent = persistent || entry.urgency >= 2;

	// If this app group was mid-collapse, smoothly reopen it instead of letting it vanish
	cancelClosing(`grp:${groupKey}`);
	closingPopupGroupKeys.delete(groupKey);
	cancelClosing(`id:${entry.id}`);
	closingPopupIds.delete(entry.id);

	// Keep active popup history roomy (24) so same-app bursts stack cleanly into one deck
	const withoutDup = activePopupsState.filter((p) => p.id !== entry.id);
	activePopupsState = [entry, ...withoutDup].slice(0, 24);

	// Keep existing app stacks in-place (zero sibling jitter!); only insert brand-new app groups at top
	if (!popupGroupOrder.includes(groupKey)) {
		popupGroupOrder = [groupKey, ...popupGroupOrder];
	}

	if (isPersistent) {
		const prev = popupTimerStates.get(entry.id);
		if (prev?.timer) clearTimeout(prev.timer);
		popupTimerStates.set(entry.id, {
			totalMs: timeoutMs,
			remainingMs: timeoutMs,
			startedAt: Date.now(),
			paused: false,
			persistent: true,
			timer: null
		});
		syncPopupProgressTicker();
	} else {
		startPopupCountdown(entry.id, timeoutMs, timeoutMs);
		// Refresh older stacked items in this SAME app group (unless paused) so the stack stays cohesive
		for (const p of activePopupsState) {
			if (p.id !== entry.id && (normApp(p.appName) || p.id) === groupKey) {
				const pst = popupTimerStates.get(p.id);
				if (pst && !pst.paused && !pst.persistent) {
					startPopupCountdown(p.id, timeoutMs, timeoutMs);
				}
			}
		}
	}
}

function scheduleDndExpiry(untilMs: number) {
	if (dndExpireTimer) {
		clearTimeout(dndExpireTimer);
		dndExpireTimer = null;
	}
	if (untilMs <= 0) return;
	const delay = Math.max(1000, untilMs - Date.now());
	dndExpireTimer = setTimeout(() => {
		dndState = false;
		dndUntilMs = 0;
		dndExpireTimer = null;
	}, Math.min(delay, 2147483000));
}

if (shouldAutoOpen('notif-popup')) {
	setTimeout(() => {
		const demo: NotificationItem = {
			id: `popup_demo_${Date.now()}`,
			sourceId: 'demo',
			liveNumericId: null,
			appName: 'Messages',
			appIcon: 'mail-unread',
			desktopEntry: '',
			resolvedIconName: 'mail-unread',
			resolvedIconFile: null,
			imagePath: null,
			imagePixbuf: null,
			summary: 'Nasser sent a message',
			body: 'Shell notification popup with actions, hover-pause timer, and frosted glass.',
			urgency: 1,
			timestamp: Date.now(),
			timeAgo: 'now',
			actions: [
				{ id: 'reply', label: 'Reply' },
				{ id: 'mark-read', label: 'Mark Read' }
			],
			actionIcons: false,
			hasInlineReply: false,
			replyPlaceholder: 'Reply…',
			repliedText: null
		};
		enqueuePopup(demo, true);
	}, 450);
}

let readWatermark = $state(0);

export class NotificationsService {
	get current(): { count: number; unread: number; dnd: boolean } {
		return {
			count: this.items.length,
			unread: this.unreadCount,
			dnd: dndState
		};
	}
	get activePopups(): NotificationItem[] {
		return activePopupsState;
	}
	get activePopupGroups(): PopupGroup[] {
		const map = new Map<string, PopupGroup>();
		for (const item of activePopupsState) {
			const key = normApp(item.appName) || item.id;
			let grp = map.get(key);
			if (!grp) {
				grp = {
					key,
					appName: item.appName,
					items: [],
					latest: item,
					count: 0,
					hasCritical: false
				};
				map.set(key, grp);
			}
			grp.items.push(item);
			grp.count = grp.items.length;
			if (item.urgency >= 2) grp.hasCritical = true;
		}
		const ordered: PopupGroup[] = [];
		const added = new Set<string>();
		// Critical groups stay prioritized on top; otherwise preserve stable slot order
		for (const key of popupGroupOrder) {
			const grp = map.get(key);
			if (grp && grp.hasCritical) {
				ordered.push(grp);
				added.add(key);
			}
		}
		for (const key of popupGroupOrder) {
			const grp = map.get(key);
			if (grp && !added.has(key)) {
				ordered.push(grp);
				added.add(key);
			}
		}
		for (const [key, grp] of map) {
			if (!added.has(key)) ordered.push(grp);
		}
		return ordered;
	}
	get maxVisiblePopupGroups(): number {
		const cfgMax = shellConfig.current.notifications.maxPopups || 3;
		return Math.max(1, Math.min(cfgMax, 3));
	}
	getPopupProgress(id: string): number {
		// Subscribe to the lightweight 20Hz clock only while popups are ticking
		const now = popupProgressClock || Date.now();
		const st = popupTimerStates.get(id);
		if (!st) return 1;
		if (st.persistent) return 1;
		const rem = st.paused ? st.remainingMs : Math.max(0, st.remainingMs - Math.max(0, now - st.startedAt));
		return Math.max(0, Math.min(1, rem / Math.max(1, st.totalMs)));
	}
	get items(): NotificationItem[] {
		const combined = [...liveDaemonItems, ...historyBox.current];
		const seen = new Set<string>();
		const out: NotificationItem[] = [];
		for (const item of combined) {
			if (locallyDismissed.has(item.id) || seen.has(item.id)) continue;
			seen.add(item.id);
			const reply = repliedMap.get(item.id);
			out.push(reply ? { ...item, repliedText: reply } : item);
		}
		return out;
	}
	get groupedItems(): NotificationGroup[] {
		const map = new Map<string, NotificationGroup>();
		const order: NotificationGroup[] = [];
		for (const item of this.items) {
			const key = normApp(item.appName) || item.id;
			let grp = map.get(key);
			if (!grp) {
				grp = {
					key,
					appName: item.appName,
					resolvedIconName: item.resolvedIconName,
					resolvedIconFile: item.resolvedIconFile,
					items: [],
					latest: item,
					count: 0
				};
				map.set(key, grp);
				order.push(grp);
			}
			grp.items.push(item);
			grp.count = grp.items.length;
		}
		return order;
	}
	get unreadCount(): number {
		return Math.max(0, this.items.length - readWatermark);
	}
	get doNotDisturb(): boolean {
		return dndState;
	}
	get quietSuppressed(): boolean {
		return quietSuppressedState;
	}
	setQuietSuppressed(suppressed: boolean) {
		quietSuppressedState = Boolean(suppressed);
	}
	get dndStatusText(): string {
		if (!this.doNotDisturb) return '';
		const untilClock = formatClockUntil(dndUntilMs);
		return untilClock ? `until ${untilClock}` : 'Until I turn it off';
	}
	get privacyMode(): boolean {
		return rulesState.privacyMode || shellConfig.current.notifications.privacyMode;
	}
	togglePrivacyMode() {
		saveRules({ ...rulesState, privacyMode: !rulesState.privacyMode });
	}
	refreshDnd() {
		if (dndState && dndUntilMs > 0 && Date.now() >= dndUntilMs) {
			dndState = false;
			dndUntilMs = 0;
		}
	}
	toggleDnd() {
		dndState = !dndState;
		if (!dndState) {
			dndUntilMs = 0;
			scheduleDndExpiry(0);
		}
	}
	setDndIndefinite() {
		this.enableDndFor(0);
	}
	setDndForMinutes(minutes: number) {
		this.enableDndFor(minutes);
	}
	enableDndFor(minutes: number) {
		dndState = true;
		if (minutes <= 0) {
			dndUntilMs = 0;
			scheduleDndExpiry(0);
			return;
		}
		dndUntilMs = Date.now() + minutes * 60_000;
		scheduleDndExpiry(dndUntilMs);
	}
	enableDndUntilTomorrow() {
		dndState = true;
		const tomorrow = new Date();
		tomorrow.setDate(tomorrow.getDate() + 1);
		tomorrow.setHours(8, 0, 0, 0);
		dndUntilMs = tomorrow.getTime();
		scheduleDndExpiry(dndUntilMs);
	}
	disableDnd() {
		dndState = false;
		dndUntilMs = 0;
		scheduleDndExpiry(0);
	}
	pausePopupTimer(id: string) {
		pausePopupState(id);
	}
	resumePopupTimer(id: string) {
		resumePopupState(id);
	}
	pausePopupGroup(appName: string) {
		const key = normApp(appName);
		for (const p of activePopupsState) {
			if ((normApp(p.appName) || p.id) === key) {
				pausePopupState(p.id);
			}
		}
	}
	resumePopupGroup(appName: string) {
		const key = normApp(appName);
		for (const p of activePopupsState) {
			if ((normApp(p.appName) || p.id) === key) {
				resumePopupState(p.id);
			}
		}
	}
	isPopupClosing(id: string): boolean {
		return closingPopupIds.has(id);
	}
	isPopupGroupClosing(key: string): boolean {
		return closingPopupGroupKeys.has(key);
	}
	dismissPopup(id: string, immediate = false) {
		dismissPopupById(id, immediate);
	}
	dismissPopupGroup(appName: string, immediate = false) {
		dismissPopupGroupByKey(normApp(appName), immediate);
	}
	dismissOverflowPopups(visibleKeys: string[]) {
		const keep = new Set(visibleKeys);
		const toRemove = activePopupsState.filter((p) => !keep.has(normApp(p.appName) || p.id));
		for (const p of toRemove) {
			cancelClosing(`id:${p.id}`);
			closingPopupIds.delete(p.id);
			clearPopupTimerState(p.id);
		}
		activePopupsState = activePopupsState.filter((p) => keep.has(normApp(p.appName) || p.id));
		pruneEmptyPopupGroups();
	}
	dismissAllPopups() {
		for (const t of closingTimers.values()) clearTimeout(t);
		closingTimers.clear();
		closingPopupIds.clear();
		closingPopupGroupKeys.clear();
		for (const st of popupTimerStates.values()) {
			if (st.timer) clearTimeout(st.timer);
		}
		popupTimerStates.clear();
		activePopupsState = [];
		popupGroupOrder = [];
		syncPopupProgressTicker();
	}
	pushDemoPopup(summary: string, body: string, inlineReply = false, placeholder = 'Write a reply…') {
		const id = `live_ipc_${BOOT_NONCE}_${nextLiveNotifId++}`;
		const entry: NotificationItem = {
			id,
			sourceId: id,
			liveNumericId: null,
			appName: inlineReply ? 'Messages' : 'Shell',
			appIcon: 'notifications',
			desktopEntry: '',
			resolvedIconName: 'notifications',
			resolvedIconFile: null,
			imagePath: null,
			imagePixbuf: null,
			summary,
			body,
			urgency: 1,
			timestamp: Date.now(),
			timeAgo: 'now',
			actions: [{ id: 'ok', label: 'Dismiss' }],
			actionIcons: false,
			hasInlineReply: inlineReply,
			replyPlaceholder: placeholder,
			repliedText: null
		};
		liveDaemonItems = [entry, ...liveDaemonItems].slice(0, 60);
		enqueuePopup(entry);
	}
	invokeAction(item: NotificationItem, actionId: string) {
		if (item.liveNumericId !== null && dbusExportedObj) {
			try {
				dbusExportedObj.emitSignal('ActionInvoked', '(us)', [item.liveNumericId, actionId]);
			} catch {
				// ignore
			}
		}
		this.dismiss(item);
	}
	sendReply(item: NotificationItem, text: string) {
		const trimmed = text.trim();
		if (!trimmed) return;
		repliedMap.set(item.id, trimmed);
		if (item.liveNumericId !== null && dbusExportedObj) {
			try {
				dbusExportedObj.emitSignal('NotificationReplied', '(us)', [item.liveNumericId, trimmed]);
				dbusExportedObj.emitSignal('ActionInvoked', '(us)', [item.liveNumericId, 'inline-reply']);
			} catch {
				// ignore
			}
		}
	}
	dismissById(id: string) {
		dismissPopupById(id);
		const found = this.items.find((i) => i.id === id || i.sourceId === id);
		if (found) this.dismiss(found);
	}
	dismiss(item: NotificationItem) {
		dismissPopupById(item.id);
		if (item.liveNumericId !== null) {
			liveDaemonItems = liveDaemonItems.filter((n) => n.id !== item.id);
			persistNativeNotifications();
			if (dbusExportedObj) {
				try {
					dbusExportedObj.emitSignal('NotificationClosed', '(uu)', [item.liveNumericId, 2]);
				} catch {
					// ignore
				}
			}
			return;
		}
		locallyDismissed.add(item.id);
	}
	clearApp(appName: string) {
		const target = normApp(appName);
		liveDaemonItems = liveDaemonItems.filter((n) => normApp(n.appName) !== target);
		persistNativeNotifications();
		activePopupsState = activePopupsState.filter((n) => normApp(n.appName) !== target);
		for (const item of historyBox.current) {
			if (normApp(item.appName) === target) locallyDismissed.add(item.id);
		}
	}
	isAppMuted(appName: string): boolean {
		return isAppMutedNow(appName);
	}
	muteRemainingText(appName: string): string {
		const key = normApp(appName);
		const exp = rulesState.mutedApps[key];
		if (!exp || exp <= 0) return '';
		return formatRemainingMs(exp);
	}
	isAppDndBypassed(appName: string): boolean {
		return isAppDndBypassedNow(appName);
	}
	toggleAppDndBypass(appName: string) {
		const key = normApp(appName);
		if (!key) return;
		const exists = rulesState.dndBypassApps.includes(key);
		const dndBypassApps = exists
			? rulesState.dndBypassApps.filter((a) => a !== key)
			: [...rulesState.dndBypassApps, key];
		saveRules({ ...rulesState, dndBypassApps });
	}
	muteApp(appName: string, durationMinutes?: number) {
		const key = normApp(appName);
		if (!key) return;
		const exp = durationMinutes && durationMinutes > 0 ? Date.now() + durationMinutes * 60_000 : 0;
		saveRules({ ...rulesState, mutedApps: { ...rulesState.mutedApps, [key]: exp } });
	}
	unmuteApp(appName: string) {
		const key = normApp(appName);
		if (!key) return;
		const next = { ...rulesState.mutedApps };
		delete next[key];
		saveRules({ ...rulesState, mutedApps: next });
	}
	markAllRead() {
		readWatermark = this.items.length;
	}
	clearAll() {
		liveDaemonItems = [];
		persistNativeNotifications();
		this.dismissAllPopups();
		for (const item of historyBox.current) locallyDismissed.add(item.id);
		readWatermark = 0;
	}
	get defaultTimeoutMs(): number {
		return Math.max(500, shellConfig.current.notifications.timeoutMs || 5000);
	}
	get maxPopups(): number {
		return Math.max(1, shellConfig.current.notifications.maxPopups || 4);
	}
	get mutedAppEntries(): Array<{ app: string; remaining: string; fromConfig: boolean }> {
		const out: Array<{ app: string; remaining: string; fromConfig: boolean }> = [];
		const seen = new Set<string>();
		for (const app of shellConfig.current.notifications.mutedApps) {
			const k = normApp(app);
			if (!k || seen.has(k)) continue;
			seen.add(k);
			out.push({ app, remaining: 'config.kdl', fromConfig: true });
		}
		const now = Date.now();
		for (const [k, exp] of Object.entries(rulesState.mutedApps)) {
			if (!k || seen.has(k)) continue;
			if (exp !== 0 && exp <= now) continue;
			seen.add(k);
			out.push({
				app: k,
				remaining: exp === 0 ? 'Indefinite' : formatRemainingMs(exp),
				fromConfig: false
			});
		}
		return out;
	}
	get dndBypassAppEntries(): Array<{ app: string; fromConfig: boolean }> {
		const out: Array<{ app: string; fromConfig: boolean }> = [];
		const seen = new Set<string>();
		for (const app of shellConfig.current.notifications.dndBypassApps) {
			const k = normApp(app);
			if (!k || seen.has(k)) continue;
			seen.add(k);
			out.push({ app, fromConfig: true });
		}
		for (const k of rulesState.dndBypassApps) {
			if (!k || seen.has(k)) continue;
			seen.add(k);
			out.push({ app: k, fromConfig: false });
		}
		return out;
	}
	openSettings() {
		// Handled inline via the Notification Center Rules subpage
	}
}

export const notifications = new NotificationsService();
