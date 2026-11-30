/**
 * Connects the Shell IPC Dispatcher to all live shell services & starts the Unix socket server.
 */

import { createIpcDispatcher, type IpcTargetMap } from './dispatcher.js';
import { startIpcServer, type IpcServerHandle } from './server.js';
import { control } from '../services/control.svelte.ts';
import { media } from '../services/media.svelte.ts';
import { popouts } from '../services/popouts.svelte.ts';
import { lockService } from '../services/lock.svelte.ts';
import { powerMenu } from '../services/powermenu.svelte.ts';
import { wallpaper, type WallpaperEngineId } from '../services/wallpaper.svelte.ts';
import { notifications } from '../services/notifications.svelte.ts';
import { batteryService } from '../services/battery.svelte.ts';
import { osd } from '../services/osd.svelte.ts';
import { toast } from '../services/toast.svelte.ts';
import { tray } from '../services/tray.svelte.ts';
import { prayer } from '../services/prayer.svelte.ts';
import { weather } from '../services/weather.svelte.ts';
import { niri } from '../services/niri.svelte.ts';
import { logind } from '../services/logind.svelte.ts';
import { idleService } from '../services/idle.svelte.ts';
import { polkit } from '../services/polkit.svelte.ts';
import { capture } from '../services/capture.svelte.ts';
import { themeService } from '../services/theme.svelte.ts';
import { tabletService, type ScreenOrientation } from '../services/tablet.svelte.ts';
import { clipboardService } from '../services/clipboard.svelte.ts';
import { udisks } from '../services/udisks.svelte.ts';
import { clockTools } from '../services/clock-tools.svelte.ts';
import { shellHooks, type ShellHookEventName, SHELL_HOOK_EVENT_NAMES } from '../services/hooks.svelte.ts';
import { shellConfig } from '../services/config.svelte.ts';
import { barLayout, type BarSection, type BarWidgetId } from '../services/bar-layout.svelte.ts';
import { ccLayout, type CcSlotSpan, type CcWidgetId } from '../services/cc-layout.svelte.ts';

function parseNum(arg: string | undefined, fallback: number): number {
	if (arg === undefined || arg === '') return fallback;
	const n = Number(arg);
	return Number.isFinite(n) ? n : fallback;
}

export function buildShellIpcTargets(app: any): IpcTargetMap {
	const targets: IpcTargetMap = {
		shell: {
			ping: () => 'pong',
			status: () => ({
				running: true,
				barVisible: popouts.barVisible,
				locked: lockService.mode === 'locked',
				lockPreview: lockService.mode === 'preview',
				powerMenuOpen: powerMenu.isOpen,
				popouts: popouts.registeredIds()
			}),
			quit: () => {
				setTimeout(() => app?.quit?.(), 20);
				return 'quitting';
			}
		},

		config: {
			reload: () => {
				const res = shellConfig.reload(true);
				return {
					ok: res.ok,
					path: shellConfig.configPath,
					includedFiles: res.includedFiles,
					errors: res.errors,
					warnings: res.warnings
				};
			},
			validate: () => {
				const res = shellConfig.validate();
				return {
					ok: res.ok,
					path: shellConfig.configPath,
					includedFiles: res.includedFiles,
					errors: res.errors,
					warnings: res.warnings
				};
			},
			path: () => shellConfig.configPath,
			dump: () => shellConfig.dump()
		},

		bar: {
			show: () => {
				popouts.showBar();
				return { visible: true };
			},
			hide: () => {
				popouts.hideBar();
				return { visible: false };
			},
			toggle: () => ({ visible: popouts.toggleBar() }),
			edit: (mode) => ({
				editMode: barLayout.toggleEditMode(
					mode === 'on' || mode === 'true' ? true : mode === 'off' || mode === 'false' ? false : undefined
				)
			}),
			layout: () => barLayout.layout,
			reset: () => {
				barLayout.reset();
				return barLayout.layout;
			},
			move: (id, section, idx) => {
				if (!id || !section || !['start', 'center', 'end'].includes(section)) {
					throw new Error('Usage: bar move <widgetId> <start|center|end> [index]');
				}
				const pos = idx !== undefined && idx !== '' ? parseNum(idx, 0) : undefined;
				barLayout.moveToSection(id as BarWidgetId, section as BarSection, pos);
				return barLayout.layout;
			},
			hidewidget: (id) => {
				if (!id) throw new Error('Usage: bar hidewidget <widgetId>');
				barLayout.hideWidget(id as BarWidgetId);
				return barLayout.layout;
			},
			showwidget: (id, section) => {
				if (!id) throw new Error('Usage: bar showwidget <widgetId> [start|center|end]');
				const sec = section && ['start', 'center', 'end'].includes(section) ? (section as BarSection) : undefined;
				barLayout.showWidget(id as BarWidgetId, sec);
				return barLayout.layout;
			},
			status: () => ({ visible: popouts.barVisible, editMode: barLayout.editMode, layout: barLayout.layout })
		},

		workspaces: {
			open: () => ({ open: popouts.open('workspace-dock') }),
			close: () => {
				popouts.close('workspace-dock');
				return { open: false };
			},
			toggle: () => ({ open: popouts.toggle('workspace-dock') }),
			status: () => ({
				open: popouts.isOpen('workspace-dock'),
				workspaces: niri.workspaces.length,
				windows: niri.windows.length
			})
		},

		audio: {
			increment: (step) => {
				control.stepVolume(parseNum(step, 5));
				return { volume: control.current.volume, muted: control.current.muted };
			},
			decrement: (step) => {
				control.stepVolume(-parseNum(step, 5));
				return { volume: control.current.volume, muted: control.current.muted };
			},
			setvolume: (val) => {
				control.setVolume(parseNum(val, control.current.volume));
				return { volume: control.current.volume, muted: control.current.muted };
			},
			mute: () => {
				control.toggleMute();
				return { muted: control.current.muted };
			},
			micmute: () => {
				control.toggleMicMute();
				return { micMuted: control.current.micMuted };
			},
			setmic: (val) => {
				control.setMicVolume(parseNum(val, control.current.micVolume));
				return { micVolume: control.current.micVolume, micMuted: control.current.micMuted };
			},
			cycleoutput: () => {
				const sinks = control.current.sinks;
				if (sinks.length > 1) {
					const idx = sinks.findIndex((s) => s.isDefault);
					const next = sinks[(idx + 1) % sinks.length];
					if (next) {
						control.setDefaultAudioNode(next.id);
						toast.info('Audio Output', next.name);
						return { sink: next.name };
					}
				}
				return { sink: sinks[0]?.name ?? 'default' };
			},
			status: () => ({
				volume: control.current.volume,
				muted: control.current.muted,
				micVolume: control.current.micVolume,
				micMuted: control.current.micMuted
			})
		},

		mic: {
			increment: (step) => {
				control.stepMicVolume(parseNum(step, 5));
				return { micVolume: control.current.micVolume, micMuted: control.current.micMuted };
			},
			decrement: (step) => {
				control.stepMicVolume(-parseNum(step, 5));
				return { micVolume: control.current.micVolume, micMuted: control.current.micMuted };
			},
			setvolume: (val) => {
				control.setMicVolume(parseNum(val, control.current.micVolume));
				return { micVolume: control.current.micVolume };
			},
			mute: () => {
				control.toggleMicMute();
				return { micMuted: control.current.micMuted };
			},
			status: () => ({ micVolume: control.current.micVolume, micMuted: control.current.micMuted })
		},

		brightness: {
			increment: (step) => {
				control.stepBrightness(parseNum(step, 5));
				return { brightness: control.current.brightness, device: control.current.brightnessDevice };
			},
			decrement: (step) => {
				control.stepBrightness(-parseNum(step, 5));
				return { brightness: control.current.brightness, device: control.current.brightnessDevice };
			},
			set: (val) => {
				control.setBrightness(parseNum(val, control.current.brightness));
				return { brightness: control.current.brightness, device: control.current.brightnessDevice };
			},
			status: () => ({
				brightness: control.current.brightness,
				device: control.current.brightnessDevice
			})
		},

		mpris: {
			open: () => {
				popouts.open('media');
				return { open: true };
			},
			close: () => {
				popouts.close('media');
				return { open: false };
			},
			toggle: () => ({ open: popouts.toggle('media') }),
			play: () => {
				if (!media.current.playing) media.playPause();
				osd.showMedia(media.current.title || 'Media', true, media.current.artist, media.current.artPath);
				return 'playing';
			},
			pause: () => {
				if (media.current.playing) media.playPause();
				osd.showMedia(media.current.title || 'Media', false, media.current.artist, media.current.artPath);
				return 'paused';
			},
			playPause: () => {
				const willPlay = !media.current.playing;
				media.playPause();
				osd.showMedia(media.current.title || 'Media', willPlay, media.current.artist, media.current.artPath);
				return willPlay ? 'playing' : 'paused';
			},
			next: () => {
				media.next();
				osd.showMediaAction(
					'skip_next',
					'Next Track',
					media.current.title || 'Next Track',
					media.current.artist,
					media.current.artPath
				);
				return 'next';
			},
			previous: () => {
				media.previous();
				osd.showMediaAction(
					'skip_previous',
					'Previous Track',
					media.current.title || 'Previous Track',
					media.current.artist,
					media.current.artPath
				);
				return 'previous';
			},
			list: () => [...media.current.players],
			status: () => ({
				available: media.current.active,
				playing: media.current.playing,
				title: media.current.title,
				artist: media.current.artist,
				player: media.current.player
			})
		},

		dash: {
			open: (tab) => {
				if (tab === 'wallpaper') {
					wallpaper.openPicker();
					return { open: true };
				}
				return { open: popouts.open('dash', tab) };
			},
			close: () => ({ open: !popouts.close('dash') }),
			toggle: (tab) => {
				if (tab === 'wallpaper') return { open: wallpaper.togglePicker() };
				return { open: popouts.toggle('dash', tab) };
			},
			wallpaper: () => {
				wallpaper.openPicker();
				return { open: true };
			},
			status: () => ({ open: popouts.isOpen('dash') })
		},

		'control-center': {
			open: (page) => ({ open: popouts.open('control-center', page) }),
			openWith: (page) => ({ open: popouts.open('control-center', page) }),
			close: () => ({ open: !popouts.close('control-center') }),
			hide: () => ({ open: !popouts.close('control-center') }),
			toggle: (page) => ({ open: popouts.toggle('control-center', page) }),
			drag: (dragId, targetId, durationMs) => {
				if (!dragId || !targetId) throw new Error('Usage: control-center drag <id> <targetId> [durationMs]');
				const ok = popouts.open('control-center', `drag:${dragId}:${targetId}:${durationMs || 760}`);
				return { animating: ok, dragId, targetId };
			},
			resize: (id, rawSpan, durationMs) => {
				const n = Number(rawSpan);
				if (!id || !Number.isFinite(n)) throw new Error('Usage: control-center resize <id> <1|2|4|6|8> [durationMs]');
				const ok = popouts.open('control-center', `resize:${id}:${n}:${durationMs || 680}`);
				return { animating: ok, id, span: n };
			},
			move: (dragId, targetId) => {
				if (!dragId || !targetId) throw new Error('Usage: control-center move <id> <targetId>');
				ccLayout.beginMoveDrag();
				const moved = ccLayout.moveByIdLive(dragId as CcWidgetId, targetId as CcWidgetId);
				ccLayout.commitMoveDrag();
				return { moved, dragId, targetId };
			},
			span: (id, rawSpan) => {
				const n = Number(rawSpan);
				if (!id || !Number.isFinite(n)) throw new Error('Usage: control-center span <id> <1|2|4|6|8>');
				ccLayout.setSpan(id as CcWidgetId, n as CcSlotSpan);
				return { id, span: n };
			},
			undo: () => {
				ccLayout.undo();
				return { undone: true };
			},
			reset: () => {
				ccLayout.reset();
				return { reset: true };
			},
			status: () => ({ open: popouts.isOpen('control-center') })
		},

		battery: {
			open: () => ({ open: popouts.open('battery') }),
			close: () => ({ open: !popouts.close('battery') }),
			toggle: () => ({ open: popouts.toggle('battery') }),
			status: () => ({
				open: popouts.isOpen('battery'),
				percentage: batteryService.current.percentage,
				charging: batteryService.current.charging,
				profile: batteryService.current.powerProfile
			})
		},

		notifications: {
			open: () => ({ open: popouts.open('notifications') }),
			close: () => ({ open: !popouts.close('notifications') }),
			toggle: () => ({ open: popouts.toggle('notifications') }),
			clearAll: () => {
				notifications.clearAll();
				return 'cleared';
			},
			dismiss: (id) => {
				if (id) notifications.dismissById(id);
				return 'dismissed';
			},
			dismissAllPopups: () => {
				notifications.dismissAllPopups();
				return 'dismissed';
			},
			toggleDoNotDisturb: () => {
				notifications.toggleDnd();
				toast.info(notifications.doNotDisturb ? 'Do Not Disturb On' : 'Do Not Disturb Off');
				return { dnd: notifications.doNotDisturb };
			},
			enableDoNotDisturbIndefinitely: () => {
				notifications.setDndIndefinite();
				return { dnd: true };
			},
			enableDoNotDisturbFor: (mins) => {
				notifications.setDndForMinutes(parseNum(mins, 60));
				return { dnd: true, minutes: parseNum(mins, 60) };
			},
			disableDoNotDisturb: () => {
				notifications.disableDnd();
				return { dnd: false };
			},
			getDoNotDisturb: () => ({ dnd: notifications.doNotDisturb }),
			testPopup: (summary, body) => {
				notifications.pushDemoPopup(
					summary || 'Shell Notification',
					body || 'Live floating popup toast verified via IPC'
				);
				return 'sent';
			},
			testReply: (summary, body, placeholder) => {
				notifications.pushDemoPopup(
					summary || 'Inline Reply Test',
					body || 'Reply directly from this notification popup',
					true,
					placeholder || 'Write a reply…'
				);
				return 'sent';
			},
			status: () => ({
				count: notifications.current.count,
				dnd: notifications.doNotDisturb,
				activePopups: notifications.activePopups.length
			})
		},

		processlist: {
			open: () => ({ open: popouts.open('processlist') }),
			close: () => ({ open: !popouts.close('processlist') }),
			toggle: () => ({ open: popouts.toggle('processlist') }),
			focusOrToggle: () => ({ open: popouts.toggle('processlist') }),
			status: () => ({ open: popouts.isOpen('processlist') })
		},

		powermenu: {
			open: () => {
				powerMenu.open();
				return { open: true };
			},
			close: () => {
				powerMenu.close();
				return { open: false };
			},
			toggle: () => {
				powerMenu.toggle();
				return { open: powerMenu.isOpen };
			},
			status: () => ({ open: powerMenu.isOpen })
		},

		lock: {
			lock: () => {
				lockService.lock();
				return { mode: lockService.mode };
			},
			lockAndOutputsOff: () => {
				lockService.lockAndOutputsOff();
				return { mode: lockService.mode, dpmsFading: lockService.dpmsFading };
			},
			unlock: () => {
				lockService.unlock();
				return { mode: lockService.mode };
			},
			forceReset: () => {
				lockService.forceReset();
				return { mode: lockService.mode };
			},
			demo: () => {
				if (lockService.isPreview) lockService.closePreview();
				else lockService.openPreview();
				return { mode: lockService.mode };
			},
			isLocked: () => lockService.mode === 'locked',
			status: () => ({
				mode: lockService.mode,
				secure: lockService.secure,
				nativeSessionLock: lockService.isNativeSessionLock,
				dpmsFading: lockService.dpmsFading,
				monitorsOff: lockService.monitorsOff,
				logindSession: logind.sessionPath,
				hasSleepInhibitor: logind.hasSleepInhibitor
			})
		},

		logind: {
			status: () => ({
				available: logind.available,
				sessionId: logind.sessionId,
				sessionPath: logind.sessionPath,
				seat: logind.seat,
				lockedHint: logind.lockedHint,
				hasSleepInhibitor: logind.hasSleepInhibitor,
				lockBeforeSuspend: logind.lockBeforeSuspend
			}),
			setLockBeforeSuspend: (val) => {
				const enabled = val !== 'false' && val !== '0';
				logind.setLockBeforeSuspend(enabled);
				return { lockBeforeSuspend: logind.lockBeforeSuspend };
			}
		},

		idle: {
			status: () => ({
				running: idleService.running,
				paused: idleService.paused,
				lastStage: idleService.lastStage,
				...idleService.config
			}),
			pause: () => {
				idleService.pause();
				return { paused: true };
			},
			resume: () => {
				idleService.resume();
				return { paused: false, running: idleService.running };
			},
			set: (lockSec, dpmsSec, suspendSec) => {
				idleService.setTimeouts(
					parseNum(lockSec, idleService.config.lockTimeoutSec),
					parseNum(dpmsSec, idleService.config.dpmsTimeoutSec),
					parseNum(suspendSec, idleService.config.suspendTimeoutSec)
				);
				return idleService.config;
			}
		},

		wallpaper: {
			open: () => {
				wallpaper.openPicker();
				return { open: true };
			},
			close: () => {
				wallpaper.closePicker();
				return { open: false };
			},
			toggle: () => ({ open: wallpaper.togglePicker() }),
			get: () => wallpaper.currentPath,
			set: async (path) => {
				if (!path) throw new Error('Missing wallpaper path');
				await wallpaper.applyWallpaper(path);
				return { path: wallpaper.currentPath, engine: wallpaper.activeEngine };
			},
			next: () => {
				wallpaper.nextWallpaper();
				return { path: wallpaper.currentPath };
			},
			prev: () => {
				wallpaper.prevWallpaper();
				return { path: wallpaper.currentPath };
			},
			random: () => {
				wallpaper.randomWallpaper();
				return { path: wallpaper.currentPath };
			},
			engines: () => wallpaper.engines,
			setEngine: (id) => {
				wallpaper.setPreferredEngine((id as WallpaperEngineId) || 'auto');
				return { preferred: wallpaper.preferredEngine, active: wallpaper.activeEngine };
			},
			status: () => ({
				path: wallpaper.currentPath,
				engine: wallpaper.activeEngine,
				preferred: wallpaper.preferredEngine,
				count: wallpaper.items.length
			})
		},

		powerprofile: {
			get: () => batteryService.current.powerProfile,
			set: (profile) => {
				if (!profile) throw new Error('Missing power profile');
				batteryService.setPowerProfile(profile);
				osd.showPowerProfile(profile);
				return { profile };
			},
			cycle: () => {
				const order = ['power-saver', 'balanced', 'performance'];
				const cur = batteryService.current.powerProfile || 'balanced';
				const next = order[(order.indexOf(cur) + 1) % order.length];
				batteryService.setPowerProfile(next);
				osd.showPowerProfile(next);
				return { profile: next };
			},
			list: () => ['power-saver', 'balanced', 'performance'],
			status: () => ({
				profile: batteryService.current.powerProfile,
				percentage: batteryService.current.percentage,
				charging: batteryService.current.charging
			})
		},

		night: {
			toggle: () => {
				control.toggleNightMode();
				return { active: control.current.nightMode, tempK: control.nightTempK };
			},
			enable: () => {
				if (!control.current.nightMode) control.toggleNightMode();
				return { active: control.current.nightMode, tempK: control.nightTempK };
			},
			disable: () => {
				if (control.current.nightMode) control.toggleNightMode();
				return { active: control.current.nightMode, tempK: control.nightTempK };
			},
			temp: (kelvin) => {
				control.setNightTemp(parseNum(kelvin, control.nightTempK));
				return { active: control.current.nightMode, tempK: control.nightTempK };
			},
			status: () => ({ active: control.current.nightMode, tempK: control.nightTempK })
		},

		inhibit: {
			toggle: () => {
				control.toggleIdleInhibitor();
				return { active: control.current.idleInhibitor };
			},
			enable: () => {
				if (!control.current.idleInhibitor) control.toggleIdleInhibitor();
				return { active: control.current.idleInhibitor };
			},
			disable: () => {
				if (control.current.idleInhibitor) control.toggleIdleInhibitor();
				return { active: control.current.idleInhibitor };
			},
			status: () => ({ active: control.current.idleInhibitor })
		},

		theme: {
			toggle: () => {
				control.toggleDarkMode();
				return { dark: control.current.darkMode };
			},
			dark: () => {
				if (!control.current.darkMode) control.toggleDarkMode();
				return { dark: true };
			},
			light: () => {
				if (control.current.darkMode) control.toggleDarkMode();
				return { dark: false };
			},
			extract: (imgPath) => {
				const patch = themeService.extractFromWallpaper(imgPath || wallpaper.currentPath, true);
				return { extracted: Boolean(patch), patch };
			},
			reset: () => {
				themeService.resetPalette(true);
				return { reset: true, primary: themeService.config.palette.primary };
			},
			auto: () => ({ autoWallpaperTheme: themeService.toggleAutoWallpaperTheme() }),
			style: (name) => {
				if (!name || name === 'list') {
					return {
						active: themeService.activeStyle,
						themesDir: themeService.themesDir,
						available: themeService.availableStyles
					};
				}
				if (name === 'cycle' || name === 'toggle' || name === 'next') {
					const active = themeService.cycleStyle(true);
					return { active, meta: themeService.activeStyleMeta.label };
				}
				const active = themeService.setStyle(name, true);
				return { active, meta: themeService.activeStyleMeta.label };
			},
			export: (source, targetName) => {
				const file = themeService.exportStyle(source || themeService.activeStyle, targetName);
				return { exported: true, file, themesDir: themeService.themesDir };
			},
			reload: () => ({
				active: themeService.activeStyle,
				customThemes: themeService.reloadCustomThemes(true)
			}),
			status: () => ({
				dark: control.current.darkMode,
				style: themeService.activeStyle,
				isLight: themeService.isLight,
				themesDir: themeService.themesDir,
				availableStyles: themeService.availableStyles,
				autoWallpaperTheme: themeService.autoWallpaperTheme,
				primary: themeService.config.palette.primary,
				secondary: themeService.config.palette.secondary,
				extracted: Boolean(themeService.extractedPatch)
			}),
			getMode: () => (control.current.darkMode ? 'dark' : 'light')
		},

		hooks: {
			list: () => shellHooks.list(),
			emit: (eventName) => {
				if (!eventName || !(SHELL_HOOK_EVENT_NAMES as readonly string[]).includes(eventName)) {
					throw new Error(`Unknown hook event "${eventName}". Available: ${SHELL_HOOK_EVENT_NAMES.join(', ')}`);
				}
				const ev = eventName as ShellHookEventName;
				if (ev === 'resume' || ev === 'suspend' || ev === 'lock' || ev === 'unlock') {
					shellHooks.emit(ev, { timestamp: Date.now() });
				} else if (ev === 'fullscreen') {
					shellHooks.emit('fullscreen', { active: niri.isFullscreen, appId: niri.focusedWindow?.app_id ?? '', title: niri.focusedWindow?.title ?? '' });
				} else if (ev === 'theme-changed') {
					shellHooks.emit('theme-changed', {
						style: themeService.activeStyle,
						primary: themeService.config.palette.primary,
						secondary: themeService.config.palette.secondary,
						isLight: themeService.isLight
					});
				} else if (ev === 'monitor-hotplug') {
					shellHooks.emit('monitor-hotplug', { connectors: Object.keys(niri.outputs), count: Object.keys(niri.outputs).length });
				}
				return { emitted: ev };
			}
		},

		toast: {
			info: (title, ...rest) => {
				toast.info(title || 'Info', rest.join(' '));
				return 'shown';
			},
			warn: (title, ...rest) => {
				toast.warn(title || 'Warning', rest.join(' '));
				return 'shown';
			},
			error: (title, ...rest) => {
				toast.error(title || 'Error', rest.join(' '));
				return 'shown';
			},
			dismiss: () => {
				toast.dismiss();
				return 'dismissed';
			},
			status: () => toast.current
		},

		osd: {
			volume: () => {
				osd.showVolume(control.current.volume, control.current.muted);
				return 'shown';
			},
			mic: () => {
				osd.showMic(control.current.micVolume, control.current.micMuted);
				return 'shown';
			},
			brightness: () => {
				osd.showBrightness(control.current.brightness);
				return 'shown';
			},
			show: (label, val) => {
				osd.show({
					kind: 'info',
					icon: 'tune',
					label: label || 'Level',
					value: parseNum(val, 50),
					displayText: `${parseNum(val, 50)}%`
				});
				return 'shown';
			},
			hide: () => {
				osd.hide();
				return 'hidden';
			}
		},

		tray: {
			list: () => tray.items.map((i) => ({ id: i.id, title: i.title, hidden: tray.isManualHidden(i) })),
			status: () => ({ count: tray.items.length, visible: tray.visibleItems.length })
		},

		prayer: {
			status: () => ({
				available: prayer.current.available,
				nextName: prayer.current.nextName,
				nextTime: prayer.current.nextTimeFormatted,
				countdown: prayer.current.countdownText,
				hijri: prayer.current.dateHijri
			})
		},

		weather: {
			status: () => ({
				available: weather.current.available,
				tempC: weather.current.tempC,
				condition: weather.current.condition
			}),
			refresh: () => {
				weather.refresh();
				return 'refreshing';
			}
		},

		popouts: {
			closeAll: () => {
				popouts.closeAll();
				powerMenu.close();
				capture.closeToolbar();
				wallpaper.closePicker();
				return 'closed';
			}
		},

		polkit: {
			status: () => ({
				registered: polkit.registered,
				activePrompt: Boolean(polkit.prompt)
			}),
			demo: () => {
				if (polkit.prompt) polkit.cancel();
				else polkit.openDemo();
				return { activePrompt: Boolean(polkit.prompt) };
			},
			cancel: () => {
				polkit.cancel();
				return 'cancelled';
			}
		},

		capture: {
			toolbar: (mode) => {
				const valid =
					mode === 'screenshot' || mode === 'record' || mode === 'ocr' || mode === 'lens'
						? mode
						: 'screenshot';
				capture.openToolbar(valid);
				return { open: true, mode: valid };
			},
			toggle: (mode) => {
				const valid =
					mode === 'screenshot' || mode === 'record' || mode === 'ocr' || mode === 'lens'
						? mode
						: undefined;
				return { open: capture.toggleToolbar(valid), mode: valid ?? capture.mode };
			},
			close: () => {
				capture.closeToolbar();
				return { open: false };
			},
			screenshot: () => {
				void capture.openMode('screenshot');
				return { open: true, mode: 'screenshot' };
			},
			screenshotFull: () => {
				void capture.screenshotFull();
				return 'started';
			},
			screenshotWindow: () => {
				void capture.screenshotWindow();
				return 'started';
			},
			screenshotEdit: () => {
				void capture.screenshotEdit();
				return { open: true, mode: 'screenshot', annotate: true };
			},
			record: () => {
				if (capture.recording) {
					return { recording: false, stopped: capture.stopRecording() };
				}
				void capture.openMode('record');
				return { open: true, mode: 'record' };
			},
			ocr: () => {
				void capture.openMode('ocr');
				return { open: true, mode: 'ocr' };
			},
			lens: () => {
				void capture.openMode('lens');
				return { open: true, mode: 'lens' };
			},
			recordRegion: () => {
				if (capture.recording) {
					return { recording: false, stopped: capture.stopRecording() };
				}
				void capture.openMode('record', 'region');
				return { open: true, mode: 'record', scope: 'region' };
			},
			recordScreen: () => {
				if (capture.recording) {
					return { recording: false, stopped: capture.stopRecording() };
				}
				void capture.openMode('record', 'screen');
				return { open: true, mode: 'record', scope: 'screen' };
			},
			recordStop: () => ({ stopped: capture.stopRecording() }),
			status: () => ({
				open: capture.toolbarOpen,
				activeMode: capture.mode,
				recording: capture.recording,
				mode: capture.recordMode,
				elapsedSec: capture.elapsedSec,
				path: capture.recordPath
			})
		},

		niri: {
			overview: () => {
				niri.toggleOverview();
				return 'toggled';
			},
			screenshot: () => {
				control.takeScreenshot();
				return 'captured';
			},
			powerOffMonitors: () => {
				niri.powerOffMonitors();
				return 'off';
			},
			powerOnMonitors: () => {
				niri.powerOnMonitors();
				return 'on';
			},
			switchLayout: () => {
				niri.switchKeyboardLayout();
				return { layout: niri.currentLayoutName };
			},
			layouts: () => ({
				names: niri.keyboardLayouts,
				currentIdx: niri.currentLayoutIdx,
				current: niri.currentLayoutName
			}),
			status: () => ({
				backend: niri.backend,
				focusedOutput: niri.focusedOutput,
				workspaces: niri.workspaces.length,
				windows: niri.windows.length
			})
		},

		tablet: {
			toggle: () => ({ tabletMode: tabletService.toggleTabletMode() }),
			autoRotate: (val) => {
				if (val === 'on' || val === 'true') tabletService.setAutoRotate(true);
				else if (val === 'off' || val === 'false') tabletService.setAutoRotate(false);
				else tabletService.toggleAutoRotate();
				return { autoRotate: tabletService.autoRotate };
			},
			orientation: (ori) => {
				if (ori === 'normal' || ori === '90' || ori === '180' || ori === '270') {
					tabletService.applyOrientation(ori as ScreenOrientation);
				}
				return { orientation: tabletService.orientation };
			},
			status: () => ({
				hasAccelerometer: tabletService.hasAccelerometer,
				autoRotate: tabletService.autoRotate,
				tabletMode: tabletService.tabletMode,
				orientation: tabletService.orientation
			})
		},

		clipboard: {
			open: () => {
				void clipboardService.refresh();
				return { open: popouts.open('control-center', 'clipboard') };
			},
			refresh: () => {
				void clipboardService.refresh();
				return { count: clipboardService.entries.length };
			},
			wipe: () => {
				void clipboardService.wipeHistory();
				return 'wiped';
			},
			status: () => ({
				hasCliphist: clipboardService.hasCliphist,
				entries: clipboardService.entries.length,
				pins: clipboardService.pins.length
			})
		},

		drives: {
			list: () => udisks.volumes,
			refresh: () => {
				void udisks.refresh();
				return { count: udisks.volumes.length };
			}
		},

		timer: {
			start: (mins, label) => {
				const m = parseNum(mins, 10);
				clockTools.startTimer(m, label || `${m}m Timer`);
				return { running: true, minutes: m };
			},
			pomodoro: () => {
				clockTools.startPomodoro('focus');
				return { running: true, phase: 'focus' };
			},
			pause: () => {
				clockTools.pauseTimer();
				return { running: false };
			},
			reset: () => {
				clockTools.resetTimer();
				return { running: false };
			},
			status: () => ({
				running: clockTools.timerRunning,
				kind: clockTools.timerKind,
				remainingSec: Math.ceil(clockTools.timerRemainingSec),
				badge: clockTools.barBadgeText,
				agendaCount: clockTools.agenda.length
			})
		}
	};

	return targets;
}

export function startShellIpc(app: any): IpcServerHandle {
	const dispatcher = createIpcDispatcher(buildShellIpcTargets(app));
	return startIpcServer(dispatcher);
}
