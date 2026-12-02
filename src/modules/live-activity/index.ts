import type { CalendarContract } from '#modules/calendar/types';
import { execAsync, getGI } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface LiveActivityModuleConfig {
	meetingLeadMinutes?: number;
	'meeting-lead-minutes'?: number;
	showPrivacyInCapsule?: boolean;
	'show-privacy-in-capsule'?: boolean;
	showMediaFallback?: boolean;
	'show-media-fallback'?: boolean;
}

export interface LiveRecordingState {
	active: boolean;
	startedAtMs: number;
	label?: string;
}

export interface LiveTimerState {
	active: boolean;
	kind: 'countdown' | 'stopwatch';
	label: string;
	startedAtMs: number;
	endsAtMs?: number;
	pausedRemainingMs?: number;
	sourceId?: string;
}

export interface LiveActivityExternalState {
	recording: LiveRecordingState | null;
	timer: LiveTimerState | null;
}

let activeCtx: ModuleContext<LiveActivityModuleConfig> | null = null;
let externalState: LiveActivityExternalState = { recording: null, timer: null };
const listeners = new Set<(next: LiveActivityExternalState) => void>();

function notify(): void {
	const snap: LiveActivityExternalState = {
		recording: externalState.recording ? { ...externalState.recording } : null,
		timer: externalState.timer ? { ...externalState.timer } : null
	};
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate
		}
	}
}

/** Returns the active module context while live-activity is started. */
export function getLiveActivityContext(): ModuleContext<LiveActivityModuleConfig> | null {
	return activeCtx;
}

/** Returns current recording & timer external live-activity state. */
export function getLiveActivityExternalState(): LiveActivityExternalState {
	return {
		recording: externalState.recording ? { ...externalState.recording } : null,
		timer: externalState.timer ? { ...externalState.timer } : null
	};
}

/** Subscribes to live recording / timer activity updates. */
export function subscribeLiveActivityExternalState(
	cb: (next: LiveActivityExternalState) => void
): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** Formats milliseconds into `MM:SS` or `H:MM:SS`. */
export function formatElapsedClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hrs = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	const mm = String(mins).padStart(2, '0');
	const ss = String(secs).padStart(2, '0');
	return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Opens a meeting join URL cleanly via `Gio.AppInfo.launch_default_for_uri_async` with `xdg-open` fallback. */
export async function openMeetingUrl(url: string): Promise<void> {
	const clean = url.trim();
	if (!clean) return;
	const Gio = getGI('Gio', '2.0');
	if (Gio?.AppInfo?.launch_default_for_uri_async) {
		try {
			await new Promise<void>((resolve, reject) => {
				Gio.AppInfo.launch_default_for_uri_async(clean, null, null, (_s: any, res: any) => {
					try {
						Gio.AppInfo.launch_default_for_uri_finish(res);
						resolve();
					} catch (err) {
						reject(err);
					}
				});
			});
			return;
		} catch {
			// Fall back to xdg-open
		}
	}
	await execAsync(['xdg-open', clean]).catch(() => {});
}

export const liveActivityModule: ModuleBehavior<LiveActivityModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;

		const offRecStart = ctx.on('capture:recording-started', (payload: any) => {
			externalState = {
				...externalState,
				recording: {
					active: true,
					startedAtMs:
						typeof payload?.startedAtMs === 'number' ? payload.startedAtMs : Date.now(),
					label: typeof payload?.label === 'string' ? payload.label : 'Recording'
				}
			};
			notify();
		});

		const offRecStop = ctx.on('capture:recording-stopped', () => {
			externalState = { ...externalState, recording: null };
			notify();
		});

		const offCapState = ctx.on('capture:state', (payload: any) => {
			if (payload && typeof payload === 'object') {
				if (payload.recording) {
					externalState = {
						...externalState,
						recording: {
							active: true,
							startedAtMs:
								typeof payload.startedAtMs === 'number'
									? payload.startedAtMs
									: externalState.recording?.startedAtMs ?? Date.now(),
							label: typeof payload.label === 'string' ? payload.label : 'Recording'
						}
					};
				} else {
					externalState = { ...externalState, recording: null };
				}
				notify();
			}
		});

		const applyTimerPayload = (payload: any) => {
			if (!payload || payload.active === false) {
				const sourceId = typeof payload?.id === 'string' ? payload.id : undefined;
				if (
					sourceId &&
					externalState.timer?.sourceId &&
					externalState.timer.sourceId !== sourceId
				) {
					return;
				}
				externalState = { ...externalState, timer: null };
				notify();
				return;
			}
			const sourceId = typeof payload.id === 'string' ? payload.id : undefined;
			const kind =
				payload.kind === 'stopwatch' || sourceId === 'dash-stopwatch'
					? 'stopwatch'
					: 'countdown';
			const endsAtMs =
				typeof payload.endsAtMs === 'number'
					? payload.endsAtMs
					: typeof payload.deadlineMs === 'number'
						? payload.deadlineMs
						: undefined;
			externalState = {
				...externalState,
				timer: {
					active: true,
					kind,
					label:
						typeof payload.label === 'string' && payload.label
							? payload.label
							: kind === 'stopwatch'
								? 'Stopwatch'
								: 'Timer',
					startedAtMs: typeof payload.startedAtMs === 'number' ? payload.startedAtMs : Date.now(),
					endsAtMs,
					pausedRemainingMs:
						typeof payload.pausedRemainingMs === 'number' ? payload.pausedRemainingMs : undefined,
					sourceId
				}
			};
			notify();
		};

		const offTimer = ctx.on('timer:state', applyTimerPayload);
		const offClockTimer = ctx.on('clock:timer-updated', applyTimerPayload);
		const offClockClear = ctx.on('clock:timer-clear', () => {
			if (!externalState.timer) return;
			externalState = { ...externalState, timer: null };
			notify();
		});
		const offLiveUpdate = ctx.on('live-activity:update', (payload: any) => {
			if (!payload || typeof payload !== 'object') return;
			const id = typeof payload.id === 'string' ? payload.id : '';
			if (id === 'recording' || id === 'capture-recording' || payload.kind === 'recording') {
				if (payload.active === false) {
					externalState = { ...externalState, recording: null };
				} else {
					externalState = {
						...externalState,
						recording: {
							active: true,
							startedAtMs:
								typeof payload.startedAtMs === 'number' ? payload.startedAtMs : Date.now(),
							label: typeof payload.label === 'string' && payload.label ? payload.label : 'Recording'
						}
					};
				}
				notify();
				return;
			}
			applyTimerPayload(payload);
		});

		return () => {
			offRecStart();
			offRecStop();
			offCapState();
			offTimer();
			offClockTimer();
			offClockClear();
			offLiveUpdate();
			externalState = { recording: null, timer: null };
			listeners.clear();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./LiveActivityPill.svelte').then((m) => m.default),
		panel: () => import('./LiveActivityPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		return {
			status: () => ({
				recording: externalState.recording,
				timer: externalState.timer,
				nextMeeting: ctx.useOptional<CalendarContract>('calendar')?.nextMeeting ?? null
			}),
			setRecording: (active: string, label?: string) => {
				const on = active === 'true' || active === '1' || active === 'on';
				externalState = {
					...externalState,
					recording: on ? { active: true, startedAtMs: Date.now(), label: label || 'Recording' } : null
				};
				notify();
				return { recording: externalState.recording };
			},
			setTimer: (secondsStr: string, label?: string) => {
				const secs = Number.parseInt(secondsStr, 10);
				if (!Number.isFinite(secs) || secs <= 0) {
					externalState = { ...externalState, timer: null };
					notify();
					return { timer: null };
				}
				const now = Date.now();
				externalState = {
					...externalState,
					timer: {
						active: true,
						kind: 'countdown',
						label: label || 'Timer',
						startedAtMs: now,
						endsAtMs: now + secs * 1000
					}
				};
				notify();
				return { timer: externalState.timer };
			},
			clearTimer: () => {
				externalState = { ...externalState, timer: null };
				notify();
				return { cleared: true };
			}
		};
	}
};

export default liveActivityModule;
