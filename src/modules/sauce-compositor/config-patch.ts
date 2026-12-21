/** Extracted from index.svelte.ts (pure refactor). */
import { parseBindActionFromString } from './mapping.ts';
import type {
	AnimationPatch,
	BindAction,
	BindSpec,
	InputPatch,
	LayoutPatch,
	OutputConfig,
	ShaderPatch,
	StatePatch
} from './types.ts';

export function buildThemeStatePatch(ev: Record<string, any>): StatePatch {
	const patch: StatePatch = {};
	const layout: LayoutPatch = {};
	const shaders: ShaderPatch = {};
	const animations: AnimationPatch = {};

	const colors = ev.colors && typeof ev.colors === 'object' ? ev.colors : undefined;
	if (typeof colors?.accent === 'string' && colors.accent.trim()) {
		layout.focus_ring_active_color = colors.accent.trim();
		layout.border_active_color = colors.accent.trim();
	}
	if (typeof colors?.surface === 'string' && colors.surface.trim()) {
		layout.background_color = colors.surface.trim();
	}
	if (typeof colors?.outline === 'string' && colors.outline.trim()) {
		layout.focus_ring_inactive_color = colors.outline.trim();
		layout.border_inactive_color = colors.outline.trim();
	}
	if (Object.keys(layout).length > 0) {
		patch.layout = layout;
	}

	const assets = ev.assets && typeof ev.assets === 'object' ? ev.assets : undefined;
	if (typeof assets?.['popup-open-shader'] === 'string') {
		shaders.window_open = assets['popup-open-shader'];
	}
	if (typeof assets?.['popup-close-shader'] === 'string') {
		shaders.window_close = assets['popup-close-shader'];
	}
	if (Object.keys(shaders).length > 0) {
		patch.shaders = shaders;
	}

	const motion = ev.motion && typeof ev.motion === 'object' ? ev.motion : undefined;
	if (typeof motion?.reduceMotion === 'boolean') {
		animations.off = motion.reduceMotion;
	}
	if (Object.keys(animations).length > 0) {
		patch.animations = animations;
	}
	return patch;

}

export function applyOutputPatch(
	current: readonly OutputConfig[],
	patch: {
		name: string;
		enabled?: boolean;
		mode?: string;
		scale?: number;
		x?: number;
		y?: number;
		transform?: string;
		vrr?: 'off' | 'on' | 'on-demand';
	}
): OutputConfig[] {
	const nextOutputs: OutputConfig[] = [...current];
	const idx = nextOutputs.findIndex((o) => o.name === patch.name);
	const existing: OutputConfig = idx >= 0 ? { ...nextOutputs[idx] } : { name: patch.name };
	if (typeof patch.enabled === 'boolean') existing.off = !patch.enabled;
	if (typeof patch.mode === 'string') existing.mode = patch.mode;
	if (typeof patch.scale === 'number') existing.scale = patch.scale;
	if (typeof patch.x === 'number') existing.position_x = Math.round(patch.x);
	if (typeof patch.y === 'number') existing.position_y = Math.round(patch.y);
	if (typeof patch.transform === 'string') existing.transform = patch.transform;
	if (patch.vrr === 'off') {
		existing.vrr = false;
		existing.vrr_on_demand = false;
	} else if (patch.vrr === 'on') {
		existing.vrr = true;
		existing.vrr_on_demand = false;
	} else if (patch.vrr === 'on-demand') {
		existing.vrr = true;
		existing.vrr_on_demand = true;
	}
	if (idx >= 0) nextOutputs[idx] = existing;
	else nextOutputs.push(existing);
	return nextOutputs;

}

export function buildBindSpec(spec: {
	key: string;
	action: string | BindAction;
	repeat?: boolean;
	allowWhenLocked?: boolean;
	cooldownMs?: number;
}): BindSpec {
					const bindAction: BindAction =
	typeof spec.action === 'string' ? parseBindActionFromString(spec.action) : spec.action;
					const bindSpec: BindSpec = {
	key: spec.key.trim(),
	action: bindAction,
	repeat: spec.repeat ?? true,
	allow_when_locked: Boolean(spec.allowWhenLocked),
	cooldown_ms: typeof spec.cooldownMs === 'number' ? spec.cooldownMs : null
					};
	return bindSpec;

}

export function buildAnimationsPatch(patch: { off?: boolean; slowdown?: number }): AnimationPatch {
	const animations: AnimationPatch = {};
	if (typeof patch.off === 'boolean') animations.off = patch.off;
	if (typeof patch.slowdown === 'number' && Number.isFinite(patch.slowdown)) {
		animations.slowdown = patch.slowdown;
	}
	return animations;

}

export function buildInputPatch(patch: Record<string, unknown>): InputPatch {
	const input: InputPatch = {};
	if (typeof patch.xkbLayout === 'string') input.xkb_layout = patch.xkbLayout;
	if (typeof patch.xkbVariant === 'string') input.xkb_variant = patch.xkbVariant;
	if (typeof patch.xkbOptions === 'string') input.xkb_options = patch.xkbOptions || null;
	if (typeof patch.repeatDelay === 'number') input.repeat_delay = Math.round(patch.repeatDelay);
	if (typeof patch.repeatRate === 'number') input.repeat_rate = Math.round(patch.repeatRate);
	if (typeof patch.focusFollowsMouse === 'boolean') input.focus_follows_mouse = patch.focusFollowsMouse;
	if (typeof patch.warpMouseToFocus === 'boolean') input.warp_mouse_to_focus = patch.warpMouseToFocus;
	if (typeof patch.touchpadTap === 'boolean') input.touchpad_tap = patch.touchpadTap;
	if (typeof patch.touchpadNaturalScroll === 'boolean') {
		input.touchpad_natural_scroll = patch.touchpadNaturalScroll;
	}
	if (typeof patch.touchpadDwt === 'boolean') input.touchpad_dwt = patch.touchpadDwt;
	if (typeof patch.mouseAccelSpeed === 'number') input.mouse_accel_speed = patch.mouseAccelSpeed;
	if (typeof patch.mouseNaturalScroll === 'boolean') {
		input.mouse_natural_scroll = patch.mouseNaturalScroll;
	}
	if (typeof patch.hotCornersOff === 'boolean') {
		input.hot_corners_off = patch.hotCornersOff;
	}
	return input;

}

