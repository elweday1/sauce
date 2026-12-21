import { getAllProps } from '#sys/dbus';
import { seat, type DesktopKeyboardLockStates } from '#sys/desktop';
import { SignalScope } from '#ui/surface';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface KeyboardModuleConfig {
	alwaysShow?: boolean;
}

let activeCtx: ModuleContext<KeyboardModuleConfig> | null = null;
let fallbackLocale1Layouts: string[] = [];
let inFlightLocale1Probe: Promise<string[]> | null = null;

/** Returns the active module context while the keyboard module is started. */
export function getKeyboardContext(): ModuleContext<KeyboardModuleConfig> | null {
	return activeCtx;
}

/** Returns the most recently probed `org.freedesktop.locale1` layouts snapshot. */
export function getCachedLocale1Layouts(): string[] {
	return fallbackLocale1Layouts;
}

/** Reads configured XKB layouts from `org.freedesktop.locale1` D-Bus as a compositor-independent fallback. */
export function probeLocale1LayoutsAsync(): Promise<string[]> {
	if (inFlightLocale1Probe) return inFlightLocale1Probe;
	inFlightLocale1Probe = (async () => {
		try {
			const props = await getAllProps({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			const list = String(props?.X11Layout ?? '')
				.split(',')
				.map((s) => s.trim().toUpperCase())
				.filter(Boolean);
			fallbackLocale1Layouts = list;
			return list;
		} catch {
			return fallbackLocale1Layouts;
		} finally {
			inFlightLocale1Probe = null;
		}
	})();
	return inFlightLocale1Probe;
}

const KNOWN_LAYOUT_CODES: ReadonlyArray<[RegExp, string]> = [
	[/\b(english|us|uk|british|american|dvorak|colemak)\b/i, 'EN'],
	[/\b(arabic|ara)\b|عرب/i, 'AR'],
	[/\b(french|français|azerty)\b/i, 'FR'],
	[/\b(german|deutsch|qwertz)\b/i, 'DE'],
	[/\b(spanish|español)\b/i, 'ES'],
	[/\b(russian)\b|русск/i, 'RU'],
	[/\b(japanese)\b|日本語/i, 'JA'],
	[/\b(chinese)\b|中文/i, 'ZH'],
	[/\b(korean)\b|한국어/i, 'KO'],
	[/\b(italian|italiano)\b/i, 'IT'],
	[/\b(portuguese|português)\b/i, 'PT'],
	[/\b(turkish|türkçe)\b/i, 'TR'],
	[/\b(polish|polski)\b/i, 'PL'],
	[/\b(dutch|nederlands)\b/i, 'NL'],
	[/\b(swedish|svenska)\b/i, 'SV'],
	[/\b(ukrainian)\b|україн/i, 'UK'],
	[/\b(hebrew)\b|עבר/i, 'HE'],
	[/\b(persian|farsi)\b|فارس/i, 'FA'],
	[/\b(greek)\b|ελλην/i, 'EL']
];

/** Formats an XKB layout display name into a crisp 2-3 letter bar code (e.g. `English (US)` -> `EN`). */
export function formatLayoutShortCode(layoutName: string): string {
	const trimmed = String(layoutName ?? '').trim();
	if (!trimmed) return 'KB';
	for (const [pattern, code] of KNOWN_LAYOUT_CODES) {
		if (pattern.test(trimmed)) return code;
	}
	const letters = trimmed.replace(/[^A-Za-z]/g, '');
	return (letters.slice(0, 2) || trimmed.slice(0, 2)).toUpperCase();
}

const LOCK_INDICATORS = [
	{
		stateKey: 'capsLock' as const,
		id: 'caps-lock',
		icon: 'keyboard_capslock',
		label: 'Caps Lock'
	},
	{
		stateKey: 'numLock' as const,
		id: 'num-lock',
		icon: 'dialpad',
		label: 'Num Lock'
	},
	{
		stateKey: 'scrollLock' as const,
		id: 'scroll-lock',
		icon: 'swap_vert',
		label: 'Scroll Lock'
	}
] as const;

function watchKeyboardLockStates(ctx: ModuleContext<KeyboardModuleConfig>): () => void {
	const rootScope = new SignalScope();

	const emitters = LOCK_INDICATORS.map((item) => {
		const emitLock = ctx.register?.('toast', {
			id: item.id,
			kind: 'info',
			icon: item.icon,
			label: item.label,
			durationMs: 1400,
			singleton: true
		});
		if (emitLock) rootScope.add(() => emitLock.dispose());
		return { ...item, emitLock };
	});

	let prev: DesktopKeyboardLockStates = seat.getKeyboardLockStates();
	rootScope.add(
		seat.subscribeKeyboardLockStates((next) => {
			for (const item of emitters) {
				const prevVal = prev[item.stateKey];
				const nextVal = next[item.stateKey];
				if (nextVal === null) continue;
				if (prevVal !== null && nextVal !== prevVal) {
					const payload = {
						displayText: `${item.label} ${nextVal ? 'On' : 'Off'}`,
						muted: !nextVal
					};
					if (item.emitLock) {
						item.emitLock(payload);
					} else {
						ctx.emit?.('toast', {
							id: item.id,
							kind: 'info',
							icon: item.icon,
							label: item.label,
							durationMs: 1400,
							...payload
						});
					}
				}
			}
			prev = next;
		})
	);

	return () => {
		rootScope.dispose();
	};
}

function normalizeLayoutIdx(idx: unknown, length: number): number {
	if (length <= 0) return 0;
	const n = typeof idx === 'number' ? idx : Number(idx);
	return Number.isInteger(n) && n >= 0 && n < length ? n : 0;
}

export const keyboardModule: ModuleBehavior<KeyboardModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		const unwatchLocks = watchKeyboardLockStates(ctx);
		void probeLocale1LayoutsAsync();
		return () => {
			unwatchLocks();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./KeyboardPill.svelte').then((m) => m.default),
		tile: () => import('./KeyboardTile.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		let liveNames: string[] = [];
		let liveIdx = 0;
		let unsubUpdate: (() => void) | null = null;
		let unsubDispose: (() => void) | null = null;

		const offState = ctx.on<{ keyboardLayouts?: string[]; keyboardLayoutIdx?: number }>(
			'wm:state',
			(d, ev) => {
				unsubUpdate?.();
				unsubDispose?.();
				liveNames = Array.isArray(d?.keyboardLayouts) ? d.keyboardLayouts : [];
				liveIdx = normalizeLayoutIdx(d?.keyboardLayoutIdx, liveNames.length);
				unsubUpdate = ev.onUpdate((next) => {
					liveNames = Array.isArray(next?.keyboardLayouts) ? next.keyboardLayouts : [];
					liveIdx = normalizeLayoutIdx(next?.keyboardLayoutIdx, liveNames.length);
				});
				unsubDispose = ev.onDispose(() => {
					liveNames = [];
					liveIdx = 0;
					unsubUpdate = null;
					unsubDispose = null;
				});
			}
		);
		ctx.scope?.add(() => {
			offState();
			unsubUpdate?.();
			unsubDispose?.();
			unsubUpdate = null;
			unsubDispose = null;
		});

		return {
			status: () => {
				const hasLive = liveNames.length > 0;
				const names = hasLive ? liveNames : fallbackLocale1Layouts;
				const currentIdx = hasLive ? liveIdx : 0;
				return {
					available: names.length > 0,
					canSwitch: hasLive,
					names,
					currentIdx,
					currentName: names[currentIdx] ?? ''
				};
			},
			next: async () => {
				ctx.emit('wm:switch-keyboard', {});
				const nextIdx = liveNames.length > 0 ? (liveIdx + 1) % liveNames.length : 0;
				return {
					currentIdx: nextIdx,
					currentName: liveNames[nextIdx] ?? ''
				};
			},
			switchTo: async (idxStr: string) => {
				const trimmed = String(idxStr ?? '').trim();
				if (!/^\d+$/.test(trimmed)) {
					throw new Error(`Invalid keyboard layout index "${idxStr}"`);
				}
				const idx = Number.parseInt(trimmed, 10);
				if (liveNames.length > 0 && idx >= liveNames.length) {
					throw new Error(
						`Keyboard layout index ${idx} out of range (0..${liveNames.length - 1})`
					);
				}
				ctx.emit('wm:switch-keyboard', { index: idx });
				return {
					currentIdx: idx,
					currentName: liveNames[idx] ?? ''
				};
			}
		};
	}
};

export default keyboardModule;
