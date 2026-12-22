/**
 * Shared TypeScript UI contracts for `#ui` (`src/ui/*`) reusable desktop-shell primitives.
 */

export interface ContextMenuIconAction {
	id: string;
	icon: string;
	label: string;
	disabled?: boolean;
	action: () => void;
}

export interface ContextMenuItem {
	id: string;
	label: string;
	icon?: string;
	subtitle?: string;
	checked?: boolean;
	danger?: boolean;
	disabled?: boolean;
	separator?: boolean;
	section?: boolean;
	/** Optional compact horizontal row of icon-only quick actions. */
	iconRow?: readonly ContextMenuIconAction[];
	action?: () => void;
}

export interface ContextMenuApi {
	open: () => void;
	close: () => void;
	isOpen?: () => boolean;
}

export interface SegmentOption<T extends string = string> {
	id: T;
	label: string;
	icon?: string;
	active?: boolean;
	disabled?: boolean;
}

export interface DBusMenuApi {
	open: () => void;
	close: () => void;
	isOpen?: () => boolean;
}

/**
 * Generic DBusMenu item entry shape.
 */
export interface DBusMenuEntryLike {
	id: number;
	label: string;
	enabled: boolean;
	visible?: boolean;
	isSeparator: boolean;
	toggleType: 'none' | 'checkmark' | 'radio';
	toggleState: number;
	iconName: string | null;
	hasChildren?: boolean;
	children: DBusMenuEntryLike[];
}

/**
 * Generic tray/app item shape for DBusMenuPopover.
 */
export interface DBusMenuTrayItemLike {
	id: string;
	title: string;
	normalizedId?: string;
	itemKey?: string;
	menuPath?: string | null;
	hasMenu?: boolean;
	visibility?: 'visible' | 'hidden' | 'disabled';
}

/** Structural interface for any DBusMenu backend passed to `DBusMenuPopover`. */
export interface DBusMenuBackendLike {
	contextMenu(itemId: string): Promise<readonly DBusMenuEntryLike[] | DBusMenuEntryLike[] | void | null>;
	invokeMenuItem?(itemId: string, entryId: number): Promise<void> | void;
	activate?(itemId: string, x?: number, y?: number): Promise<void> | void;
	setVisibility?(itemId: string, visibility: 'visible' | 'hidden' | 'disabled'): Promise<void> | void;
	setItemVisibility?(itemId: string, visibility: 'visible' | 'hidden' | 'disabled'): Promise<void> | void;
}

/** Structural interface for an optional on-screen keyboard controller passed to `A11yQuickPanel` / `AuthScreen`. */
export interface OskControllerLike {
	readonly oskAvailable: boolean;
	readonly oskVisible: boolean;
	readonly oskBackend?: string | null;
	showOsk?(): Promise<void> | void;
	toggleOsk?(): Promise<void> | void;
	setOskVisible?(visible: boolean): Promise<void> | void;
}

/** Monitor descriptor passed to the shared `AuthScreen` component (`lock` + `greeter`). */
export interface AuthScreenMonitor {
	readonly key: string;
	readonly monitor: any;
	readonly width: number;
	readonly height: number;
	readonly wallpaperPath: string;
}

export type AuthScreenHintZone = 'top-start' | 'top-end' | 'auth' | 'power';

/** Shared frosted GPU glass context passed to `AuthScreen` snippet slots (`topStart`, `beforeCapsule`, `afterAuth`). */
export interface AuthScreenGlassContext {
	readonly stage: any;
	readonly texture: any;
	readonly monitorKey: string;
	readonly setHint?: (zone: AuthScreenHintZone, text: string) => void;
}

export interface SelectBoxOption {
	readonly value: string;
	readonly label: string;
	readonly subtitle?: string;
	readonly icon?: string;
	readonly group?: string;
	/** Optional Pango font family name to render the option label in its own typeface. */
	readonly previewFont?: string;
}

export interface ControlTileSlider {
	value: number;
	min?: number;
	max?: number;
	step?: number;
	wheelStep?: number;
	stickyDetent?: number;
	detentPullPx?: number;
	muted?: boolean;
	disabled?: boolean;
	valueLabel?: string;
	oninput: (val: number) => void;
	onchange?: (val: number) => void;
}

export interface ControlTileMeter {
	value: number;
	max?: number;
	label?: string;
	tone?: 'primary' | 'success' | 'warning' | 'error';
}

export interface ControlTileSpec {
	icon: string;
	iconFilled?: boolean;
	iconClass?: string;
	title: string;
	shortTitle?: string;
	subtitle?: string;
	active?: boolean;
	expanded?: boolean;
	tooltip?: string;
	actionTooltip?: string;
	slider?: ControlTileSlider | null;
	meter?: ControlTileMeter | null;
	onAction?: () => void;
	onExpand?: () => void;
}

export type UndoToastLevel = 'info' | 'success' | 'warn' | 'error' | 'danger';

export interface UndoToastItem {
	id: string | number;
	level?: UndoToastLevel;
	title: string;
	body?: string;
	icon?: string;
	actionLabel?: string;
	onUndo?: () => void;
	onAction?: () => void;
	onDismiss?: () => void;
}

export interface A11ySettingsState {
	highContrast: boolean;
	reduceTransparency: boolean;
	reduceMotion: boolean;
	diffNoColor: boolean;
	largeTargets: boolean;
	screenReader: boolean;
	textScale: number;
	animationSpeed: number;
}
