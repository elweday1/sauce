/**
 * Shared TypeScript UI contracts for `shell` reusable components.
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
}

export interface SegmentOption<T extends string = string> {
	id: T;
	label: string;
	icon?: string;
	active?: boolean;
}

export interface DBusMenuApi {
	open: () => void;
	close: () => void;
}

export interface ControlTileSlider {
	value: number;
	min?: number;
	max?: number;
	step?: number;
	wheelStep?: number;
	muted?: boolean;
	valueLabel?: string;
	oninput: (val: number) => void;
}

export interface ControlTileSpec {
	icon: string;
	iconFilled?: boolean;
	iconClass?: string;
	title: string;
	shortTitle?: string;
	subtitle?: string;
	active?: boolean;
	tooltip?: string;
	actionTooltip?: string;
	slider?: ControlTileSlider | null;
	onAction?: () => void;
	onExpand?: () => void;
}
