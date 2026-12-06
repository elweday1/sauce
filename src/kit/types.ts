import type { CanvasTextMetrics, CanvasTextStyle } from '#ui/canvas-text';
import type { ImageHandle } from '#ui/image';
import type { SampledWidgetPalette } from '#ui/lib/cairo-colors.ts';

export interface SegmentedOption<V> {
	value: V;
	label: string;
	icon?: string;
}

export interface SelectOption<V> {
	value: V;
	label: string;
	description?: string;
	icon?: string;
}

export interface KitCanvasDrawContext {
	cr: any;
	width: number;
	height: number;
	dt: number;
	elapsed: number;
	palette: SampledWidgetPalette;
	drawText(text: string, x: number, y: number, style?: CanvasTextStyle): CanvasTextMetrics;
	measureText(text: string, style?: CanvasTextStyle): CanvasTextMetrics;
	drawImage(img: ImageHandle, x: number, y: number, w?: number, h?: number): void;
}

export interface KitTabItem<V extends string = string> {
	id: V;
	label: string;
	icon?: string;
	badge?: string | number;
	description?: string;
}

export interface KitMenuItem {
	id: string;
	label?: string;
	icon?: string;
	shortcut?: string;
	checked?: boolean;
	danger?: boolean;
	disabled?: boolean;
	separator?: boolean;
	section?: string;
	onSelect?: () => void;
}
