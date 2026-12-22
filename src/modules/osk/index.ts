import type { InputModeContract } from './deps.types.ts';
import {
	bindEvents,
	createModuleSlot,
	createStateChannel,
	type IpcActionMetaMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';
import {
	purposeToLayout,
	resolveKeyCommit,
	type OskKeyDef,
	type OskLayoutId,
	type OskMode,
	type ShiftState
} from './layouts.ts';

export interface OskModuleConfig {
	/** Automatically open when a text input activates on touch/tablet mode (default `true`). */
	autoShow?: boolean;
	/** Auto-show on text-input activation even outside tablet mode (default `false`). */
	alwaysAutoShow?: boolean;
	/** Preferred initial hand layout mode (`'full'` or `'split'`, default `'full'`). */
	defaultMode?: OskMode;
	/** Automatically switch to Split-Hand mode on landscape tablet displays (default `true`). */
	autoSplitInLandscape?: boolean;
	/** Reserve compositor exclusive zone once the floating deck finishes sliding in (default `false`). */
	reserveSpaceWhenSettled?: boolean;
	/** Key height multiplier in compact/large layouts (default `1`). */
	scale?: number;
	/** Override native binary path (intended for tests). */
	binaryPath?: string;
}

export interface OskStateSnapshot {
	readonly visible: boolean;
	readonly available: boolean;
	readonly inputMethodSupported: boolean;
	readonly virtualKeyboardSupported: boolean;
	readonly inputMethodActive: boolean;
	readonly purpose: number;
	readonly mode: OskMode;
	readonly layout: OskLayoutId;
	readonly shift: ShiftState;
	readonly ctrl: boolean;
	readonly alt: boolean;
}

interface NativeOskEvent {
	readonly type?: string;
	readonly inputMethod?: boolean;
	readonly virtualKeyboard?: boolean;
	readonly purpose?: number;
	readonly hint?: number;
	readonly fresh?: boolean;
}

const DEACTIVATE_DEBOUNCE_MS = 150;
const SHIFT_DOUBLE_TAP_MS = 420;

const slot = createModuleSlot<OskModuleConfig>();
let daemon: NdjsonDaemonHandle | null = null;
let manualPinned = false;
let dismissedForCurrentInput = false;
let userModeOverride = false;
let lastShiftTapAt = 0;
let deactivateTimer: ReturnType<typeof setTimeout> | null = null;

function createInitialState(available = false, mode: OskMode = 'full'): OskStateSnapshot {
	return {
		visible: false,
		available,
		inputMethodSupported: false,
		virtualKeyboardSupported: false,
		inputMethodActive: false,
		purpose: 0,
		mode,
		layout: 'alpha',
		shift: 'off',
		ctrl: false,
		alt: false
	};
}

const channel = createStateChannel<OskStateSnapshot>(createInitialState(), (snap) => {
	slot.get()?.emit('osk:state', snap);
});

function clearDeactivateTimer(): void {
	if (deactivateTimer !== null) {
		clearTimeout(deactivateTimer);
		deactivateTimer = null;
	}
}

export const getOskContext = slot.get;
export const getOskState = channel.get;
export const subscribeOskState = channel.subscribe;

function sendDaemonCommand(payload: Record<string, unknown>): boolean {
	if (!daemon || !daemon.running) return false;
	daemon.sendLine(JSON.stringify(payload));
	return true;
}

/**
 * Returns whether an `activate` signal should auto-open the OSK.
 * Requires true tablet mode unless `alwaysAutoShow` is enabled, so touchscreen
 * laptops with a physical keyboard attached never open uninvited.
 */
export function shouldAutoShowOsk(
	tabletMode: boolean,
	_hasTouch: boolean,
	cfg?: OskModuleConfig
): boolean {
	if (cfg?.autoShow === false) return false;
	if (cfg?.alwaysAutoShow === true) return true;
	return Boolean(tabletMode);
}

function shouldAutoShow(ctx: ModuleContext<OskModuleConfig> | null): boolean {
	if (!ctx) return false;
	const inputMode = ctx.useOptional<InputModeContract>('input-mode');
	return shouldAutoShowOsk(Boolean(inputMode?.tabletMode), Boolean(inputMode?.hasTouch), ctx.config);
}

/**
 * Resolves the automatic OSK mode (`'full'` vs `'split'`) for the active display geometry.
 */
export function resolveAutoMode(
	monitorWidth: number,
	monitorHeight: number,
	tabletMode: boolean,
	cfg?: OskModuleConfig
): OskMode {
	if (cfg?.defaultMode === 'split') return 'split';
	if (
		cfg?.autoSplitInLandscape !== false &&
		tabletMode &&
		monitorWidth > monitorHeight &&
		monitorWidth >= 900
	) {
		return 'split';
	}
	return 'full';
}

/**
 * Updates `state.mode` automatically from monitor geometry + tablet mode unless overridden by user.
 */
export function syncAutoOskMode(monitorWidth: number, monitorHeight: number): OskMode {
	const cur = channel.get();
	if (userModeOverride) return cur.mode;
	const inputMode = slot.use<InputModeContract>('input-mode');
	const next = resolveAutoMode(
		monitorWidth,
		monitorHeight,
		Boolean(inputMode?.tabletMode),
		slot.get()?.config
	);
	if (next !== cur.mode) channel.set({ mode: next });
	return next;
}

export function showOsk(pinned = true): OskStateSnapshot {
	clearDeactivateTimer();
	dismissedForCurrentInput = false;
	if (pinned) manualPinned = true;
	const cur = channel.get();
	return cur.visible ? cur : channel.set({ visible: true });
}

export function hideOsk(): OskStateSnapshot {
	clearDeactivateTimer();
	manualPinned = false;
	const cur = channel.get();
	dismissedForCurrentInput = cur.inputMethodActive;
	if (cur.visible || cur.ctrl || cur.alt || cur.shift === 'once') {
		return channel.set({
			visible: false,
			ctrl: false,
			alt: false,
			shift: cur.shift === 'once' ? 'off' : cur.shift
		});
	}
	return cur;
}

export function toggleOsk(): OskStateSnapshot {
	return channel.get().visible ? hideOsk() : showOsk(true);
}

export function setOskMode(mode: OskMode, userInitiated = true): OskStateSnapshot {
	if (userInitiated) userModeOverride = true;
	const cur = channel.get();
	return cur.mode !== mode ? channel.set({ mode }) : cur;
}

export function toggleOskMode(): OskStateSnapshot {
	return setOskMode(channel.get().mode === 'split' ? 'full' : 'split', true);
}

export function setOskLayout(layout: OskLayoutId): OskStateSnapshot {
	const cur = channel.get();
	return cur.layout !== layout ? channel.set({ layout }) : cur;
}

export function cycleShift(): OskStateSnapshot {
	const now = Date.now();
	const cur = channel.get();
	const next: ShiftState =
		cur.shift === 'off'
			? 'once'
			: cur.shift === 'once' && now - lastShiftTapAt <= SHIFT_DOUBLE_TAP_MS
				? 'caps'
				: 'off';
	lastShiftTapAt = now;
	return channel.set({ shift: next });
}

export function toggleCtrl(): OskStateSnapshot {
	return channel.set({ ctrl: !channel.get().ctrl });
}

export function toggleAlt(): OskStateSnapshot {
	return channel.set({ alt: !channel.get().alt });
}

export function commitText(text: string, mods = 0): boolean {
	if (!text) return false;
	return sendDaemonCommand({ cmd: 'commit', text, mods });
}

export function sendKeycode(code: number, mods = 0): boolean {
	if (!Number.isInteger(code) || code <= 0) return false;
	return sendDaemonCommand({ cmd: 'key', code, mods });
}

export function pressOskKey(key: OskKeyDef): void {
	switch (key.kind) {
		case 'hide':
			hideOsk();
			return;
		case 'mode':
			toggleOskMode();
			return;
		case 'shift':
			cycleShift();
			return;
		case 'mod-ctrl':
			toggleCtrl();
			return;
		case 'mod-alt':
			toggleAlt();
			return;
		case 'layout':
			if (key.targetLayout) {
				setOskLayout(key.targetLayout);
				return;
			}
			break;
	}

	const cur = channel.get();
	const action = resolveKeyCommit(key, {
		shift: cur.shift,
		ctrl: cur.ctrl,
		alt: cur.alt
	});
	if (!action) return;

	if (action.type === 'commit' && action.text !== undefined) {
		commitText(action.text, action.modMask);
	} else if (action.type === 'key' && action.keycode) {
		sendKeycode(action.keycode, action.modMask);
	}

	if (action.resetOneShot && (cur.shift === 'once' || cur.ctrl || cur.alt)) {
		channel.set({
			shift: cur.shift === 'once' ? 'off' : cur.shift,
			ctrl: false,
			alt: false
		});
	}
}

function handleDaemonMessage(msg: NativeOskEvent): void {
	if (!msg || typeof msg !== 'object') return;
	if (msg.type === 'ready') {
		const im = Boolean(msg.inputMethod);
		const vk = Boolean(msg.virtualKeyboard);
		channel.set({
			inputMethodSupported: im,
			virtualKeyboardSupported: vk,
			available: im || vk
		});
		return;
	}

	if (msg.type === 'activate') {
		clearDeactivateTimer();
		const cur = channel.get();
		const purpose = Number(msg.purpose ?? 0) || 0;
		const isFresh = msg.fresh !== false;
		const nextLayout = isFresh ? purposeToLayout(purpose) : cur.layout;
		const openNow =
			cur.visible || (isFresh && !dismissedForCurrentInput && shouldAutoShow(slot.get()));
		channel.set({
			inputMethodActive: true,
			purpose,
			layout: nextLayout,
			visible: openNow
		});
		return;
	}

	if (msg.type === 'deactivate') {
		clearDeactivateTimer();
		deactivateTimer = setTimeout(() => {
			deactivateTimer = null;
			dismissedForCurrentInput = false;
			const cur = channel.get();
			channel.set({
				inputMethodActive: false,
				visible: manualPinned ? cur.visible : false,
				ctrl: false,
				alt: false,
				shift: cur.shift === 'once' ? 'off' : cur.shift
			});
		}, DEACTIVATE_DEBOUNCE_MS);
	}
}

export const oskModule: ModuleBehavior<OskModuleConfig> = {
	start(ctx) {
		clearDeactivateTimer();
		const unbind = slot.bind(ctx);
		manualPinned = false;
		dismissedForCurrentInput = false;
		userModeOverride = false;
		const bin = ctx.config?.binaryPath?.trim() || findNativeBinary('osk');
		const initialMode: OskMode = ctx.config?.defaultMode === 'split' ? 'split' : 'full';

		if (bin) {
			daemon = spawnNdjsonDaemon({
				argv: [bin],
				quitCommand: 'quit',
				onMessage: (msg) => handleDaemonMessage(msg as NativeOskEvent)
			});
		}

		const offEvents = bindEvents(ctx, {
			'osk:show': () => showOsk(true),
			'osk:hide': () => hideOsk(),
			'osk:toggle': () => toggleOsk(),
			'surface:close-all': () => hideOsk()
		});

		channel.set(createInitialState(Boolean(bin), initialMode));

		return () => {
			clearDeactivateTimer();
			offEvents();
			daemon?.stop();
			daemon = null;
			manualPinned = false;
			dismissedForCurrentInput = false;
			userModeOverride = false;
			channel.reset(true);
			unbind();
		};
	},
	surfaces: {
		overlay: () => import('./OskOverlay.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const handlers = {
			show: () => showOsk(true),
			hide: () => hideOsk(),
			toggle: () => toggleOsk(),
			status: () => getOskState(),
			setMode: (mode?: string) => {
				const m = (mode ?? '').trim();
				if (m === 'toggle') return toggleOskMode();
				if (m === 'full' || m === 'split') return setOskMode(m, true);
				return getOskState();
			},
			setLayout: (layout?: string) => {
				const l = (layout ?? '').trim();
				if (l === 'alpha' || l === 'symbols' || l === 'symbols2' || l === 'numeric') {
					return setOskLayout(l);
				}
				return getOskState();
			},
			commit: (text = '') => ({ ok: commitText(text) }),
			key: (code?: string, mods?: string) => ({
				ok: sendKeycode(Number(code ?? 0), Number(mods ?? 0) || 0)
			})
		};

		const meta: IpcActionMetaMap = {
			show: { label: 'Show Keyboard', description: 'Show the on-screen keyboard', bindable: true },
			hide: { label: 'Hide Keyboard', description: 'Hide the on-screen keyboard', bindable: true },
			toggle: {
				label: 'Toggle Keyboard',
				description: 'Toggle the on-screen keyboard',
				bindable: true,
				phrases: ['toggle keyboard', 'on-screen keyboard', 'osk']
			},
			status: { label: 'Keyboard Status', description: 'Read current OSK state', bindable: false },
			setMode: {
				label: 'Set Keyboard Mode',
				description: 'Switch between full, split, or toggle mode',
				argsHint: '<full|split|toggle>',
				bindable: true
			},
			setLayout: {
				label: 'Set Keyboard Layout',
				description: 'Switch OSK layout page',
				argsHint: '<alpha|symbols|symbols2|numeric>',
				bindable: true
			},
			commit: {
				label: 'Commit Text',
				description: 'Commit UTF-8 text to focused text input',
				argsHint: '<text>',
				bindable: false
			},
			key: {
				label: 'Send Keycode',
				description: 'Send evdev keycode and modifier bitmask',
				argsHint: '<keycode> [mods]',
				bindable: false
			}
		};

		if (typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(handlers, 'osk', meta);
			return {};
		}
		return handlers;
	}
};

export default oskModule;
