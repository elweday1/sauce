/**
 * Standalone Notifications Module (`src/modules/notifications/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Works 100% standalone with ONLY the `'notifications'` provider (zero compositor, zero bar,
 * zero session provider required!).
 */

import { getGI } from '#gtk';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import type { FocusModeId, NotificationsContract } from '#modules/notifications-daemon/types';
import { notifStore } from './state.svelte.ts';

export const notificationsModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./NotificationsOverlay.svelte'),
		pill: () => import('./NotificationsPill.svelte'),
		panel: () => import('./NotificationsPanel.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'notifications',
		page: 'workspace/notifications',
		groups: [
			{
				id: 'notifications-popups',
				page: 'workspace/notifications',
				title: 'Notification Popups & Privacy',
				order: 10,
				fields: [
					owned.slider('timeoutMs', 5000, {
						label: 'Popup Timeout',
						description: 'Default duration before notification popups automatically dismiss',
						icon: 'timer',
						min: 1500,
						max: 15000,
						step: 500,
						unit: 'ms',
						keywords: ['notifications', 'timeout', 'duration', 'popup', 'dismiss']
					}),
					owned.slider('maxPopups', 3, {
						label: 'Maximum Popups',
						description: 'Maximum number of simultaneous notification popups shown on screen',
						icon: 'layers',
						min: 1,
						max: 8,
						step: 1,
						keywords: ['notifications', 'max', 'popups', 'limit', 'stack']
					}),
					owned.toggle('privacyMode', false, {
						label: 'Privacy Mode',
						description: 'Hide sensitive notification body text on popups and lock screen',
						icon: 'visibility_off',
						keywords: ['notifications', 'privacy', 'mask', 'sensitive', 'hide']
					}),
					owned.toggle('visualFlash', false, {
						label: 'Visual Notification Flash',
						description: 'Flash the screen edge when urgent notifications arrive',
						icon: 'flash_on',
						keywords: ['notifications', 'flash', 'visual', 'alert', 'hearing', 'accessibility'],
						alsoIn: ['accessibility/vision']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		const unbind = notifStore.bindContext(ctx);
		const unsubToggle = ctx.on('notifications:toggle', () => {
			notifStore.toggleCenter();
		});
		const unsubOpen = ctx.on('notifications:open', () => {
			notifStore.openCenter();
		});
		const unsubClose = ctx.on('notifications:close', () => {
			notifStore.closeCenter();
		});
		const unsubCloseAll = ctx.on('surface:close-all', () => {
			notifStore.closeCenter();
		});
		const unsubFullscreen = ctx.on('fullscreen', (payload: unknown) => {
			const active = Boolean(
				payload && typeof payload === 'object'
					? ((payload as { active?: unknown; fullscreen?: unknown }).active ??
						(payload as { fullscreen?: unknown }).fullscreen)
					: payload
			);
			ctx.emit('notifications:quiet', { active });
		});
		const unsubCheckReport = ctx.on('host:check-report', (report) => {
			if (!report?.summary) return;
			const { ok, warn, fail } = report.summary;
			const summary = report.ok ? 'Shell Check Passed' : 'Shell Check Issues Found';
			const body = `${ok} ok, ${warn} warnings, ${fail} failed`;
			const Gio = getGI('Gio', '2.0');
			const GLib = getGI('GLib', '2.0');
			if (!Gio?.DBus?.session || !GLib?.Variant) return;
			try {
				const params = new GLib.Variant('(susssasa{sv}i)', [
					'Shell',
					0,
					report.ok ? 'dialog-information-symbolic' : 'dialog-warning-symbolic',
					summary,
					body,
					[],
					{ urgency: new GLib.Variant('y', fail > 0 ? 2 : 1) },
					5000
				]);
				Gio.DBus.session.call(
					'org.freedesktop.Notifications',
					'/org/freedesktop/Notifications',
					'org.freedesktop.Notifications',
					'Notify',
					params,
					null,
					Gio.DBusCallFlags.NONE,
					1500,
					null,
					null
				);
			} catch {
				// Session D-Bus unavailable
			}
		});

		return () => {
			unsubToggle();
			unsubOpen();
			unsubClose();
			unsubCloseAll();
			unsubFullscreen();
			unsubCheckReport();
			ctx.emit('notifications:quiet', { active: false });
			unbind();
		};
	},

	ipc(ctx: ModuleContext) {
		return {
			toggle() {
				const open = notifStore.toggleCenter();
				return { open };
			},

			async dnd(arg?: string, durationMinStr?: string) {
				const notifs = ctx.use<NotificationsContract>('notifications');
				const mode = (arg || 'toggle').trim().toLowerCase();
				let next: boolean;
				if (mode === 'on' || mode === 'true' || mode === '1') next = true;
				else if (mode === 'off' || mode === 'false' || mode === '0') next = false;
				else next = !notifs.dnd;

				const mins = durationMinStr ? Number(durationMinStr) : NaN;
				const durationMs = Number.isFinite(mins) && mins > 0 ? mins * 60_000 : undefined;
				await notifs.setDnd(next, durationMs);
				return { dnd: notifs.dnd, dndUntilMs: notifs.dndUntilMs };
			},

			async focus(mode?: string) {
				const notifs = ctx.use<NotificationsContract>('notifications');
				const target = ((mode || 'none').trim() || 'none') as FocusModeId;
				await notifs.setFocusMode?.(target);
				return { focusMode: notifs.focusMode, dnd: notifs.dnd };
			},

			async clear() {
				await notifStore.clearAllWithUndo(ctx);
				return { cleared: true, undoAvailable: notifStore.undoVisible };
			},

			async undo() {
				await notifStore.undoClearAll(ctx);
				const notifs = ctx.use<NotificationsContract>('notifications');
				return { restored: true, count: notifs.items.length };
			},

			async dismiss(id?: string) {
				const notifs = ctx.use<NotificationsContract>('notifications');
				const targetId = (id || '').trim();
				if (!targetId) throw new Error('notifications dismiss requires an <id> argument');
				await notifs.dismiss(targetId);
				return { dismissed: targetId };
			},

			status() {
				const notifs = ctx.use<NotificationsContract>('notifications');
				return {
					count: notifs.items.length,
					unreadCount: notifs.unreadCount,
					popupCount: notifs.popups.length,
					dnd: notifs.dnd,
					dndUntilMs: notifs.dndUntilMs,
					focusMode: notifs.focusMode,
					privacyMask: notifs.privacyMask,
					mutedApps: notifs.mutedApps,
					bypassApps: notifs.bypassApps
				};
			}
		};
	}
};

export default notificationsModule;
