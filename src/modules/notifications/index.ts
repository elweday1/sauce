/**
 * Standalone Notifications Module (`src/modules/notifications/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Works 100% standalone with ONLY the `'notifications'` provider (zero compositor, zero bar,
 * zero session provider required!).
 */

import {
	defineSettings,
	live,
	owned,
	type IpcActionMetaMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { call, packVariant, t } from '#sys/dbus';
import type { FocusModeId, NotificationsContract } from './deps.types.ts';
import { ephemeralStore } from './ephemeral-store.svelte.ts';
import { notificationsDaemonModule } from './daemon-provider.svelte.ts';
import { notifStore } from './state.svelte.ts';

const OSD_IPC_META: IpcActionMetaMap = {
	show: {
		label: 'Show OSD Meter',
		description: 'Display a custom OSD meter with icon, label, and optional value',
		argsHint: '<icon> <label> [value]',
		bindable: false
	},
	hide: {
		label: 'Hide OSD Meter',
		description: 'Hide the currently visible OSD meter',
		bindable: false
	},
	status: {
		label: 'OSD Status',
		description: 'Report active OSD meter and registered alert sources',
		bindable: false
	},
	sources: {
		label: 'List OSD Sources',
		description: 'List configurable OSD and toast alert sources',
		bindable: false
	},
	enable: {
		label: 'Enable OSD Source',
		description: 'Enable an OSD or toast alert source by id',
		argsHint: '<source-id>',
		bindable: false
	},
	disable: {
		label: 'Disable OSD Source',
		description: 'Silence an OSD or toast alert source by id',
		argsHint: '<source-id>',
		bindable: false
	},
	toggle: {
		label: 'Toggle OSD Source',
		description: 'Toggle an OSD or toast alert source by id',
		argsHint: '<source-id>',
		bindable: true
	},
	toast: {
		label: 'Show Toast',
		description: 'Display a transient toast banner with optional level and action',
		argsHint: '<title> [body] [info|success|warn|error] [actionLabel]',
		bindable: false
	}
};

const NOTIFICATIONS_IPC_META: IpcActionMetaMap = {
	toggle: {
		label: 'Toggle Notification Center',
		description: 'Open or close the notification center drawer',
		bindable: true,
		phrases: ['toggle notifications', 'notification center', 'open notifications']
	},
	dnd: {
		label: 'Do Not Disturb',
		description: 'Enable, disable, or toggle Do Not Disturb with optional duration in minutes',
		argsHint: '[on|off|toggle] [minutes]',
		bindable: true,
		phrases: ['do not disturb', 'toggle dnd', 'mute notifications']
	},
	focus: {
		label: 'Set Focus Mode',
		description: 'Switch notification focus mode (none, dnd, work, gaming, presentation, sleep)',
		argsHint: '[mode]',
		bindable: true,
		phrases: ['focus mode', 'set focus mode']
	},
	clear: {
		label: 'Clear Notifications',
		description: 'Clear all notifications with undo support',
		bindable: true,
		phrases: ['clear notifications', 'dismiss all notifications']
	},
	undo: {
		label: 'Undo Clear Notifications',
		description: 'Restore recently cleared notifications',
		bindable: true
	},
	dismiss: {
		label: 'Dismiss Notification',
		description: 'Dismiss a single notification by id',
		argsHint: '<id>',
		bindable: false
	},
	status: {
		label: 'Notification Status',
		description: 'Report notification counts, DND, focus mode, and per-app rules',
		bindable: false
	}
};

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
		pages: [
			{
				id: 'workspace/notifications',
				category: 'workspace',
				label: 'Notifications & Focus',
				description:
					'Popup timeouts and stacking, privacy masking, focus / Do Not Disturb behavior, OSD & toast sources, and per-app mute rules',
				icon: 'notifications',
				order: 40,
				keywords: [
					'notifications',
					'notif',
					'dnd',
					'do not disturb',
					'focus',
					'alerts',
					'popups',
					'osd',
					'toast',
					'privacy',
					'mute apps'
				],
				relatedPages: ['accessibility/vision', 'security-privacy/privacy', 'hardware/sound']
			}
		],
		groups: [
			{
				id: 'notifications-popups',
				page: 'workspace/notifications',
				title: 'Popups',
				description: 'How notification popups appear and how long they stay. Applies instantly.',
				order: 10,
				fields: [
					owned.slider('timeoutMs', 5000, {
						label: 'Popup Timeout',
						description:
							'How long popups stay on screen when an app does not request its own duration (critical alerts stay until dismissed)',
						icon: 'timer',
						min: 1500,
						max: 15000,
						step: 500,
						unit: 'ms',
						keywords: ['notifications', 'timeout', 'duration', 'popup', 'dismiss', 'expire', 'banner', 'how long']
					}),
					owned.slider('maxPopups', 3, {
						label: 'Maximum Popups',
						description: 'Maximum number of notification popup groups shown on screen at once',
						icon: 'layers',
						min: 1,
						max: 8,
						step: 1,
						keywords: ['notifications', 'max', 'popups', 'limit', 'stack', 'count', 'groups']
					}),
					owned.slider('osdTimeoutMs', 1900, {
						label: 'Toast & OSD Duration',
						description: 'How long volume / brightness meters, toasts, and preview cards stay visible',
						icon: 'hourglass_top',
						min: 800,
						max: 8000,
						step: 100,
						unit: 'ms',
						keywords: ['osd', 'toast', 'volume', 'brightness', 'meter', 'duration', 'timeout', 'on-screen display']
					})
				]
			},
			{
				id: 'notifications-focus-privacy',
				page: 'workspace/notifications',
				title: 'Privacy & Focus',
				description: 'Hide sensitive content and automatically quiet notifications while presenting.',
				order: 15,
				fields: [
					live.toggle('privacyMode', {
						label: 'Privacy Mode',
						description:
							'Hide notification text, images, and codes in popups and the notification center (also toggled from the notification center). The lock screen always hides content',
						icon: 'visibility_off',
						keywords: ['notifications', 'privacy', 'mask', 'sensitive', 'hide', 'content', 'redact', 'screen share'],
						get: (ctx) => Boolean(ctx?.useOptional<NotificationsContract>('notifications')?.privacyMask),
						set: async (value, ctx) => {
							await ctx?.useOptional<NotificationsContract>('notifications')?.setPrivacyMask?.(Boolean(value));
						}
					}),
					owned.toggle('autoPresentation', true, {
						label: 'Auto Presentation Mode',
						description:
							'Automatically silence popups while an app is fullscreen, the screen is being cast, or a screen share is active',
						icon: 'present_to_all',
						keywords: ['notifications', 'presentation', 'fullscreen', 'screen share', 'screencast', 'dnd', 'quiet', 'focus', 'auto']
					}),
					owned.toggle('visualFlash', false, {
						label: 'Visual Notification Flash',
						description: 'Flash the screen edge when an urgent notification or alert arrives (helpful if you cannot hear sounds)',
						icon: 'flash_on',
						keywords: ['notifications', 'flash', 'visual', 'alert', 'hearing', 'deaf', 'accessibility', 'urgent'],
						alsoIn: ['accessibility/vision']
					})
				]
			}
		],
		panes: [
			{
				id: 'alert-sources',
				page: 'workspace/notifications',
				title: 'Alert & OSD Sources',
				order: 20,
				seamless: true,
				searchEntries: [
					{
						id: 'osd-sources',
						title: 'Alert & OSD Sources',
						description: 'Enable or silence individual OSD meters, preview cards, and toasts',
						keywords: ['osd', 'volume', 'brightness', 'caps', 'alerts', 'mute', 'toast', 'card']
					}
				],
				load: () => import('./AlertSourcesPane.svelte').then((m) => m.default)
			},
			{
				id: 'notification-app-rules',
				page: 'workspace/notifications',
				title: 'Per-App Notification Rules',
				order: 30,
				seamless: true,
				searchEntries: [
					{
						id: 'notif-per-app-rules',
						title: 'Per-App Notification Rules (Mute & Bypass DND)',
						description: 'Mute individual apps or allow priority apps to bypass Do Not Disturb',
						keywords: ['app', 'mute', 'dnd', 'bypass', 'priority', 'notifications', 'rules', 'silence']
					}
				],
				load: () => import('./AppRulesPane.svelte').then((m) => m.default)
			}
		]
	}),

	async start(ctx: ModuleContext) {
		const stopDaemon = await notificationsDaemonModule.start?.(ctx);
		const unbind = notifStore.bindContext(ctx);
		const unbindEphemeral = ephemeralStore.bindContext(ctx);
		ctx.scope.add(() => {
			if (typeof stopDaemon === 'function') void stopDaemon();
		});
		ctx.registerIpc(
			{
				show(icon?: string, label?: string, value?: string) {
					if (!icon && !label) {
						throw new Error('osd show requires <icon> <label> [value]');
					}
					ephemeralStore.showCustomMeter(icon || 'info', label || '', value);
					return { visible: ephemeralStore.meterVisible, current: ephemeralStore.meter };
				},
				hide() {
					ephemeralStore.hideMeter();
					return { visible: false };
				},
				status() {
					return {
						visible: ephemeralStore.meterVisible,
						current: ephemeralStore.meter,
						timeoutMs: ephemeralStore.meterTimeoutMs,
						sources: ephemeralStore.sourcesList
					};
				},
				sources() {
					return ephemeralStore.sourcesList;
				},
				enable(id?: string) {
					if (!id) throw new Error('osd enable requires <source-id>');
					return { id, enabled: ephemeralStore.setSourceEnabled(id, true) };
				},
				disable(id?: string) {
					if (!id) throw new Error('osd disable requires <source-id>');
					return { id, enabled: ephemeralStore.setSourceEnabled(id, false) };
				},
				toggle(id?: string) {
					if (!id) throw new Error('osd toggle requires <source-id>');
					return { id, enabled: ephemeralStore.toggleSource(id) };
				},
				toast(title?: string, body?: string, level?: string, actionLabel?: string) {
					if (!title) throw new Error('osd toast requires <title> [body] [level] [actionLabel]');
					const lvl =
						level === 'success' || level === 'warn' || level === 'error' ? level : 'info';
					ephemeralStore.showToast({
						id: 'cli-toast',
						level: lvl,
						title,
						body: body || undefined,
						durationMs: actionLabel ? 7000 : 3600,
						...(actionLabel
							? {
									action: {
										label: actionLabel,
										onActivate: () => {
											ephemeralStore.showToast({
												id: 'cli-toast',
												level: 'success',
												title: `${actionLabel} clicked`,
												body: 'Interactive toast action ran!',
												durationMs: 2600
											});
										}
									}
								}
							: {})
					});
					return { shown: true, title, level: lvl };
				}
			},
			'osd',
			OSD_IPC_META
		);
		const controllerUnregs = new Map<string, () => void>();
		const unsubRegCtrl = ctx.on('notifications:register-controller', (payload: any) => {
			const id = String(payload?.id || 'default');
			if (payload?.unregister) {
				controllerUnregs.get(id)?.();
				controllerUnregs.delete(id);
				return;
			}
			const ctrl = payload?.controller;
			if (!ctrl || typeof ctrl.toggle !== 'function') return;
			controllerUnregs.get(id)?.();
			controllerUnregs.set(id, notifStore.registerPillController(ctrl));
		});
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
			void call(
				{
					bus: 'session',
					name: 'org.freedesktop.Notifications',
					path: '/org/freedesktop/Notifications',
					iface: 'org.freedesktop.Notifications'
				},
				'Notify',
				[
					'Shell',
					0,
					report.ok ? 'dialog-information-symbolic' : 'dialog-warning-symbolic',
					summary,
					body,
					[],
					{ urgency: packVariant('y', fail > 0 ? 2 : 1) },
					5000
				],
				[t.str, t.u32, t.str, t.str, t.str, t.array(t.str), t.dict(t.variant), t.i32],
				AbortSignal.timeout(1500)
			).catch(() => {
				// Session D-Bus unavailable
			});
		});

		return () => {
			unsubRegCtrl();
			for (const off of controllerUnregs.values()) off();
			controllerUnregs.clear();
			unsubToggle();
			unsubOpen();
			unsubClose();
			unsubCloseAll();
			unsubFullscreen();
			unsubCheckReport();
			ctx.emit('notifications:quiet', { active: false });
			unbindEphemeral();
			unbind();
		};
	},

	ipc(ctx: ModuleContext) {
		const handlers = {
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

		if (typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(handlers, ctx.id || 'notifications', NOTIFICATIONS_IPC_META);
			return {};
		}
		return handlers;
	}
};

export default notificationsModule;
