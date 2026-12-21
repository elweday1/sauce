export {
	clearGskSnapshotFunc,
	createGskCanvasWidget,
	gskBuildArcPath,
	gskBuildAreaPath,
	gskBuildCirclePath,
	gskBuildMarkerPath,
	gskBuildPolygonPath,
	gskBuildPolylinePath,
	gskBuildRoundedRectPath,
	gskBuildSquirclePath,
	gskBuildTopRoundedRectPath,
	gskCreateStroke,
	gskCreateTextLayout,
	gskDrawText,
	gskFillLinearGradient,
	gskFillRadialGradient,
	gskFillRoundedRect,
	gskFillSolid,
	gskMeasureText,
	gskPoint,
	gskRect,
	gskRgba,
	gskStrokeLinearGradient,
	gskStrokeRadialGradient,
	gskStrokeSolid,
	gskWithHorizontalFadeMask,
	setGskSnapshotFunc,
	type GskColorStopSpec,
	type GskRgb01,
	type GskSnapshotCallback,
	type GskStrokeOptions,
	type GskTextLayoutHandle,
	type GskTextOptions
} from '#gtk';

export type GpuBarTone = 'primary' | 'secondary' | 'warn' | 'error' | 'success';

export interface GpuBarChartItem {
	readonly index: number;
	readonly label: string;
	readonly value: number;
	readonly tone?: GpuBarTone;
	readonly isCurrent?: boolean;
}

export type GpuLineMarkerShape = 'circle' | 'diamond' | 'triangle';

export interface GpuLineChartSegment {
	readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>;
	readonly color: readonly [number, number, number];
	readonly dash?: readonly number[];
	readonly markerShape?: GpuLineMarkerShape;
	readonly areaFill?: boolean;
	readonly lineWidth?: number;
	readonly opacity?: number;
}

export interface GpuLineChartTick {
	readonly value: number;
	readonly label: string;
}

export interface GpuLineChartHoverPoint {
	readonly x: number;
	readonly y: number;
	readonly color: readonly [number, number, number];
	readonly markerShape?: GpuLineMarkerShape;
}
