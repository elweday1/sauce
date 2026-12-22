/**
 * svelte-gjs — Full-featured Svelte 5 Custom Renderer for GJS, GTK4, Libadwaita & Gtk4LayerShell.
 */

export { installPolyfills, createGtkMatchMedia, registerFrameClockWindow } from './runtime/polyfills.js';
export {
	copyToClipboard,
	readClipboardText,
	watchClipboard
} from './runtime/clipboard.js';
export { SignalScope, connectManaged, safeRemoveController } from './runtime/signal-scope.js';
export {
	announce,
	applyAriaAttribute,
	resetAriaAttribute,
	isAriaAttribute,
	coerceAccessibleRole,
	coerceTextDirection,
	type AnnouncementPriority
} from './runtime/a11y.js';
export {
	getGI,
	requireGI,
	getCoreGI,
	registerGINamespace,
	resetGINamespaces,
	isGjsEnvironment,
	type GINamespaces
} from './runtime/gi.js';

export {
	renderer,
	assignStaticNodes,
	createStaticElement,
	createRootNode,
	setBackend,
	resetBackend,
	getBackend,
	hoistStaticGtkProps,
	type HoistStaticGtkPropsOptions,
	registerWidget,
	unregisterWidget,
	registerWidgetNamespace,
	resolveWidgetDefinition,
	registerWidgetDisposer,
	createGskCanvasWidget,
	setGskSnapshotFunc,
	clearGskSnapshotFunc,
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
	gskBuildMarkerPath,
	gskCreateStroke,
	gskFillSolid,
	gskFillRoundedRect,
	gskStrokeSolid,
	gskFillLinearGradient,
	gskStrokeLinearGradient,
	gskMeasureText,
	gskDrawText,
	gskCreateTextLayout,
	gskWithHorizontalFadeMask,
	type GskSnapshotCallback,
	type GskRgb01,
	type GskColorStopSpec,
	type GskStrokeOptions,
	type GskTextOptions,
	type GskTextLayoutHandle,
	GtkBaseNode,
	GtkContainerNode,
	GtkFragmentNode,
	GtkElementNode,
	GtkTextNode,
	GtkCommentNode,
	type GtkChildNode,
	type GtkAnyNode,
	type GtkBackend,
	type GtkWidgetLike,
	type WidgetDefinition,
	type WidgetDisposerFn,
	type ContainerKind,
	type SvelteGtkNodes
} from './renderer/index.js';

export {
	loadCss,
	normalizeSvelteScopedCss,
	registerComponentCss,
	unregisterComponentCss,
	flushPendingCss,
	inlineStyleManager,
	InlineStyleManager,
	CSS_PRIORITY_FALLBACK,
	CSS_PRIORITY_THEME,
	CSS_PRIORITY_SETTINGS,
	CSS_PRIORITY_APPLICATION,
	CSS_PRIORITY_USER
} from './css/index.js';

export {
	gprop,
	gsignal,
	glist,
	poll,
	execAsync,
	readFileText,
	readFileTextAsync,
	subprocess,
	monitorFile,
	type PollOptions,
	type ReactiveBox,
	type WritableReactiveBox
} from './reactivity/gobject.js';

export {
	StyleQuery,
	desktopStyle,
	GioSetting,
	MonitorQuery,
	type GioSettingKind,
	type MonitorSnapshot,
} from './reactivity/desktop.js';

export {
	layerShell,
	getLayerShell,
	getMonitors,
	applyLayerShellProp,
	ensureLayerShellWindow,
	findLayerShellLibrary,
	findWaylandBlurLibrary,
	prepareFontConfig,
	sanitizePreloadEnv,
	ensureLayerShellPreload,
	type PreloadOptions,
	type LayerShellConfig,
	type LayerName,
	type EdgeName,
	type ExclusivityMode,
	type KeyboardMode
} from './layer-shell/index.js';

export {
	getSessionLock,
	isSessionLockSupported,
	createSessionLock,
	type SessionLockCallbacks,
	type SessionLockController
} from './session-lock/index.js';

export {
	ref,
	setup,
	shortcut,
	bindProp,
	focusOnMount,
	blurTarget,
	type GtkAttachment
} from './attachments/index.js';

export {
	virtualList,
	type VirtualListOptions
} from './virtual-list/index.js';

export {
	SpringValue,
	TweenValue,
	stepSpring,
	springPresets,
	springFromDurationBounce,
	project,
	rubberBand,
	isReducedMotion,
	getAnimationScale,
	scaleDuration,
	scaleSpringDt,
	getRefreshRateDt,
	animatePopover,
	animateMount,
	animateWidgetExit,
	clearWidgetChildOffset,
	setWidgetChildOffset,
	type AnimateWidgetExitOptions,
	elasticTabIndicator,
	liquidMeterBar,
	liquidGlassBackdrop,
	createWidgetAnimator,
	cubicBezier,
	easings,
	type EasingFn,
	type SpringOptions,
	type SpringPhysics,
	type SpringState,
	type TweenOptions,
	type AnimatePopoverOptions,
	type AnimateMountOptions,
	type ElasticTabIndicatorOptions,
	type LiquidMeterOptions,
	type LiquidGlassBackdropOptions,
	type WidgetAnimator,
	type WidgetAnimatorOptions
} from './motion/index.js';

export {
	arrayMove,
	arrayTransfer,
	createSortableGrid,
	createSortableList,
	createDndContext,
	nativeDragSource,
	nativeDropTarget,
	placeGridItems,
	computeGridDropIndex,
	computeListDropIndex,
	computeMagneticResize,
	closestCenter,
	pointerWithin,
	composeModifiers,
	type SortableGridItem,
	type GridSlot,
	type PlacedGridItem,
	type GridBox,
	type MagneticResizeResult,
	type CollisionCandidate,
	type CollisionArgs,
	type CollisionResult,
	type CollisionDetector,
	type DragTransform,
	type DragModifierArgs,
	type DragModifier,
	type SortableGridOptions,
	type SortableGridState,
	type SortableGridController,
	type SortableOrientation,
	type SortableListOptions,
	type SortableListState,
	type SortableListController,
	type DraggableMeta,
	type DroppableMeta,
	type DndEvent,
	type DndContextOptions,
	type DndContextState,
	type DndContextController,
	type NativeDragAction,
	type NativeDropPayload,
	type NativeDropTargetOptions,
	type NativeDragSourceOptions
} from './dnd/index.js';

export {
	buildInterfaceXml,
	packVariant,
	unpackVariant,
	getDbusConnection,
	callDbusMethod,
	getDbusProperty,
	setDbusProperty,
	getAllDbusProperties,
	watchDbusName,
	watchObjectManager,
	createDbusProxy,
	exportDbusService,
	type DbusArgSpec,
	type DbusMethodSpec,
	type DbusSignalSpec,
	type DbusPropertySpec,
	type DbusInterfaceSpec,
	type DbusBusKind,
	type DbusTarget,
	type DbusCallOptions,
	type ReactiveDbusProperty,
	type DbusProxy,
	type ManagedInterfacesMap,
	type ManagedObjectsMap,
	type ObjectManagerHandlers,
	type ExportDbusServiceOptions,
	type ExportedDbusService,
	type WatchDbusNameCallbacks
} from './dbus/index.js';

export {
	defaultRuntimeSocketPath,
	createIpcServer,
	type IpcHandler,
	type IpcTargetHandlers,
	type IpcRequest,
	type IpcResponse,
	type IpcEventFrame,
	type IpcTargetInfo,
	type IpcDispatcher,
	type IpcServerOptions,
	type IpcServer,
} from './ipc/index.js';

export {
	classifySwipe,
	collectFocusableChildren,
	swipe,
	longPress,
	pan,
	focusTrap,
	rovingTabIndex,
	swipeToDismiss,
	stylus,
	swipeTracker,
	type SwipeDirection,
	type SwipeEvent,
	type SwipeOptions,
	type LongPressOptions,
	type PanMoveEvent,
	type PanOptions,
	type FocusTrapOptions,
	type RovingTabIndexOptions,
	type SwipeToDismissOptions,
	type StylusToolType,
	type StylusEvent,
	type StylusHandlers,
	type SwipeTrackerEndEvent,
	type SwipeTrackerOptions
} from './gestures/index.js';

export {
	formatPickedColor,
	openFile,
	saveFile,
	pickFolder,
	pickColor,
	createToastController,
	type FileFilterSpec,
	type OpenFileOptions,
	type SaveFileOptions,
	type PickFolderOptions,
	type PickColorOptions,
	type PickedColor,
	type ToastOptions,
	type ToastController
} from './dialogs/index.js';

export {
	getConfigDir,
	getDataDir,
	getStateDir,
	getCacheDir,
	JsonStore,
	KeyringStore,
	createSchemaStore,
	writeJsonAtomicAsync,
	type StorageFsAdapter,
	type JsonStoreOptions,
	type KeyringStoreOptions,
	type SchemaKeyDef,
	type SchemaStoreFields
} from './storage/index.js';

export {
	hexToRgb,
	rgbToHex,
	rgbToHsl,
	hslToHex,
	rgbToOklch,
	oklchToRgb,
	hexToOklch,
	oklchToHex,
	relativeLuminance,
	contrastRatio,
	ensureContrast,
	pickReadableOnColor,
	mixHex,
	extractPaletteFromPixels,
	extractPaletteFromFile,
	extractPaletteFromFileAsync,
	type ThemeMode,
	type ResolvedThemeMode,
	type RgbColor,
	type OklchColor,
	type GenerateMaterialTokensOptions,
	type ExtractedPalette,
	type MaterialThemeTokens,
	type ThemeCssOptions,
	type ThemeEngineOptions,
	type ThemeEngine
} from './theme/index.js';

export {
	mountGtk,
	runApp,
	getApp,
	APP_CONTEXT_KEY,
	type MountGtkOptions,
	type MountedGtkApp,
	type RunAppOptions
} from './app.js';
