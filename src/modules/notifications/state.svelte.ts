/**
 * Module-local reactive state & pure helpers for the standalone `notifications` module.
 * Consumes ONLY `#host`, `#sys/*`, `#ui`, and pure provider types — ZERO cross-module or provider runtime imports.
 */

import type { ModuleContext } from '#host';
import { icons } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import { getSharedWmBusClient } from '#ui';
import type { CompositorContract } from './deps.types.ts';
import type { InputModeContract } from './deps.types.ts';
import type {
	FocusModeId,
	NotificationEntry,
	NotificationsContract
} from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';

/** Optional runtime helper methods a `NotificationsContract` provider may expose. */
export interface PopupDeadlineInfo {
	readonly expiresAtMs: number | null;
	readonly durationMs: number;
	readonly pausedRemainingMs: number | null;
}

export interface NotificationsProviderExtras {
	pausePopup?(id: string): void;
	resumePopup?(id: string): void;
	getPopupDeadline?(id: string): Readonly<PopupDeadlineInfo> | null;
	getProgressValue?(id: string): number | null;
	markRead?(id?: string): void;
}

export type NotificationsHandle = NotificationsContract & NotificationsProviderExtras;

export interface NotificationGroup {
	readonly key: string;
	readonly appName: string;
	readonly items: NotificationEntry[];
	readonly latest: NotificationEntry;
	readonly count: number;
	readonly hasCritical: boolean;
}

export interface FocusModeMeta {
	readonly id: FocusModeId;
	readonly label: string;
	readonly shortLabel: string;
	readonly icon: string;
	readonly description: string;
}

export const FOCUS_MODES: readonly FocusModeMeta[] = [
	{
		id: 'none',
		label: 'Standard',
		shortLabel: 'Off',
		icon: 'notifications',
		description: 'Deliver all notifications normally'
	},
	{
		id: 'dnd',
		label: 'Do Not Disturb',
		shortLabel: 'DND',
		icon: 'do_not_disturb_on',
		description: 'Silence popups except urgent & bypass apps'
	},
	{
		id: 'work',
		label: 'Work',
		shortLabel: 'Work',
		icon: 'work',
		description: 'Allow calendar, mail, and team chat only'
	},
	{
		id: 'gaming',
		label: 'Gaming',
		shortLabel: 'Game',
		icon: 'sports_esports',
		description: 'Hide popups while gaming'
	},
	{
		id: 'presentation',
		label: 'Presentation',
		shortLabel: 'Present',
		icon: 'notifications_paused',
		description: 'Suppress popups and mask sensitive content'
	},
	{
		id: 'sleep',
		label: 'Sleep',
		shortLabel: 'Sleep',
		icon: 'bedtime',
		description: 'Quiet overnight except alarms & clocks'
	}
];

export function getFocusModeMeta(id: FocusModeId): FocusModeMeta {
	return (
		FOCUS_MODES.find((m) => m.id === id) ?? {
			id,
			label: id.charAt(0).toUpperCase() + id.slice(1),
			shortLabel: id.slice(0, 6),
			icon: 'do_not_disturb_on',
			description: `Custom focus mode (${id})`
		}
	);
}

export function normAppKey(appName: string): string {
	return (appName || '').trim().toLowerCase();
}

const iconFileCache = new Map<string, string | null>();
const MAX_ICON_FILE_CACHE = 128;

export function resolveNotificationIconFile(item: NotificationEntry): string | null {
	const raw = (item.appIcon || '').trim();
	if (!raw) return null;
	const clean = raw.startsWith('file://') ? raw.slice(7) : raw;
	if (!clean.startsWith('/')) return null;

	const cached = iconFileCache.get(clean);
	if (cached !== undefined) {
		iconFileCache.delete(clean);
		iconFileCache.set(clean, cached);
		return cached;
	}

	const resolved = existsSync(clean) ? clean : null;
	if (iconFileCache.size >= MAX_ICON_FILE_CACHE) {
		const oldest = iconFileCache.keys().next().value;
		if (oldest !== undefined) iconFileCache.delete(oldest);
	}
	iconFileCache.set(clean, resolved);
	return resolved;
}

const iconNameCache = new Map<string, string | null>();
const MAX_ICON_NAME_CACHE = 128;

export function resolveNotificationIconName(item: NotificationEntry): string | null {
	const raw = (item.appIcon || item.desktopEntry || '').trim();
	if (!raw || raw.startsWith('/') || raw.startsWith('file://')) return null;

	const cached = iconNameCache.get(raw);
	if (cached !== undefined) {
		iconNameCache.delete(raw);
		iconNameCache.set(raw, cached);
		return cached;
	}

	const resolved = icons.exists(raw) ? raw : null;

	if (iconNameCache.size >= MAX_ICON_NAME_CACHE) {
		const oldest = iconNameCache.keys().next().value;
		if (oldest !== undefined) iconNameCache.delete(oldest);
	}
	iconNameCache.set(raw, resolved);
	return resolved;
}

export function groupNotifications(items: readonly NotificationEntry[]): NotificationGroup[] {
	const byKey = new Map<string, NotificationEntry[]>();
	const order: string[] = [];

	for (const item of items) {
		const key = normAppKey(item.appName || item.desktopEntry || 'system') || 'system';
		let bucket = byKey.get(key);
		if (!bucket) {
			bucket = [];
			byKey.set(key, bucket);
			order.push(key);
		}
		bucket.push(item);
	}

	return order.map((key) => {
		const groupItems = byKey.get(key)!;
		const latest = groupItems[0];
		return {
			key,
			appName: latest.appName || 'System',
			items: groupItems,
			latest,
			count: groupItems.length,
			hasCritical: groupItems.some((n) => n.urgency >= 2)
		};
	});
}

export interface NotificationDayBucket {
	readonly id: 'today' | 'earlier';
	readonly label: string;
	readonly groups: NotificationGroup[];
}

/** Splits notification groups into `Today` and `Earlier` sections when spanning multiple days. */
export function splitNotificationDayBuckets(
	groups: readonly NotificationGroup[],
	nowMs = Date.now()
): NotificationDayBucket[] {
	if (groups.length === 0) return [];
	const startOfToday = new Date(nowMs);
	startOfToday.setHours(0, 0, 0, 0);
	const cutoffMs = startOfToday.getTime();

	const today: NotificationGroup[] = [];
	const earlier: NotificationGroup[] = [];
	for (const g of groups) {
		if (g.latest.timestampMs >= cutoffMs) today.push(g);
		else earlier.push(g);
	}
	if (earlier.length === 0) {
		return [{ id: 'today', label: '', groups: today }];
	}
	const buckets: NotificationDayBucket[] = [];
	if (today.length > 0) buckets.push({ id: 'today', label: 'Today', groups: today });
	buckets.push({ id: 'earlier', label: 'Earlier', groups: earlier });
	return buckets;
}

export function extractProgressValue(
	provider: NotificationsHandle | null | undefined,
	item: NotificationEntry
): number | null {
	if (provider && typeof provider.getProgressValue === 'function') {
		const v = provider.getProgressValue(item.id);
		if (typeof v === 'number' && Number.isFinite(v)) {
			return Math.max(0, Math.min(100, Math.round(v)));
		}
	}
	const raw = (item as unknown as { progressValue?: unknown }).progressValue;
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(0, Math.min(100, Math.round(raw)));
	}
	return null;
}

export function resolveNotificationGlyph(appName: string, summary = ''): string | null {
	const hay = `${appName} ${summary}`.toLowerCase();
	if (/\b(mail|thunderbird|geary|gmail|outlook|inbox)\b/.test(hay)) return 'mail';
	if (/\b(slack|discord|telegram|signal|element|matrix|chat|message|whatsapp)\b/.test(hay)) {
		return 'chat';
	}
	if (/\b(calendar|meeting|event|reminder)\b/.test(hay)) return 'calendar_today';
	if (/\b(alarm|timer|clock|stopwatch)\b/.test(hay)) return 'alarm';
	if (/\b(battery|power|charger|upower)\b/.test(hay)) return 'battery_alert';
	if (/\b(wifi|network|vpn|ethernet|nm-applet)\b/.test(hay)) return 'wifi';
	if (/\b(bluetooth|bluez|headphone|earbud)\b/.test(hay)) return 'bluetooth';
	if (/\b(screenshot|capture|record|grim|satty)\b/.test(hay)) return 'photo_camera';
	if (/\b(update|dnf|pacman|apt|flatpak|software)\b/.test(hay)) return 'system_update';
	if (/\b(music|spotify|vlc|mpv|media|player)\b/.test(hay)) return 'music_note';
	if (/\b(download|transfer|copy|file|nautilus)\b/.test(hay)) return 'download';
	if (/\b(security|polkit|auth|gpg|ssh)\b/.test(hay)) return 'shield_lock';
	return null;
}

export function formatTimeAgo(timestampMs: number, nowMs = Date.now()): string {
	const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
	if (diffSec < 45) return 'now';
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h`;
	const days = Math.floor(hrs / 24);
	return `${days}d`;
}

export function formatRemainingMs(untilMs: number | null, nowMs = Date.now()): string {
	if (!untilMs || untilMs <= nowMs) return '';
	const remMin = Math.max(1, Math.ceil((untilMs - nowMs) / 60_000));
	if (remMin < 60) return `${remMin}m left`;
	const h = Math.floor(remMin / 60);
	const m = remMin % 60;
	return m > 0 ? `${h}h ${m}m left` : `${h}h left`;
}

export function msUntilTomorrowMorning(hour = 8): number {
	const now = new Date();
	const target = new Date(now);
	target.setDate(now.getDate() + 1);
	target.setHours(hour, 0, 0, 0);
	return Math.max(60_000, target.getTime() - now.getTime());
}

export const SNOOZE_PRESETS: ReadonlyArray<{ id: string; label: string; getMs: () => number }> = [
	{ id: '15m', label: '15 minutes', getMs: () => 15 * 60_000 },
	{ id: '1h', label: '1 hour', getMs: () => 60 * 60_000 },
	{ id: 'tomorrow', label: 'Tomorrow (8:00 AM)', getMs: () => msUntilTomorrowMorning(8) }
];

export interface PopoverController {
	open: () => void;
	close: () => void;
	toggle: () => void;
	isOpen: () => boolean;
}

const UNDO_TOAST_DURATION_MS = 8000;

class NotificationsModuleStore {
	ctx = $state.raw<ModuleContext | null>(null);
	standaloneCenterOpen = $state(false);
	undoVisible = $state(false);
	undoClearedCount = $state(0);
	undoSeq = $state(0);

	#pillController: PopoverController | null = null;
	#undoTimer: ReturnType<typeof setTimeout> | null = null;

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		return () => {
			this.#clearUndoTimer();
			this.undoVisible = false;
			this.undoClearedCount = 0;
			this.standaloneCenterOpen = false;
			this.#pillController = null;
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	registerPillController(ctrl: PopoverController): () => void {
		this.#pillController = ctrl;
		return () => {
			if (this.#pillController === ctrl) {
				this.#pillController = null;
			}
		};
	}

	getNotifications(explicitCtx?: ModuleContext): NotificationsHandle | null {
		const activeCtx = explicitCtx ?? this.ctx;
		if (!activeCtx) return null;
		try {
			return activeCtx.use<NotificationsHandle>('notifications');
		} catch {
			return activeCtx.useOptional<NotificationsHandle>('notifications') ?? null;
		}
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return getSharedWmBusClient(explicitCtx ?? this.ctx) as unknown as CompositorContract | undefined;
	}

	getSession(explicitCtx?: ModuleContext): SessionContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<SessionContract>('session');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	get hasExternalController(): boolean {
		return this.#pillController !== null;
	}

	toggleCenter(): boolean {
		if (this.#pillController) {
			this.#pillController.toggle();
			return this.#pillController.isOpen();
		}
		this.standaloneCenterOpen = !this.standaloneCenterOpen;
		return this.standaloneCenterOpen;
	}

	openCenter(): void {
		if (this.#pillController) {
			this.#pillController.open();
		} else {
			this.standaloneCenterOpen = true;
		}
	}

	closeCenter(): void {
		if (this.#pillController) {
			this.#pillController.close();
		}
		this.standaloneCenterOpen = false;
	}

	#clearUndoTimer(): void {
		if (this.#undoTimer !== null) {
			clearTimeout(this.#undoTimer);
			this.#undoTimer = null;
		}
	}

	async clearAllWithUndo(explicitCtx?: ModuleContext): Promise<void> {
		const notifs = this.getNotifications(explicitCtx);
		if (!notifs) return;
		const count = notifs.items.length;
		if (count <= 0) return;

		await notifs.clearAll();
		this.#clearUndoTimer();
		this.undoClearedCount = count;
		this.undoSeq += 1;
		this.undoVisible = true;
		this.#undoTimer = setTimeout(() => {
			this.#undoTimer = null;
			this.undoVisible = false;
			this.undoClearedCount = 0;
		}, UNDO_TOAST_DURATION_MS);
	}

	async undoClearAll(explicitCtx?: ModuleContext): Promise<void> {
		const notifs = this.getNotifications(explicitCtx);
		this.#clearUndoTimer();
		this.undoVisible = false;
		this.undoClearedCount = 0;
		if (!notifs) return;
		await notifs.undoClearAll?.();
	}

	dismissUndoBanner(): void {
		this.#clearUndoTimer();
		this.undoVisible = false;
		this.undoClearedCount = 0;
	}
}

export const notifStore = new NotificationsModuleStore();
