import type { FocusModeId, NotificationsContract } from '#modules/notifications-daemon/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface FocusModeModuleConfig {
	defaultMode?: FocusModeId;
	showPillWhenOff?: boolean;
}

export interface FocusModeProfileDef {
	readonly id: FocusModeId;
	readonly label: string;
	readonly shortLabel: string;
	readonly icon: string;
	readonly description: string;
	readonly enablesDnd: boolean;
	readonly masksContent?: boolean;
}

export const FOCUS_MODES: readonly FocusModeProfileDef[] = Object.freeze([
	{
		id: 'none',
		label: 'Off',
		shortLabel: 'Off',
		icon: 'notifications',
		description: 'Standard notification delivery',
		enablesDnd: false
	},
	{
		id: 'dnd',
		label: 'Do Not Disturb',
		shortLabel: 'DND',
		icon: 'do_not_disturb_on',
		description: 'Silence popups except critical & bypass apps',
		enablesDnd: true
	},
	{
		id: 'work',
		label: 'Work',
		shortLabel: 'Work',
		icon: 'work',
		description: 'Deep work focus — allow work & calendar alerts',
		enablesDnd: true
	},
	{
		id: 'gaming',
		label: 'Gaming',
		shortLabel: 'Gaming',
		icon: 'sports_esports',
		description: 'Suppress overlays and popups during play',
		enablesDnd: true
	},
	{
		id: 'presentation',
		label: 'Presentation',
		shortLabel: 'Present',
		icon: 'present_to_all',
		description: 'Silence popups & mask private notification bodies',
		enablesDnd: true,
		masksContent: true
	},
	{
		id: 'sleep',
		label: 'Sleep',
		shortLabel: 'Sleep',
		icon: 'bedtime',
		description: 'Quiet overnight schedule until morning',
		enablesDnd: true
	}
]);

export type FocusDurationPresetId = 'indefinite' | '30m' | '1h' | '2h' | 'tomorrow';

export interface FocusDurationPreset {
	readonly id: FocusDurationPresetId;
	readonly label: string;
	readonly shortLabel: string;
}

export const FOCUS_DURATION_PRESETS: readonly FocusDurationPreset[] = Object.freeze([
	{ id: 'indefinite', label: 'Until turned off', shortLabel: 'Manual' },
	{ id: '30m', label: 'For 30 minutes', shortLabel: '30m' },
	{ id: '1h', label: 'For 1 hour', shortLabel: '1h' },
	{ id: '2h', label: 'For 2 hours', shortLabel: '2h' },
	{ id: 'tomorrow', label: 'Until tomorrow (8:00 AM)', shortLabel: 'Tomorrow' }
]);

let activeCtx: ModuleContext<FocusModeModuleConfig> | null = null;

/** Returns the active module context while focus-mode is started. */
export function getFocusModeContext(): ModuleContext<FocusModeModuleConfig> | null {
	return activeCtx;
}

/** Resolves metadata for a given Focus Mode ID (supports custom KDL mode names cleanly). */
export function getFocusModeDef(id: FocusModeId | null | undefined): FocusModeProfileDef {
	const key = id || 'none';
	const found = FOCUS_MODES.find((m) => m.id === key);
	if (found) return found;
	const label = key.charAt(0).toUpperCase() + key.slice(1);
	return {
		id: key,
		label,
		shortLabel: label.slice(0, 8),
		icon: 'do_not_disturb_on',
		description: `Custom focus profile (${key})`,
		enablesDnd: true
	};
}

/** Computes milliseconds for a timed preset (`undefined` for indefinite). */
export function resolveFocusDurationMs(preset: FocusDurationPresetId | string | undefined): number | undefined {
	if (!preset || preset === 'indefinite' || preset === 'manual') return undefined;
	if (preset === '30m') return 30 * 60_000;
	if (preset === '1h') return 60 * 60_000;
	if (preset === '2h') return 120 * 60_000;
	if (preset === 'tomorrow') {
		const now = new Date();
		const target = new Date(now);
		target.setDate(now.getDate() + 1);
		target.setHours(8, 0, 0, 0);
		return Math.max(60_000, target.getTime() - now.getTime());
	}
	const minsMatch = preset.match(/^(\d+)m$/i);
	if (minsMatch) return Math.max(60_000, Number(minsMatch[1]) * 60_000);
	const hrsMatch = preset.match(/^(\d+)h$/i);
	if (hrsMatch) return Math.max(60_000, Number(hrsMatch[1]) * 3_600_000);
	return undefined;
}

/** Formats remaining focus duration cleanly (`42m`, `1h 20m`, `Until 08:00`). */
export function formatFocusRemaining(untilMs: number | null | undefined, nowMs = Date.now()): string {
	if (!untilMs || untilMs <= nowMs) return '';
	const diffMin = Math.max(1, Math.ceil((untilMs - nowMs) / 60_000));
	if (diffMin < 60) return `${diffMin}m left`;
	const hrs = Math.floor(diffMin / 60);
	const rem = diffMin % 60;
	if (hrs < 6) return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
	const dt = new Date(untilMs);
	const hh = String(dt.getHours()).padStart(2, '0');
	const mm = String(dt.getMinutes()).padStart(2, '0');
	return `Until ${hh}:${mm}`;
}

/** Activates a Focus Mode on `NotificationsContract` with optional timed preset and emits host event. */
export async function applyFocusMode(
	notifications: NotificationsContract,
	mode: FocusModeId,
	preset: FocusDurationPresetId | string = 'indefinite',
	ctx?: ModuleContext<FocusModeModuleConfig> | null
): Promise<void> {
	const def = getFocusModeDef(mode);
	const durationMs = def.enablesDnd ? resolveFocusDurationMs(preset) : undefined;

	await notifications.setFocusMode?.(mode);
	if (mode === 'none') {
		await notifications.setDnd(false);
		await notifications.setPrivacyMask?.(false);
	} else {
		await notifications.setDnd(def.enablesDnd, durationMs);
		if (def.masksContent) {
			await notifications.setPrivacyMask?.(true);
		}
	}

	(ctx ?? activeCtx)?.emit('focus-mode:changed', {
		mode,
		dnd: notifications.dnd,
		dndUntilMs: notifications.dndUntilMs
	});
}

export const focusModeModule: ModuleBehavior<FocusModeModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./FocusModePill.svelte').then((m) => m.default),
		tile: () => import('./FocusModeTile.svelte').then((m) => m.default),
		panel: () => import('./FocusModePanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const notifications = ctx.use<NotificationsContract>('notifications');
		return {
			status: () => ({
				mode: notifications.focusMode,
				dnd: notifications.dnd,
				dndUntilMs: notifications.dndUntilMs,
				privacyMask: notifications.privacyMask
			}),
			set: async (mode: string, preset?: string) => {
				const targetMode = (mode || 'dnd') as FocusModeId;
				await applyFocusMode(notifications, targetMode, preset ?? 'indefinite', ctx);
				return {
					mode: notifications.focusMode,
					dnd: notifications.dnd,
					dndUntilMs: notifications.dndUntilMs
				};
			},
			off: async () => {
				await applyFocusMode(notifications, 'none', 'indefinite', ctx);
				return { mode: 'none', dnd: false };
			},
			toggle: async () => {
				const active = notifications.focusMode !== 'none' || notifications.dnd;
				const next: FocusModeId = active ? 'none' : (ctx.config.defaultMode ?? 'dnd');
				await applyFocusMode(notifications, next, 'indefinite', ctx);
				return { mode: notifications.focusMode, dnd: notifications.dnd };
			}
		};
	}
};

export default focusModeModule;
