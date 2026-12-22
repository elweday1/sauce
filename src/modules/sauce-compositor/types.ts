/**
 * Self-contained types for the Tier-1 `sauce-compositor` provider module.
 *
 * Satisfies every consumer `CompositorContract` slice while adding typed live JSON-RPC
 * configuration state (`CompositorState`, `StatePatch`, `BindSpec`, `WindowRule`, `LayerRule`)
 * matching `sauce-compositor-ipc/src/state_config.rs` with zero KDL.
 */

export type WorkspaceId = number | string;
export type WindowId = number | string;

export type OutputTransform =
	| 'normal'
	| '90'
	| '180'
	| '270'
	| 'flipped'
	| 'flipped-90'
	| 'flipped-180'
	| 'flipped-270';

export interface OutputMode {
	readonly width: number;
	readonly height: number;
	readonly refreshHz: number;
	readonly preferred: boolean;
	readonly current: boolean;
}

export interface OutputInfo {
	readonly name: string;
	readonly make: string;
	readonly model: string;
	readonly serial: string;
	readonly edidKey: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	readonly refreshHz: number;
	readonly transform: OutputTransform;
	readonly vrrSupported: boolean;
	readonly vrrEnabled: boolean;
	readonly focused: boolean;
	readonly enabled: boolean;
	readonly modes: OutputMode[];
}

export interface WorkspaceInfo {
	readonly id: WorkspaceId;
	readonly idx: number;
	readonly name: string | null;
	readonly output: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly urgent: boolean;
	readonly windowCount: number;
	readonly layoutMode?: WorkspaceLayoutMode;
	readonly hidden?: boolean;
}

export interface WindowInfo {
	readonly id: WindowId;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId: WorkspaceId | null;
	readonly output: string | null;
	readonly focused: boolean;
	readonly floating: boolean;
	readonly fullscreen: boolean;
	readonly urgent: boolean;
	readonly sticky?: boolean;
	readonly aboveFullscreen?: boolean;
	readonly minimized?: boolean;
	readonly parentId?: WindowId | null;
	readonly isModal?: boolean;
	readonly isPopupLike?: boolean;
	readonly pid?: number;
	readonly iconName?: string | null;
}

export interface CastSessionInfo {
	readonly streamId: number;
	readonly sessionId?: number;
	readonly kind: 'window' | 'output' | 'nothing';
	readonly targetId: WindowId | null;
	readonly output: string | null;
	readonly isActive: boolean;
	readonly isDynamicTarget: boolean;
	readonly pid?: number;
}

export interface KeybindEntry {
	readonly combo: string;
	readonly action: string;
	readonly description?: string;
	readonly category: string;
	readonly allowWhenLocked?: boolean;
}

export interface VisibleWindowRect {
	readonly id: string;
	readonly title: string;
	readonly appId: string;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	readonly floating?: boolean;
	readonly focused?: boolean;
}

export interface CompositorOriginRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface CompositorOverviewFacet {
	readonly isOpen: boolean;
	toggle(): Promise<void>;
	open(): Promise<void>;
	close(): Promise<void>;
}

export interface CompositorKeyboardLayoutsFacet {
	readonly names: string[];
	readonly currentIdx: number;
	readonly currentName: string;
	switchNext(): Promise<void>;
	switchTo(idx: number): Promise<void>;
}

export interface CompositorOutputConfigFacet {
	setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void>;
	setScale(output: string, scale: number): Promise<void>;
	setTransform(output: string, transform: OutputTransform): Promise<void>;
	setVrr(output: string, enabled: boolean, onDemand?: boolean): Promise<void>;
	setPosition(output: string, x: number, y: number): Promise<void>;
	setEnabled(output: string, enabled: boolean): Promise<void>;
}

export interface CompositorScreencastFacet {
	readonly casts: CastSessionInfo[];
	setDynamicCastWindow(id?: WindowId): Promise<void>;
	setDynamicCastOutput(name?: string): Promise<void>;
	clearDynamicCast(): Promise<void>;
	stopCast?(sessionId: number): Promise<void>;
}

export interface CompositorColorPickerFacet {
	pickColor(): Promise<string | null>;
}

export interface CompositorWindowCaptureFacet {
	pickWindow(): Promise<string | null>;
	screenshotWindow(windowId: string, path: string): Promise<boolean>;
	listVisibleWindowRects?(output: string): Promise<VisibleWindowRect[]>;
}

export interface CompositorKeybindsFacet {
	listKeybinds(): Promise<KeybindEntry[]>;
}

export interface CompositorLaunchOriginsFacet {
	registerLaunchOrigin(opts: {
		token?: string;
		appId?: string;
		output?: string;
		rect: CompositorOriginRect;
		ttlMs?: number;
	}): Promise<void>;
	setAppOrigin(appId: string, rect: CompositorOriginRect, output?: string): Promise<void>;
	clearAppOrigin(appId: string, output?: string): Promise<void>;
}

export interface CompositorSessionFacet {
	quit(): Promise<void>;
}

/* ---------- Sauce Compositor Live JSON-RPC State Schema ---------- */

export interface StrutsConfig {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

export interface LayoutConfig {
	gaps: number;
	center_focused_column: 'never' | 'always' | 'on-overflow' | string;
	always_center_single_column: boolean;
	prefer_no_csd: boolean;
	default_column_width: number | null;
	preset_column_widths: number[];
	focus_ring_enabled: boolean;
	focus_ring_width: number;
	focus_ring_active_color: string;
	focus_ring_inactive_color: string;
	border_enabled: boolean;
	border_width: number;
	border_active_color: string;
	border_inactive_color: string;
	shadow_enabled: boolean;
	shadow_softness: number;
	shadow_spread: number;
	shadow_offset_x: number;
	shadow_offset_y: number;
	shadow_color: string;
	background_color: string;
	struts: StrutsConfig;
	tab_indicator_enabled: boolean;
}

export interface LayoutPatch {
	gaps?: number;
	center_focused_column?: 'never' | 'always' | 'on-overflow' | string;
	always_center_single_column?: boolean;
	prefer_no_csd?: boolean;
	default_column_width?: number | null;
	preset_column_widths?: number[];
	focus_ring_enabled?: boolean;
	focus_ring_width?: number;
	focus_ring_active_color?: string;
	focus_ring_inactive_color?: string;
	border_enabled?: boolean;
	border_width?: number;
	border_active_color?: string;
	border_inactive_color?: string;
	shadow_enabled?: boolean;
	shadow_softness?: number;
	shadow_spread?: number;
	shadow_offset_x?: number;
	shadow_offset_y?: number;
	shadow_color?: string;
	background_color?: string;
	struts?: StrutsConfig;
	tab_indicator_enabled?: boolean;
}

export type GestureDevice = 'touchpad' | 'touchscreen' | 'any';
export type GestureKind = 'swipe' | 'edge_swipe';
export type GestureDirection = 'up' | 'down' | 'left' | 'right';
export type GestureEdge = 'top' | 'bottom' | 'left' | 'right';
export type GesturePhase = 'begin' | 'update' | 'end' | 'cancel';
export type BuiltInGestureAction =
	| 'view_scroll'
	| 'workspace_switch'
	| 'overview_toggle'
	| 'close_window'
	| 'maximize_column'
	| 'toggle_floating'
	| 'switch_workspace_up'
	| 'switch_workspace_down'
	| 'focus_column_left'
	| 'focus_column_right';

export type GestureAction =
	| { type: 'built_in'; action: BuiltInGestureAction }
	| { type: 'spawn'; command: string[] }
	| { type: 'stream'; id: string };

export interface GestureBindSpec {
	id: string;
	enabled: boolean;
	device: GestureDevice;
	kind: GestureKind;
	fingers: number;
	direction: GestureDirection;
	edge?: GestureEdge | null;
	action: GestureAction;
	invert: boolean;
	sensitivity?: number | null;
	threshold?: number | null;
}

export interface GesturesConfig {
	enabled: boolean;
	natural_direction: boolean;
	sensitivity: number;
	deadzone_px: number;
	commit_threshold: number;
	velocity_threshold: number;
	axis_lock_ratio: number;
	edge_zone_px: number;
	bindings: GestureBindSpec[];
}

export interface GesturesPatch {
	enabled?: boolean;
	natural_direction?: boolean;
	sensitivity?: number;
	deadzone_px?: number;
	commit_threshold?: number;
	velocity_threshold?: number;
	axis_lock_ratio?: number;
	edge_zone_px?: number;
	bindings?: GestureBindSpec[];
}

export interface GestureEvent {
	id: string;
	device: GestureDevice;
	kind: GestureKind;
	fingers: number;
	direction: GestureDirection;
	phase: GesturePhase;
	progress: number;
	delta: number;
	velocity: number;
	committed: boolean;
}

export interface InputConfig {
	mod_key: string | null;
	xkb_layout: string;
	xkb_variant: string;
	xkb_options: string | null;
	repeat_delay: number;
	repeat_rate: number;
	focus_follows_mouse: boolean;
	warp_mouse_to_focus: boolean;
	touchpad_tap: boolean;
	touchpad_natural_scroll: boolean;
	touchpad_dwt: boolean;
	mouse_accel_speed: number;
	mouse_natural_scroll: boolean;
	hot_corners_off?: boolean;
	gestures?: GesturesConfig;
}

export interface InputPatch {
	mod_key?: string | null;
	xkb_layout?: string;
	xkb_variant?: string;
	xkb_options?: string | null;
	repeat_delay?: number;
	repeat_rate?: number;
	focus_follows_mouse?: boolean;
	warp_mouse_to_focus?: boolean;
	touchpad_tap?: boolean;
	touchpad_natural_scroll?: boolean;
	touchpad_dwt?: boolean;
	mouse_accel_speed?: number;
	mouse_natural_scroll?: boolean;
	hot_corners_off?: boolean;
	gestures?: GesturesPatch;
}

export interface OutputConfig {
	name: string;
	off?: boolean;
	mode?: string | null;
	scale?: number | null;
	transform?: string | null;
	position_x?: number | null;
	position_y?: number | null;
	vrr?: boolean;
	vrr_on_demand?: boolean;
	background_color?: string | null;
}

export interface WindowRule {
	app_id?: string | null;
	title?: string | null;
	is_focused?: boolean | null;
	is_floating?: boolean | null;
	opacity?: number | null;
	corner_radius?: number | null;
	clip_to_geometry?: boolean | null;
	draw_border_with_background?: boolean | null;
	open_floating?: boolean | null;
	open_maximized?: boolean | null;
	open_fullscreen?: boolean | null;
	default_column_width?: number | null;
	block_out_from?: string | null;
}

export interface LayerRule {
	namespace?: string | null;
	opacity?: number | null;
	corner_radius?: number | null;
	place_within_backdrop?: boolean | null;
	block_out_from?: string | null;
}

export type BindAction =
	| { Spawn: string[] }
	| { SpawnSh: string }
	| { Emit: string }
	| { Action: Record<string, unknown> };

export interface BindSpec {
	key: string;
	action: BindAction;
	repeat?: boolean;
	allow_when_locked?: boolean;
	cooldown_ms?: number | null;
}

export interface LogicalRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type WorkspaceLayoutModeWire = 'ScrollHorizontal' | 'ScrollVertical';

export type WorkspaceLayoutMode =
	| WorkspaceLayoutModeWire
	| 'scroll-horizontal'
	| 'scroll-vertical';

export type ScratchpadEdge = 'Top' | 'Bottom' | 'Left' | 'Right' | 'Center';

export interface ScratchpadConfig {
	name: string;
	edge?: ScratchpadEdge;
	width_proportion?: number;
	height_proportion?: number;
	command?: string[] | null;
}

export interface ScratchpadInfo {
	name: string;
	window_id: number | null;
	visible: boolean;
	edge: ScratchpadEdge;
}

export interface GamingModeStatus {
	active: boolean;
	window_id: number | null;
	manual_override: boolean | null;
}

export interface GamingModeConfig {
	auto_detect_fullscreen?: boolean;
	suppress_gestures?: boolean;
}

export interface OverviewConfig {
	carousel_mode?: boolean;
	zoom?: number;
}

export type ShaderSlotWire =
	| 'Backdrop'
	| 'ClipMask'
	| 'Window'
	| 'UnfocusedWindow'
	| 'FocusRing'
	| 'PostProcess'
	| 'BlurKernel';

export type ShaderSlot =
	| ShaderSlotWire
	| 'backdrop'
	| 'clip-mask'
	| 'window'
	| 'unfocused-window'
	| 'focus-ring'
	| 'post-process'
	| 'blur-kernel';

export type UniformValue =
	| { Float: number }
	| { Vec2: [number, number] }
	| { Vec3: [number, number, number] }
	| { Vec4: [number, number, number, number] }
	| { Int: number };

export interface ShaderProgramSpec {
	source?: string | null;
	path?: string | null;
	enabled?: boolean;
	uniforms?: Record<string, UniformValue>;
}

export interface ShaderSlotInfo {
	slot: ShaderSlotWire;
	enabled: boolean;
	revision: number;
	uniform_count: number;
	path: string | null;
}

export interface ShaderConfig {
	window_open: string | null;
	window_close: string | null;
	window_resize: string | null;
	backdrop: string | null;
	surface: string | null;
	slots?: Partial<Record<ShaderSlotWire, ShaderProgramSpec>>;
}

export interface ShaderPatch {
	window_open?: string | null;
	window_close?: string | null;
	window_resize?: string | null;
	backdrop?: string | null;
	surface?: string | null;
	slots?: Partial<Record<ShaderSlotWire, ShaderProgramSpec | null>>;
}

export interface AnimationConfig {
	off: boolean;
	slowdown: number;
}

export interface AnimationPatch {
	off?: boolean;
	slowdown?: number;
}

export interface CompositorState {
	layout: LayoutConfig;
	input: InputConfig;
	outputs: OutputConfig[];
	window_rules: WindowRule[];
	layer_rules: LayerRule[];
	keybinds: BindSpec[];
	shaders: ShaderConfig;
	animations: AnimationConfig;
	environment: Record<string, string | null>;
}

export interface StatePatch {
	ephemeral?: boolean;
	layout?: LayoutPatch;
	input?: InputPatch;
	outputs?: OutputConfig[];
	window_rules?: WindowRule[];
	layer_rules?: LayerRule[];
	keybinds?: BindSpec[];
	shaders?: ShaderPatch;
	animations?: AnimationPatch;
	environment?: Record<string, string | null>;
}

export interface CompositorContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly outputs: OutputInfo[];
	readonly workspaces: WorkspaceInfo[];
	readonly windows: WindowInfo[];
	readonly focusedOutput: OutputInfo | null;
	readonly focusedWindow: WindowInfo | null;
	readonly isFullscreen: boolean;
	readonly touchpadEnabled?: boolean;
	readonly overview?: CompositorOverviewFacet;
	readonly keyboardLayouts?: CompositorKeyboardLayoutsFacet;
	readonly outputConfig?: CompositorOutputConfigFacet;
	readonly screencast?: CompositorScreencastFacet;
	readonly colorPicker?: CompositorColorPickerFacet;
	readonly windowCapture?: CompositorWindowCaptureFacet;
	readonly keybinds?: CompositorKeybindsFacet;
	readonly launchOrigins?: CompositorLaunchOriginsFacet;
	readonly session?: CompositorSessionFacet;
	hasMaximizedOn?(output: string): boolean;
	hasMaximizedOrTiledOn(output: string): boolean;
	focusWorkspace(idOrIdx: WorkspaceId): Promise<void>;
	focusWindow(id: WindowId): Promise<void>;
	closeWindow(id: WindowId): Promise<void>;
	moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void>;
	toggleWindowFloating(id?: WindowId): Promise<void>;
	setWindowFloating?(id: WindowId, floating: boolean): Promise<void>;
	moveFloatingWindow?(id: WindowId, x: number, y: number): Promise<void>;
	setWindowSize?(id: WindowId, width?: number, height?: number): Promise<void>;
	toggleWindowFullscreen(id?: WindowId): Promise<void>;
	setOutputsPower(on: boolean): Promise<void>;
	/* ---------- Tier-1 Live JSON-RPC State API ---------- */
	readonly liveState?: CompositorState | null;
	readonly gamingMode?: boolean;
	readonly gamingModeActive?: boolean;
	readonly dwtEnabled?: boolean;
	readonly minimizedWindowIds?: readonly number[];
	getState?(): Promise<CompositorState>;
	patchState?(patch: StatePatch, opts?: { ephemeral?: boolean }): Promise<void>;
	applyState?(state: CompositorState): Promise<void>;
	saveState?(): Promise<string>;
	revertState?(): Promise<void>;
	addBind?(spec: BindSpec): Promise<void>;
	removeBind?(key: string): Promise<void>;
	addWindowRule?(rule: WindowRule): Promise<void>;
	addLayerRule?(rule: LayerRule): Promise<void>;
	updateLayerRules?(
		updater: (current: Array<Record<string, any>>) => Array<Record<string, any>> | null | undefined,
		opts?: { ephemeral?: boolean; save?: boolean }
	): Promise<boolean>;
	/* ---------- Phase 2: Hybrid Layouts, Sticky, Scratchpads, Minimize, DWT, Gaming Mode ---------- */
	setWindowSticky?(sticky: boolean, id?: WindowId): Promise<void>;
	toggleWindowSticky?(id?: WindowId): Promise<void>;
	toggleWindowAboveFullscreen?(id?: WindowId): Promise<void>;
	setWorkspaceLayout?(mode: WorkspaceLayoutMode, reference?: WorkspaceId): Promise<void>;
	cycleWorkspaceLayout?(reference?: WorkspaceId): Promise<void>;
	toggleScratchpad?(name: string): Promise<void>;
	moveWindowToScratchpad?(name: string, id?: WindowId): Promise<void>;
	listScratchpads?(): Promise<ScratchpadInfo[]>;
	minimizeWindow?(id?: WindowId, targetRect?: LogicalRect): Promise<void>;
	unminimizeWindow?(id: WindowId, originRect?: LogicalRect): Promise<void>;
	startTabDrag?(id?: WindowId): Promise<void>;
	toggleDwt?(): Promise<void>;
	setDwt?(enabled: boolean): Promise<void>;
	setGamingMode?(enabled: boolean | null): Promise<void>;
	getGamingMode?(): Promise<GamingModeStatus>;
	/* ---------- Phase 3: Programmable GLSL Shader Pipeline & Luminance Probes ---------- */
	setShader?(slot: ShaderSlot, spec: ShaderProgramSpec): Promise<void>;
	clearShader?(slot: ShaderSlot): Promise<void>;
	listShaders?(): Promise<ShaderSlotInfo[]>;
	registerLuminanceProbe?(id: string, rect: LogicalRect): Promise<void>;
	unregisterLuminanceProbe?(id: string): Promise<void>;
}
