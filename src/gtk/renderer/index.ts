export {
	default,
	renderer,
	assignStaticNodes,
	createStaticElement,
	createRootNode,
	setBackend,
	resetBackend,
	getBackend,
	type SvelteGtkNodes
} from './renderer.js';

export {
	hoistStaticGtkProps,
	type HoistStaticGtkPropsOptions
} from './hoist-transform.js';

export {
	GtkBaseNode,
	GtkContainerNode,
	GtkFragmentNode,
	GtkElementNode,
	GtkTextNode,
	GtkCommentNode,
	type GtkChildNode,
	type GtkAnyNode
} from './nodes.js';

export {
	registerWidget,
	unregisterWidget,
	registerWidgetNamespace,
	resolveWidgetDefinition
} from './widgets.js';

export {
	registerWidgetDisposer,
	type WidgetDisposerFn
} from './disposers.js';

export {
	createGskCanvasWidget,
	setGskSnapshotFunc,
	clearGskSnapshotFunc,
	type GskSnapshotCallback
} from './gsk-surface.js';

export {
	gskRgba,
	gskRect,
	gskPoint,
	gskBuildCirclePath,
	gskBuildArcPath,
	gskBuildRoundedRectPath,
	gskBuildSquirclePath,
	gskBuildTopRoundedRectPath,
	gskBuildPolylinePath,
	gskBuildAreaPath,
	gskBuildPolygonPath,
	gskBuildMarkerPath,
	gskCreateStroke,
	gskFillSolid,
	gskFillRoundedRect,
	gskStrokeSolid,
	gskFillLinearGradient,
	gskStrokeLinearGradient,
	gskFillRadialGradient,
	gskStrokeRadialGradient,
	gskMeasureText,
	gskDrawText,
	gskCreateTextLayout,
	gskWithHorizontalFadeMask,
	type GskRgb01,
	type GskColorStopSpec,
	type GskStrokeOptions,
	type GskTextOptions,
	type GskTextLayoutHandle
} from './gsk-draw.js';

export type { GtkBackend, GtkWidgetLike, WidgetDefinition, ContainerKind } from './types.js';
