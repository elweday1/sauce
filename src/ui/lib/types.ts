/**
 * Shared TypeScript UI contracts for `#ui` (`src/ui/*`) reusable desktop-shell primitives.
 */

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

/** Structural interface for an optional on-screen keyboard controller passed to `A11yQuickPanel`. */
export interface OskControllerLike {
	readonly oskAvailable: boolean;
	readonly oskVisible: boolean;
	readonly oskBackend?: string | null;
	toggleOsk?(): Promise<void> | void;
	setOskVisible?(visible: boolean): Promise<void> | void;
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
	screenReader: boolean;
	textScale: number;
	animationSpeed: number;
}
