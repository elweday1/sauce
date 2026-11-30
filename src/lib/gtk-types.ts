/**
 * Lightweight TypeScript interfaces for GTK4 / GDK / Cairo GJS objects used across `shell`.
 */

export interface GtkWidgetLike {
	get_width?: () => number;
	get_height?: () => number;
	get_visible?: () => boolean;
	get_parent?: () => GtkWidgetLike | null;
	queue_draw?: () => void;
	grab_focus?: () => boolean;
	add_controller?: (controller: unknown) => void;
	remove_controller?: (controller: unknown) => void;
	add_css_class?: (cls: string) => void;
	remove_css_class?: (cls: string) => void;
	has_css_class?: (cls: string) => boolean;
	add_tick_callback?: (cb: (widget: GtkWidgetLike, clock: unknown) => boolean) => number;
	remove_tick_callback?: (id: number) => void;
	pick?: (x: number, y: number, flags: number) => GtkWidgetLike | null;
}

export interface GtkPopoverLike extends GtkWidgetLike {
	popup?: () => void;
	popdown?: () => void;
}

export interface GtkDrawingAreaLike extends GtkWidgetLike {
	set_draw_func?: (
		fn: ((widget: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) => void) | null
	) => void;
	set_content_width?: (width: number) => void;
	set_content_height?: (height: number) => void;
}

export interface CairoContextLike {
	save: () => void;
	restore: () => void;
	clip: () => void;
	fill: () => void;
	fillPreserve: () => void;
	stroke: () => void;
	newSubPath: () => void;
	closePath: () => void;
	moveTo: (x: number, y: number) => void;
	lineTo: (x: number, y: number) => void;
	arc: (xc: number, yc: number, r: number, a1: number, a2: number) => void;
	rectangle: (x: number, y: number, w: number, h: number) => void;
	translate: (tx: number, ty: number) => void;
	scale: (sx: number, sy: number) => void;
	setSourceRGBA: (r: number, g: number, b: number, a: number) => void;
	setSource: (pattern: unknown) => void;
	setLineWidth: (w: number) => void;
	setLineCap: (cap: number) => void;
	setLineJoin: (join: number) => void;
}
