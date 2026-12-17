import { env, paths } from '#sys/desktop';
import { existsSync, mkdir, remove, writeText } from '#sys/fs';
import { exec } from '#sys/process';
import type { ModuleBehavior, ModuleContext } from '#host';
import { unrefNodeTimer } from '#host/env';

export type OobePresetId = 'desktop' | 'minimal-bar' | 'tablet';
export type OobeThemeStyle = 'glass' | 'ink' | 'paper' | 'slate';

export interface OobeModuleConfig {
	autoOpen?: boolean;
	autoOpenDelayMs?: number;
	sentinelPath?: string;
	stateDir?: string;
}

export interface OobeState {
	open: boolean;
	openSeq: number;
	step: number;
	preset: OobePresetId;
	theme: OobeThemeStyle;
	completed: boolean;
}

export interface OobeChoiceOption<T extends string> {
	readonly id: T;
	readonly title: string;
	readonly subtitle: string;
	readonly icon: string;
}

export const OOBE_PRESETS: ReadonlyArray<OobeChoiceOption<OobePresetId>> = [
	{
		id: 'desktop',
		title: 'Full Desktop',
		subtitle: 'Bar, Dock, Launcher, Dash & Control Center',
		icon: 'desktop_windows'
	},
	{
		id: 'minimal-bar',
		title: 'Minimal Bar',
		subtitle: 'Focused top bar & notifications without dock bloat',
		icon: 'horizontal_rule'
	},
	{
		id: 'tablet',
		title: 'Touch & 2-in-1',
		subtitle: 'Larger 44px touch targets & tablet ergonomics',
		icon: 'tablet_mac'
	}
];

export const OOBE_THEMES: ReadonlyArray<OobeChoiceOption<OobeThemeStyle>> = [
	{
		id: 'glass',
		title: 'Liquid Glass',
		subtitle: 'Translucent blur with dynamic wallpaper accent',
		icon: 'blur_on'
	},
	{
		id: 'ink',
		title: 'Ink Dark',
		subtitle: 'High-clarity dark OLED-friendly surface palette',
		icon: 'dark_mode'
	},
	{
		id: 'paper',
		title: 'Paper Light',
		subtitle: 'Crisp matte daylight surface with soft elevation',
		icon: 'light_mode'
	},
	{
		id: 'slate',
		title: 'Slate',
		subtitle: 'Cool neutral opaque surfaces for distraction-free focus',
		icon: 'contrast'
	}
];

export interface CompositorSnippetInfo {
	readonly compositor: 'niri' | 'hyprland' | 'wayland';
	readonly configPath: string;
	readonly includeLine: string;
}

/** Resolves the sentinel path used to remember first-run completion cleanly. */
export function resolveSentinelPath(config?: OobeModuleConfig | null): string {
	const explicit = config?.sentinelPath?.trim();
	if (explicit) return explicit;
	const dir = config?.stateDir?.trim();
	if (dir) return `${dir.replace(/\/+$/, '')}/.oobe-done`;
	return paths.config('shell', '.oobe-done');
}

/** Returns true if OOBE has already been completed or dismissed permanently. */
export function isOobeCompleted(config?: OobeModuleConfig | null): boolean {
	try {
		return existsSync(resolveSentinelPath(config));
	} catch {
		return false;
	}
}

/** Detects the running compositor and returns its drop-in include snippet. */
export function getCompositorIncludeSnippet(compositorId?: string | null): CompositorSnippetInfo {
	const raw = (compositorId || '').trim().toLowerCase();
	const currentDesktop = (env.get('XDG_CURRENT_DESKTOP') ?? '').toLowerCase();
	const resolved =
		raw ||
		(env.get('HYPRLAND_INSTANCE_SIGNATURE') || currentDesktop.includes('hyprland')
			? 'hyprland'
			: env.get('SAUCE_COMPOSITOR_SOCKET') || currentDesktop.includes('sauce-compositor')
				? 'sauce-compositor'
				: env.get('NIRI_SOCKET') || currentDesktop.includes('niri')
					? 'niri'
					: 'wayland');

	if (resolved.includes('hypr')) {
		return {
			compositor: 'hyprland',
			configPath: '~/.config/hypr/hyprland.conf',
			includeLine: 'source = ~/.config/hypr/sauce.conf'
		};
	}
	if (resolved.includes('sauce-compositor')) {
		return {
			compositor: 'niri',
			configPath: '~/.config/sauce-compositor/state.json',
			includeLine: 'JSON-RPC IPC active ($SAUCE_COMPOSITOR_SOCKET)'
		};
	}
	return {
		compositor: resolved.includes('niri') ? 'niri' : 'wayland',
		configPath: '~/.config/niri/config.kdl',
		includeLine: 'include "sauce/sauce.kdl"'
	};
}

let activeCtx: ModuleContext<OobeModuleConfig> | null = null;
let autoOpenTimer: ReturnType<typeof setTimeout> | null = null;
let state: OobeState = {
	open: false,
	openSeq: 0,
	step: 0,
	preset: 'desktop',
	theme: 'glass',
	completed: false
};
const listeners = new Set<(next: OobeState) => void>();

function notify(): void {
	const snap = { ...state };
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate subscriber errors
		}
	}
	activeCtx?.setSurfaceActive?.(snap.open || autoOpenTimer !== null);
	activeCtx?.emit('oobe:state', snap);
}

export function getOobeContext(): ModuleContext<OobeModuleConfig> | null {
	return activeCtx;
}

export function getOobeState(): OobeState {
	return { ...state };
}

export function subscribeOobeState(cb: (next: OobeState) => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function openOobe(step = 0): OobeState {
	const clamped = Math.max(0, Math.min(3, Math.trunc(step)));
	state = {
		...state,
		open: true,
		openSeq: state.openSeq + 1,
		step: clamped
	};
	notify();
	return { ...state };
}

export function closeOobe(): OobeState {
	if (!state.open) return { ...state };
	state = { ...state, open: false };
	notify();
	return { ...state };
}

export function toggleOobe(): OobeState {
	return state.open ? closeOobe() : openOobe(0);
}

export function setOobeStep(step: number): OobeState {
	const clamped = Math.max(0, Math.min(3, Math.trunc(step)));
	if (state.step === clamped) return { ...state };
	state = { ...state, step: clamped };
	notify();
	return { ...state };
}

export function selectOobePreset(
	preset: OobePresetId,
	explicitCtx?: ModuleContext<OobeModuleConfig> | null
): OobeState {
	state = { ...state, preset };
	const ctx = explicitCtx ?? activeCtx;
	ctx?.emit('oobe:preset-selected', { preset });
	notify();
	return { ...state };
}

export function selectOobeTheme(
	theme: OobeThemeStyle,
	explicitCtx?: ModuleContext<OobeModuleConfig> | null
): OobeState {
	state = { ...state, theme };
	const ctx = explicitCtx ?? activeCtx;
	ctx?.emit('theme:set-style', { style: theme, notify: false });
	notify();
	return { ...state };
}

export async function completeOobe(
	opts: {
		disableModule?: boolean;
		preset?: OobePresetId;
		theme?: OobeThemeStyle;
		config?: OobeModuleConfig | null;
	} = {}
): Promise<OobeState> {
	const cfg = opts.config ?? activeCtx?.config;
	const sentinel = resolveSentinelPath(cfg);
	const slash = sentinel.lastIndexOf('/');
	if (slash > 0) {
		await mkdir(sentinel.slice(0, slash), { recursive: true });
	}
	const chosenPreset = opts.preset ?? state.preset;
	const chosenTheme = opts.theme ?? state.theme;
	await writeText(
		sentinel,
		JSON.stringify(
			{
				completedAt: new Date().toISOString(),
				preset: chosenPreset,
				theme: chosenTheme
			},
			null,
			2
		) + '\n'
	);
	state = {
		...state,
		open: false,
		completed: true,
		preset: chosenPreset,
		theme: chosenTheme
	};
	notify();
	activeCtx?.emit('oobe:completed', {
		preset: chosenPreset,
		theme: chosenTheme,
		disableModule: Boolean(opts.disableModule)
	});
	if (opts.disableModule) {
		void exec(['sauce', 'module', 'disable', 'oobe']).catch(() => {});
	}
	return { ...state };
}

export async function resetOobe(config?: OobeModuleConfig | null): Promise<OobeState> {
	const cfg = config ?? activeCtx?.config;
	const sentinel = resolveSentinelPath(cfg);
	if (existsSync(sentinel)) {
		await remove(sentinel);
	}
	state = { ...state, completed: false, step: 0 };
	notify();
	activeCtx?.emit('oobe:reset', {});
	return { ...state };
}

export const oobeModule: ModuleBehavior<OobeModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		const completed = isOobeCompleted(ctx.config);
		state = {
			...state,
			open: false,
			step: 0,
			completed
		};

		const offOpen = ctx.on('oobe:open', () => {
			openOobe(0);
		});
		const offClose = ctx.on('oobe:close', () => {
			closeOobe();
		});
		const offToggle = ctx.on('oobe:toggle', () => {
			toggleOobe();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			closeOobe();
		});

		if (ctx.config?.autoOpen !== false && !completed) {
			const delayMs =
				typeof ctx.config?.autoOpenDelayMs === 'number' && ctx.config.autoOpenDelayMs >= 0
					? ctx.config.autoOpenDelayMs
					: 450;
			autoOpenTimer = setTimeout(() => {
				autoOpenTimer = null;
				if (activeCtx === ctx && !isOobeCompleted(ctx.config)) {
					openOobe(0);
				} else {
					activeCtx?.setSurfaceActive?.(state.open);
				}
			}, delayMs);
			unrefNodeTimer(autoOpenTimer);
		}
		ctx.setSurfaceActive?.(state.open || autoOpenTimer !== null);

		return () => {
			if (autoOpenTimer !== null) {
				clearTimeout(autoOpenTimer);
				autoOpenTimer = null;
			}
			offOpen();
			offClose();
			offToggle();
			offCloseAll();
			state = {
				...state,
				open: false,
				step: 0
			};
			listeners.clear();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		overlay: () => import('./OobeOverlay.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		return {
			open: () => openOobe(0),
			close: () => closeOobe(),
			toggle: () => toggleOobe(),
			status: () => ({ ...getOobeState(), completed: isOobeCompleted(ctx.config) }),
			complete: (disableArg?: string) =>
				completeOobe({
					config: ctx.config,
					disableModule: disableArg === 'disable' || disableArg === 'true'
				}),
			reset: () => resetOobe(ctx.config)
		};
	}
};

export default oobeModule;
