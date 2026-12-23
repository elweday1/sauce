import type { FocusModeId, NotificationsContract } from './deps.types.ts';
import { createModuleSlot, type ModuleBehavior, type ModuleContext } from '#host';
import { compileStyleRules, useModuleConfig, type ModuleConfigHandle } from '#ui';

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
	{ id: 'none', label: 'Off', shortLabel: 'Off', icon: 'notifications', description: 'Standard notification delivery', enablesDnd: false },
	{ id: 'dnd', label: 'Do Not Disturb', shortLabel: 'DND', icon: 'do_not_disturb_on', description: 'Silence popups except critical & bypass apps', enablesDnd: true },
	{ id: 'work', label: 'Work', shortLabel: 'Work', icon: 'work', description: 'Deep work focus — allow work & calendar alerts', enablesDnd: true },
	{ id: 'gaming', label: 'Gaming', shortLabel: 'Gaming', icon: 'sports_esports', description: 'Suppress overlays and popups during play', enablesDnd: true },
	{ id: 'presentation', label: 'Presentation', shortLabel: 'Present', icon: 'present_to_all', description: 'Silence popups & mask private notification bodies', enablesDnd: true, masksContent: true },
	{ id: 'sleep', label: 'Sleep', shortLabel: 'Sleep', icon: 'bedtime', description: 'Quiet overnight schedule until morning', enablesDnd: true }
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

const slot = createModuleSlot<FocusModeModuleConfig>();
export const getFocusModeContext = slot.get;
let cfg: ModuleConfigHandle<{ defaultMode: FocusModeId }> | null = null;

export function getFocusModeDef(id: FocusModeId | null | undefined): FocusModeProfileDef {
	const key = String(id ?? '').trim() || 'none';
	const found = FOCUS_MODES.find((m) => m.id === key);
	if (found) return found;
	const label = key.charAt(0).toUpperCase() + key.slice(1);
	return { id: key, label, shortLabel: label.slice(0, 8), icon: 'do_not_disturb_on', description: `Custom focus profile (${key})`, enablesDnd: true };
}

export function resolveFocusDurationMs(
	preset: FocusDurationPresetId | string | undefined,
	nowMs = Date.now()
): number | undefined {
	if (!preset || preset === 'indefinite' || preset === 'manual') return undefined;
	if (preset === 'tomorrow') {
		const target = new Date(nowMs);
		target.setDate(target.getDate() + 1);
		target.setHours(8, 0, 0, 0);
		return Math.max(60_000, target.getTime() - nowMs);
	}
	const m = preset.match(/^(\d+)(m|h)$/i);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.max(60_000, n * (m[2]!.toLowerCase() === 'h' ? 3_600_000 : 60_000));
}

export function formatFocusRemaining(untilMs: number | null | undefined, nowMs = Date.now()): string {
	if (!untilMs || untilMs <= nowMs) return '';
	const diffMin = Math.max(1, Math.ceil((untilMs - nowMs) / 60_000));
	if (diffMin < 60) return `${diffMin}m left`;
	const hrs = Math.floor(diffMin / 60);
	const rem = diffMin % 60;
	if (hrs < 6) return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
	const dt = new Date(untilMs);
	return `Until ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

export async function applyFocusMode(
	notifications: NotificationsContract,
	mode: FocusModeId,
	preset: FocusDurationPresetId | string = 'indefinite',
	ctx?: ModuleContext<FocusModeModuleConfig> | null
): Promise<void> {
	const def = getFocusModeDef((String(mode ?? '').trim() || 'none') as FocusModeId);
	const durationMs = def.enablesDnd ? resolveFocusDurationMs(preset) : undefined;
	await notifications.setFocusMode?.(def.id);
	if (def.id === 'none') {
		await notifications.setDnd(false);
		await notifications.setPrivacyMask?.(false);
	} else {
		await notifications.setDnd(def.enablesDnd, durationMs);
		if (def.masksContent && !notifications.privacyMask) await notifications.setPrivacyMask?.(true);
	}
	(ctx ?? slot.get())?.emit('focus-mode:changed', {
		mode: def.id,
		dnd: notifications.dnd,
		dndUntilMs: notifications.dndUntilMs
	});
}

export const focusModeModule: ModuleBehavior<FocusModeModuleConfig> = {
	start(ctx) {
		slot.bind(ctx);
		cfg = useModuleConfig(ctx, { defaultMode: 'dnd' as FocusModeId });
		return () => {
			cfg = null;
		};
	},
	surfaces: {
		pill: () => import('./FocusModePill.svelte').then((m) => m.default),
		tile: () => import('./FocusModeTile.svelte').then((m) => m.default),
		panel: () => import('./FocusModePanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	ipc(ctx) {
		const getNotifications = () => ctx.use<NotificationsContract>('notifications');
		return {
			status: () => {
				const n = getNotifications();
				return { mode: n.focusMode, dnd: n.dnd, dndUntilMs: n.dndUntilMs, privacyMask: n.privacyMask };
			},
			set: async (mode: string, preset?: string) => {
				const n = getNotifications();
				await applyFocusMode(n, (String(mode ?? '').trim() || 'dnd') as FocusModeId, preset ?? 'indefinite', ctx);
				return { mode: n.focusMode, dnd: n.dnd, dndUntilMs: n.dndUntilMs };
			},
			off: async () => {
				await applyFocusMode(getNotifications(), 'none', 'indefinite', ctx);
				return { mode: 'none', dnd: false };
			},
			toggle: async () => {
				const n = getNotifications();
				const active = n.focusMode !== 'none' || n.dnd;
				const next: FocusModeId = active ? 'none' : (cfg?.get('defaultMode') ?? ctx.config.defaultMode ?? 'dnd');
				await applyFocusMode(n, next, 'indefinite', ctx);
				return { mode: n.focusMode, dnd: n.dnd };
			}
		};
	}
};

export default focusModeModule;
