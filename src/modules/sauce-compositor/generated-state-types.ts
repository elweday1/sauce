/**
 * AUTO-GENERATED from `sauce-compositor-ipc/schema/config.schemars.json`.
 * Do NOT edit by hand — run `node tools/gen-compositor-types.mjs` instead.
 */

export type CompositorState = {
	animations?: AnimationConfig;
	environment?: Record<string, string | null>;
	gaming_mode?: GamingModeConfig;
	input?: InputConfig;
	keybinds?: BindSpec[];
	layer_rules?: LayerRule[];
	layout?: LayoutConfig;
	outputs?: OutputConfig[];
	overview?: OverviewConfig;
	scratchpads?: ScratchpadConfig[];
	shaders?: ShaderConfig;
	window_rules?: WindowRule[];
	workspaces?: WorkspaceConfig[];
};

export type Action = {
	Quit: {
		skip_confirmation?: boolean;
	};
} | {
	ChangeVt: {
		vt: number;
	};
} | {
	PowerOffMonitors: Record<string, unknown>;
} | {
	PowerOnMonitors: Record<string, unknown>;
} | {
	Spawn: {
		command: string[];
	};
} | {
	SpawnSh: {
		command: string;
	};
} | {
	DoScreenTransition: {
		delay_ms?: number | null;
	};
} | {
	Screenshot: {
		path?: string | null;
		show_pointer?: boolean;
	};
} | {
	ScreenshotScreen: {
		path?: string | null;
		show_pointer?: boolean;
		write_to_disk?: boolean;
	};
} | {
	ScreenshotWindow: {
		id?: number | null;
		path?: string | null;
		show_pointer?: boolean;
		write_to_disk?: boolean;
	};
} | {
	ToggleKeyboardShortcutsInhibit: Record<string, unknown>;
} | {
	CloseWindow: {
		id?: number | null;
	};
} | {
	FullscreenWindow: {
		id?: number | null;
	};
} | {
	ToggleWindowedFullscreen: {
		id?: number | null;
	};
} | {
	SetWindowFullscreen: {
		id?: number | null;
	};
} | {
	UnsetWindowFullscreen: {
		id?: number | null;
	};
} | {
	SetWindowMaximizedToEdges: {
		id?: number | null;
	};
} | {
	UnsetWindowMaximizedToEdges: {
		id?: number | null;
	};
} | {
	SetWindowedFullscreen: {
		id?: number | null;
	};
} | {
	UnsetWindowedFullscreen: {
		id?: number | null;
	};
} | {
	FocusWindow: {
		id: number;
	};
} | {
	FocusWindowInColumn: {
		index: number;
	};
} | {
	FocusWindowPrevious: Record<string, unknown>;
} | {
	FocusColumnLeft: Record<string, unknown>;
} | {
	FocusColumnRight: Record<string, unknown>;
} | {
	FocusColumnFirst: Record<string, unknown>;
} | {
	FocusColumnLast: Record<string, unknown>;
} | {
	FocusColumnRightOrFirst: Record<string, unknown>;
} | {
	FocusColumnLeftOrLast: Record<string, unknown>;
} | {
	FocusColumn: {
		index: number;
	};
} | {
	FocusWindowOrMonitorUp: Record<string, unknown>;
} | {
	FocusWindowOrMonitorDown: Record<string, unknown>;
} | {
	FocusColumnOrMonitorLeft: Record<string, unknown>;
} | {
	FocusColumnOrMonitorRight: Record<string, unknown>;
} | {
	FocusWindowDown: Record<string, unknown>;
} | {
	FocusWindowUp: Record<string, unknown>;
} | {
	FocusWindowDownOrColumnLeft: Record<string, unknown>;
} | {
	FocusWindowDownOrColumnRight: Record<string, unknown>;
} | {
	FocusWindowUpOrColumnLeft: Record<string, unknown>;
} | {
	FocusWindowUpOrColumnRight: Record<string, unknown>;
} | {
	FocusWindowOrWorkspaceDown: Record<string, unknown>;
} | {
	FocusWindowOrWorkspaceUp: Record<string, unknown>;
} | {
	FocusWindowTop: Record<string, unknown>;
} | {
	FocusWindowBottom: Record<string, unknown>;
} | {
	FocusWindowDownOrTop: Record<string, unknown>;
} | {
	FocusWindowUpOrBottom: Record<string, unknown>;
} | {
	MoveColumnLeft: Record<string, unknown>;
} | {
	MoveColumnRight: Record<string, unknown>;
} | {
	MoveColumnToFirst: Record<string, unknown>;
} | {
	MoveColumnToLast: Record<string, unknown>;
} | {
	MoveColumnLeftOrToMonitorLeft: Record<string, unknown>;
} | {
	MoveColumnRightOrToMonitorRight: Record<string, unknown>;
} | {
	MoveColumnToIndex: {
		index: number;
	};
} | {
	MoveWindowDown: Record<string, unknown>;
} | {
	MoveWindowUp: Record<string, unknown>;
} | {
	MoveWindowDownOrToWorkspaceDown: Record<string, unknown>;
} | {
	MoveWindowUpOrToWorkspaceUp: Record<string, unknown>;
} | {
	ConsumeOrExpelWindowLeft: {
		id?: number | null;
	};
} | {
	ConsumeOrExpelWindowRight: {
		id?: number | null;
	};
} | {
	ConsumeWindowIntoColumn: Record<string, unknown>;
} | {
	ExpelWindowFromColumn: Record<string, unknown>;
} | {
	SwapWindowRight: Record<string, unknown>;
} | {
	SwapWindowLeft: Record<string, unknown>;
} | {
	ToggleColumnTabbedDisplay: Record<string, unknown>;
} | {
	FocusTab: {
		index: number;
	};
} | {
	FocusLastTab: Record<string, unknown>;
} | {
	FocusTabNext: Record<string, unknown>;
} | {
	FocusTabPrev: Record<string, unknown>;
} | {
	MoveTabLeft: Record<string, unknown>;
} | {
	MoveTabRight: Record<string, unknown>;
} | {
	ToggleColumnTabLock: Record<string, unknown>;
} | {
	ToggleWindowTabPin: Record<string, unknown>;
} | {
	CloseOtherTabs: Record<string, unknown>;
} | {
	ExpelAllTabs: Record<string, unknown>;
} | {
	ConsumeAllIntoTabs: Record<string, unknown>;
} | {
	SetColumnDisplay: {
		display: ColumnDisplay;
	};
} | {
	CenterColumn: Record<string, unknown>;
} | {
	CenterWindow: {
		id?: number | null;
	};
} | {
	CenterVisibleColumns: Record<string, unknown>;
} | {
	FocusWorkspaceDown: Record<string, unknown>;
} | {
	FocusWorkspaceUp: Record<string, unknown>;
} | {
	FocusWorkspace: {
		reference: WorkspaceReferenceArg;
	};
} | {
	FocusWorkspacePrevious: Record<string, unknown>;
} | {
	MoveWindowToWorkspaceDown: {
		focus?: boolean;
	};
} | {
	MoveWindowToWorkspaceUp: {
		focus?: boolean;
	};
} | {
	MoveWindowToWorkspace: {
		focus?: boolean;
		reference: WorkspaceReferenceArg;
		window_id?: number | null;
	};
} | {
	MoveColumnToWorkspaceDown: {
		focus?: boolean;
	};
} | {
	MoveColumnToWorkspaceUp: {
		focus?: boolean;
	};
} | {
	MoveColumnToWorkspace: {
		focus?: boolean;
		reference: WorkspaceReferenceArg;
	};
} | {
	MoveWorkspaceDown: Record<string, unknown>;
} | {
	MoveWorkspaceUp: Record<string, unknown>;
} | {
	MoveWorkspaceToIndex: {
		index: number;
		reference?: WorkspaceReferenceArg | null;
	};
} | {
	SetWorkspaceName: {
		name: string;
		workspace?: WorkspaceReferenceArg | null;
	};
} | {
	UnsetWorkspaceName: {
		reference?: WorkspaceReferenceArg | null;
	};
} | {
	FocusMonitorLeft: Record<string, unknown>;
} | {
	FocusMonitorRight: Record<string, unknown>;
} | {
	FocusMonitorDown: Record<string, unknown>;
} | {
	FocusMonitorUp: Record<string, unknown>;
} | {
	FocusMonitorPrevious: Record<string, unknown>;
} | {
	FocusMonitorNext: Record<string, unknown>;
} | {
	FocusMonitor: {
		output: string;
	};
} | {
	MoveWindowToMonitorLeft: Record<string, unknown>;
} | {
	MoveWindowToMonitorRight: Record<string, unknown>;
} | {
	MoveWindowToMonitorDown: Record<string, unknown>;
} | {
	MoveWindowToMonitorUp: Record<string, unknown>;
} | {
	MoveWindowToMonitorPrevious: Record<string, unknown>;
} | {
	MoveWindowToMonitorNext: Record<string, unknown>;
} | {
	MoveWindowToMonitor: {
		id?: number | null;
		output: string;
	};
} | {
	MoveColumnToMonitorLeft: Record<string, unknown>;
} | {
	MoveColumnToMonitorRight: Record<string, unknown>;
} | {
	MoveColumnToMonitorDown: Record<string, unknown>;
} | {
	MoveColumnToMonitorUp: Record<string, unknown>;
} | {
	MoveColumnToMonitorPrevious: Record<string, unknown>;
} | {
	MoveColumnToMonitorNext: Record<string, unknown>;
} | {
	MoveColumnToMonitor: {
		output: string;
	};
} | {
	SetWindowWidth: {
		change: SizeChange;
		id?: number | null;
	};
} | {
	SetWindowHeight: {
		change: SizeChange;
		id?: number | null;
	};
} | {
	ResetWindowHeight: {
		id?: number | null;
	};
} | {
	SwitchPresetColumnWidth: Record<string, unknown>;
} | {
	SwitchPresetColumnWidthBack: Record<string, unknown>;
} | {
	SwitchPresetWindowWidth: {
		id?: number | null;
	};
} | {
	SwitchPresetWindowWidthBack: {
		id?: number | null;
	};
} | {
	SwitchPresetWindowHeight: {
		id?: number | null;
	};
} | {
	SwitchPresetWindowHeightBack: {
		id?: number | null;
	};
} | {
	MaximizeColumn: Record<string, unknown>;
} | {
	MaximizeWindowToEdges: {
		id?: number | null;
	};
} | {
	SetColumnWidth: {
		change: SizeChange;
	};
} | {
	ExpandColumnToAvailableWidth: Record<string, unknown>;
} | {
	SwitchLayout: {
		layout: LayoutSwitchTarget;
	};
} | {
	ShowHotkeyOverlay: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorLeft: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorRight: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorDown: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorUp: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorPrevious: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitorNext: Record<string, unknown>;
} | {
	MoveWorkspaceToMonitor: {
		output: string;
		reference?: WorkspaceReferenceArg | null;
	};
} | {
	ToggleDebugTint: Record<string, unknown>;
} | {
	DebugToggleOpaqueRegions: Record<string, unknown>;
} | {
	DebugToggleDamage: Record<string, unknown>;
} | {
	ToggleTouchpad: Record<string, unknown>;
} | {
	ToggleWindowFloating: {
		id?: number | null;
	};
} | {
	MoveWindowToFloating: {
		id?: number | null;
	};
} | {
	MoveWindowToTiling: {
		id?: number | null;
	};
} | {
	FocusFloating: Record<string, unknown>;
} | {
	FocusTiling: Record<string, unknown>;
} | {
	SwitchFocusBetweenFloatingAndTiling: Record<string, unknown>;
} | {
	MoveFloatingWindow: {
		id?: number | null;
		x?: PositionChange;
		y?: PositionChange;
	};
} | {
	ToggleWindowRuleOpacity: {
		id?: number | null;
	};
} | {
	SetDynamicCastWindow: {
		id?: number | null;
	};
} | {
	SetDynamicCastMonitor: {
		output?: string | null;
	};
} | {
	ClearDynamicCastTarget: Record<string, unknown>;
} | {
	StopCast: {
		session_id: number;
	};
} | {
	ToggleOverview: Record<string, unknown>;
} | {
	OpenOverview: Record<string, unknown>;
} | {
	CloseOverview: Record<string, unknown>;
} | {
	ToggleWindowUrgent: {
		id: number;
	};
} | {
	SetWindowUrgent: {
		id: number;
	};
} | {
	UnsetWindowUrgent: {
		id: number;
	};
} | {
	LoadConfigFile: {
		path?: string | null;
	};
} | {
	ToggleWindowSticky: {
		id?: number | null;
	};
} | {
	SetWindowSticky: {
		id?: number | null;
		sticky: boolean;
	};
} | {
	ToggleWindowAboveFullscreen: {
		id?: number | null;
	};
} | {
	ToggleScratchpad: {
		name: string;
	};
} | {
	MoveWindowToScratchpad: {
		id?: number | null;
		name: string;
	};
} | {
	SetWorkspaceLayout: {
		mode: WorkspaceLayoutMode;
		reference?: WorkspaceReferenceArg | null;
	};
} | {
	CycleWorkspaceLayout: {
		reference?: WorkspaceReferenceArg | null;
	};
} | {
	MinimizeWindow: {
		id?: number | null;
		target_rect?: Rect | null;
	};
} | {
	UnminimizeWindow: {
		id: number;
		origin_rect?: Rect | null;
	};
} | {
	ToggleDwt: Record<string, unknown>;
} | {
	SetDwt: {
		enabled: boolean;
	};
} | {
	SetGamingMode: {
		enabled?: boolean | null;
	};
};

export type AnimationConfig = {
	layer_close_off?: boolean | null;
	layer_open_off?: boolean | null;
	off?: boolean;
	slowdown?: number;
};

export type AutoTabConfig = {
	on_viewport_full?: boolean;
	same_app?: boolean;
	same_category?: boolean;
	with_parent?: boolean;
};

export type BindAction = {
	Spawn: string[];
} | {
	SpawnSh: string;
} | {
	Emit: string;
} | {
	Action: Action;
};

export type BindSpec = {
	action: BindAction;
	allow_inhibiting?: boolean;
	allow_when_locked?: boolean;
	cooldown_ms?: number | null;
	key: string;
	on_release?: boolean;
	repeat?: boolean;
};

export type ColumnDisplay = "Normal" | "Tabbed";

export type FloatingPositionSpec = {
	relative_to?: string | null;
	x?: number;
	y?: number;
};

export type GamingModeConfig = {
	auto_detect_fullscreen?: boolean;
	bypass_blur?: boolean;
	bypass_post_fx?: boolean;
	force_vrr?: boolean;
	suppress_gestures?: boolean;
};

export type InputConfig = {
	cursor_hide_when_typing?: boolean;
	cursor_size?: number | null;
	cursor_theme?: string | null;
	focus_follows_mouse?: boolean;
	hot_corners_off?: boolean;
	keyboard_numlock?: boolean;
	mod_key?: string | null;
	mod_key_nested?: string | null;
	mouse_accel_speed?: number;
	mouse_natural_scroll?: boolean;
	repeat_delay?: number;
	repeat_rate?: number;
	touchpad_accel_speed?: number;
	touchpad_drag_lock?: boolean;
	touchpad_dwt?: boolean;
	touchpad_dwtp?: boolean;
	touchpad_left_handed?: boolean;
	touchpad_middle_emulation?: boolean;
	touchpad_natural_scroll?: boolean;
	touchpad_tap?: boolean;
	warp_mouse_to_focus?: boolean;
	workspace_auto_back_and_forth?: boolean;
	xkb_layout?: string;
	xkb_options?: string | null;
	xkb_variant?: string;
};

export type Layer = "Background" | "Bottom" | "Top" | "Overlay";

export type LayerRule = {
	animation_style?: string | null;
	at_startup?: boolean | null;
	backdrop_shader?: ShaderProgramSpec | null;
	block_out_from?: string | null;
	blur?: boolean | null;
	blur_noise?: number | null;
	blur_saturation?: number | null;
	close_animation_off?: boolean | null;
	corner_radii?: number[] | null;
	corner_radius?: number | null;
	layer?: Layer | null;
	namespace?: string | null;
	opacity?: number | null;
	open_animation_off?: boolean | null;
	place_within_backdrop?: boolean | null;
	popup_backdrop_shader?: ShaderProgramSpec | null;
	popup_blur?: boolean | null;
	popup_xray?: boolean | null;
	shadow_off?: boolean | null;
	surface_shader?: ShaderProgramSpec | null;
	xray?: boolean | null;
};

export type LayoutConfig = {
	always_center_single_column?: boolean;
	auto_tab?: AutoTabConfig;
	background_color?: string;
	border_active_color?: string;
	border_enabled?: boolean;
	border_inactive_color?: string;
	border_width?: number;
	center_focused_column?: string;
	default_column_width?: number | null;
	focus_ring_active_color?: string;
	focus_ring_enabled?: boolean;
	focus_ring_inactive_color?: string;
	focus_ring_width?: number;
	gaps?: number;
	magnetic_snap_px?: number;
	prefer_no_csd?: boolean;
	preset_column_widths?: number[];
	shadow_color?: string;
	shadow_enabled?: boolean;
	shadow_offset_x?: number;
	shadow_offset_y?: number;
	shadow_softness?: number;
	shadow_spread?: number;
	struts?: StrutsConfig;
	tab_indicator_enabled?: boolean;
};

export type LayoutSwitchTarget = "Next" | "Prev" | {
	Index: number;
};

export type OutputConfig = {
	background_color?: string | null;
	mode?: string | null;
	name?: string;
	off?: boolean;
	position_x?: number | null;
	position_y?: number | null;
	scale?: number | null;
	transform?: string | null;
	vrr?: boolean;
	vrr_on_demand?: boolean;
};

export type OverviewConfig = {
	carousel_mode?: boolean;
	zoom?: number;
};

export type PositionChange = {
	SetFixed: number;
} | {
	SetProportion: number;
} | {
	AdjustFixed: number;
} | {
	AdjustProportion: number;
};

export type Rect = {
	height: number;
	width: number;
	x: number;
	y: number;
};

export type ScratchpadConfig = {
	command?: string[] | null;
	edge?: ScratchpadEdge;
	height_proportion?: number;
	name?: string;
	width_proportion?: number;
};

export type ScratchpadEdge = "Top" | "Bottom" | "Left" | "Right" | "Center";

export type ShaderConfig = {
	backdrop?: string | null;
	layer_close?: string | null;
	layer_open?: string | null;
	popup_close?: string | null;
	popup_open?: string | null;
	slots?: {
		Backdrop?: ShaderProgramSpec;
		BlurKernel?: ShaderProgramSpec;
		ClipMask?: ShaderProgramSpec;
		FocusRing?: ShaderProgramSpec;
		PostProcess?: ShaderProgramSpec;
		UnfocusedWindow?: ShaderProgramSpec;
		Window?: ShaderProgramSpec;
	};
	surface?: string | null;
	window_close?: string | null;
	window_open?: string | null;
	window_resize?: string | null;
};

export type ShaderProgramSpec = {
	enabled?: boolean;
	pad?: number;
	path?: string | null;
	source?: string | null;
	uniforms?: Record<string, UniformValue>;
};

export type SizeChange = {
	SetFixed: number;
} | {
	SetProportion: number;
} | {
	AdjustFixed: number;
} | {
	AdjustProportion: number;
};

export type StrutsConfig = {
	bottom?: number;
	left?: number;
	right?: number;
	top?: number;
};

export type UniformValue = {
	Float: number;
} | {
	Vec2: number[];
} | {
	Vec3: number[];
} | {
	Vec4: number[];
} | {
	Int: number;
};

export type WindowRule = {
	above_fullscreen?: boolean | null;
	app_id?: string | null;
	backdrop_shader?: ShaderProgramSpec | null;
	block_out_from?: string | null;
	blur?: boolean | null;
	blur_noise?: number | null;
	blur_saturation?: number | null;
	border_off?: boolean | null;
	clip_to_geometry?: boolean | null;
	corner_radii?: number[] | null;
	corner_radius?: number | null;
	default_column_width?: number | null;
	draw_border_with_background?: boolean | null;
	exclude_app_id?: string | null;
	exclude_title?: string | null;
	floating_position?: FloatingPositionSpec | null;
	focus_ring_off?: boolean | null;
	is_floating?: boolean | null;
	is_focused?: boolean | null;
	opacity?: number | null;
	open_floating?: boolean | null;
	open_focused?: boolean | null;
	open_fullscreen?: boolean | null;
	open_maximized?: boolean | null;
	popup_backdrop_shader?: ShaderProgramSpec | null;
	popup_blur?: boolean | null;
	popup_xray?: boolean | null;
	shadow_off?: boolean | null;
	sticky?: boolean | null;
	surface_shader?: ShaderProgramSpec | null;
	tab_group?: string | null;
	tiled_state?: boolean | null;
	title?: string | null;
	vrr_mode?: string | null;
	xray?: boolean | null;
};

export type WorkspaceConfig = {
	hidden?: boolean;
	layout_mode?: WorkspaceLayoutMode;
	name?: string;
};

export type WorkspaceLayoutMode = "ScrollHorizontal" | "ScrollVertical" | "SplitTree" | "Floating";

export type WorkspaceReferenceArg = {
	Id: number;
} | {
	Index: number;
} | {
	Name: string;
};
