/**
 * `#ui` (`src/ui/index.ts`) — Shared Accessible Desktop Shell UI Library.
 *
 * Organized cleanly into:
 * - `src/ui/components/*`: reusable GTK4 + Svelte 5 UI primitives
 * - `src/ui/lib/*`: shared UI libraries, async media/backdrop caches, Cairo color sampling & types
 *
 * Module-specific libraries & views (`lyrics`, `art-accent`, `battery-history`, etc.)
 * live inside their owning modules; shared persistence (`createShellStore`, etc.) lives in `#host`.
 */

// === Shared UI Components (`src/ui/components/*`) ===
export { default as A11yQuickPanel } from './components/A11yQuickPanel.svelte';
export { default as ActionRow } from './components/ActionRow.svelte';
export { default as AudioVisualizer } from './components/AudioVisualizer.svelte';
export { default as AuthScreen } from './components/AuthScreen.svelte';
export { default as BlurredBackdrop } from './components/BlurredBackdrop.svelte';
export { default as ConfirmBanner } from './components/ConfirmBanner.svelte';
export { default as ContainerChrome } from './components/ContainerChrome.svelte';
export { default as ContextMenu } from './components/ContextMenu.svelte';
export { default as ControlTile } from './components/ControlTile.svelte';
export { default as GlassRimOverlay } from './components/GlassRimOverlay.svelte';
export { default as SurfaceFrame } from './components/SurfaceFrame.svelte';
export { default as EdgeStripHost } from './components/EdgeStripHost.svelte';
export { default as LayerSurface } from './components/LayerSurface.svelte';
export {
	countLayerOverrides,
	formatLayerAnchor,
	getLayerMeta,
	getLayerOverride,
	getLayerVersion,
	hasLayerOverride,
	listLayers,
	mergeLayerSpec,
	registerLayer,
	resetAllLayers,
	resetLayer,
	resolveLayer,
	resolveLayerDefaults,
	resolveLayerTransitionOptions,
	setLayerOverride,
	type LayerEdge,
	type LayerExclusivity,
	type LayerInputMode,
	type LayerKeymode,
	type LayerMargins,
	type LayerPlane,
	type LayerRegistrationMeta,
	type LayerSpec,
	type LayerSpecPatch,
	type LayerTransitionPreset,
	type RegisteredLayer
} from './lib/layers.svelte.ts';
export type { EdgeStripGeometry, EdgeStripItem } from './lib/edge-strip.ts';
export { getEdgeStripGeometry, setEdgeStripGeometry } from './lib/edge-strip.ts';
export { default as SurfaceButton } from './components/SurfaceButton.svelte';
export { default as SurfaceCard } from './components/SurfaceCard.svelte';
export { default as ToneBadge } from './components/ToneBadge.svelte';
export { default as GlanceView } from './components/GlanceView.svelte';
export {
	registerGlance,
	resolveGlance,
	resolveActions,
	hasGlance,
	listGlances,
	type Action,
	type Face,
	type Glance,
	type GlanceSource,
	type GlanceTone,
	type Toggle,
	type ViewHeader
} from './lib/glance.svelte.ts';
export {
	resolveSurfaceMaterial,
	type SurfaceInnerGlowSpec,
	type SurfaceMaterialDescriptor,
	type SurfaceRimSpec
} from './lib/surface-material.ts';
export { default as CoverImage } from './components/CoverImage.svelte';
export { default as DBusMenuPopover } from './components/DBusMenuPopover.svelte';
export { default as GpuBarChart } from './components/GpuBarChart.svelte';
export { default as GpuLineChart } from './components/GpuLineChart.svelte';
export { default as Icon } from './components/Icon.svelte';
export { default as LiveThumbFrame } from './components/LiveThumbFrame.svelte';
export { default as MatIcon } from './components/Icon.svelte';
export { default as MiniMetricChart } from './components/MiniMetricChart.svelte';
export { default as PanelScroll } from './components/PanelScroll.svelte';
export { default as PasswordIndicator } from './components/PasswordIndicator.svelte';
export type PillPopoverPosition = 'top' | 'bottom' | 'left' | 'right';
export { default as PillPopover } from './components/PillPopover.svelte';
export { default as PopoverHeader } from './components/PopoverHeader.svelte';
export { default as PresentationScope } from './components/PresentationScope.svelte';
export { default as SegmentedControl } from './components/SegmentedControl.svelte';
export { default as SelectBox } from './components/SelectBox.svelte';
export { default as ComboBox } from './components/SelectBox.svelte';
export type { SelectBoxOption } from './lib/types.ts';
export { default as EmptyState } from './components/EmptyState.svelte';
export { default as OverlayShell } from './components/OverlayShell.svelte';
export { default as PanelShell } from './components/PanelShell.svelte';
export { default as StatusBanner } from './components/StatusBanner.svelte';
export { default as StatusPill } from './components/StatusPill.svelte';
export { default as ShellBoundary } from './components/ShellBoundary.svelte';
export { default as Slider } from './components/Slider.svelte';
export { default as TrayIcon } from './components/TrayIcon.svelte';
export { default as UndoToast } from './components/UndoToast.svelte';
export { default as VirtualList } from './components/VirtualList.svelte';

// === Shared UI Libraries & Types (`src/ui/lib/*`) ===
export {
	compileStyleRules,
	dismissPopover,
	measureBounds,
	requestFrame,
	type ElementBounds,
	type KeyframeRule,
	type StyleDecl,
	type StyleLength,
	type StyleRule
} from './lib/platform-ui.ts';

export {
	useModuleConfig,
	useConfigRev,
	createConfigRevision,
	type ModuleConfigHandle,
	type ConfigRevisionHandle
} from './lib/module-config.svelte.ts';
export {
	useDeferredReady,
	useCopyFeedback,
	useMonitorMetrics,
	useCapability,
	type DeferredReadyHandle,
	type CopyFeedbackOptions,
	type CopyFeedbackHandle,
	type MonitorMetricsOptions,
	type MonitorMetricsHandle,
	type CapabilityHostLike
} from './lib/surface-hooks.svelte.ts';
export {
	providePresentation,
	usePresentation
} from './lib/presentation.ts';

export {
	createRetainedValue,
	createRetainedList,
	type RetainedValueStore,
	type RetainedListStore
} from './lib/bus-state.svelte.ts';

export {
	createHardwareBusClient,
	type HardwareBusClient
} from './lib/hardware-bus.svelte.ts';

export {
	createWmBusClient,
	getSharedWmBusClient,
	type WmBusClient,
	type WmColumnInfo,
	type WmColumnTab
} from './lib/wm-bus.svelte.ts';

export {
	applyA11yGlobally,
	applyA11yToWindow,
	applyPersistedA11yOnStartup,
	getA11yStore,
	setA11yBaseFontSize
} from './lib/a11y-state.ts';

export {
	loadImage,
	getImageSize,
	probeImageFileSize,
	releaseImage,
	type ImageHandle,
	type ImageSize
} from './lib/image.ts';

export {
	evictBlurCache,
	loadBlurredTextureAsync,
	peekBlurTextureCache,
	preloadBlurredBackdrop
} from './lib/blurred-backdrop-cache.ts';

export {
	requestThumbnail,
	requestThumbnailImage,
	evictThumbnailCache,
	getThumbnailCacheDir,
	getThumbnailCacheStats,
	type ThumbnailRequestOptions,
	type ThumbnailCacheStats
} from './lib/thumbnail-cache.ts';

export {
	contextMenuTrigger,
	type ContextMenuTriggerOptions
} from './lib/context-menu-trigger.ts';

export {
	launchDesktopApp,
	openUriInAppScope,
	spawnInAppScope,
	type DesktopLaunchOptions
} from './lib/desktop-launch.ts';

export {
	pickFiles,
	type FilePickerOptions
} from './lib/file-picker.ts';

export {
	collectWindowMenuItems,
	registerWindowDecorator,
	resolveWindowDecoration,
	type WindowAudioDecoration,
	type WindowDecoration,
	type WindowDecorationTarget,
	type WindowDecorator
} from './lib/window-decorators.svelte.ts';

export {
	createModalTransition,
	type ModalSpringOptions,
	type ModalTransitionController,
	type ModalTransitionOptions
} from './lib/modal-transition.ts';

export {
	inputRegionWidgets,
	passthroughInputRegion,
	registerInputRegionProvider
} from './lib/input-region.ts';

export {
	ContainerChromeAnchor,
	ContainerChromeResizeEdge,
	formatContainerChromeName,
	resolveChromeAnchorBits,
	triggerChromeStartMove,
	triggerChromeStartResize,
	type ContainerChromeAnchorInput,
	type ContainerChromeEdgeName,
	type ContainerChromeHandle,
	type ContainerChromeLayoutSpec,
	type ContainerChromeMargin,
	type ContainerChromeTarget
} from './lib/container-chrome.ts';

export {
	POPOVER_WIDTH_COMPACT,
	POPOVER_WIDTH_WIDE,
	popoverMaxBodyHeight
} from './lib/popover-metrics.ts';

export {
	hexToRgb01,
	hasAncestorCssClass,
	sampleWidgetColor,
	isWidgetLightSurface,
	isHighContrastWidget,
	isDiffNoColorWidget,
	isTabletModeWidget,
	isWidgetFocusVisible,
	sampleNamedColor,
	sampleWidgetPalette,
	type Rgb01,
	type Rgba01,
	type SampledWidgetPalette
} from './lib/cairo-colors.ts';

export {
	clearGskSnapshotFunc,
	createGskCanvasWidget,
	gskBuildArcPath,
	gskBuildAreaPath,
	gskBuildCirclePath,
	gskBuildMarkerPath,
	gskBuildPolylinePath,
	gskBuildRoundedRectPath,
	gskBuildSquirclePath,
	gskBuildTopRoundedRectPath,
	gskCreateStroke,
	gskCreateTextLayout,
	gskDrawText,
	gskFillLinearGradient,
	gskFillRoundedRect,
	gskFillSolid,
	gskMeasureText,
	gskPoint,
	gskRect,
	gskRgba,
	gskStrokeLinearGradient,
	gskStrokeSolid,
	gskWithHorizontalFadeMask,
	setGskSnapshotFunc,
	type GskColorStopSpec,
	type GskRgb01,
	type GskSnapshotCallback,
	type GskStrokeOptions,
	type GskTextLayoutHandle,
	type GskTextOptions,
	type GpuBarTone,
	type GpuBarChartItem,
	type GpuLineMarkerShape,
	type GpuLineChartSegment,
	type GpuLineChartTick,
	type GpuLineChartHoverPoint
} from './lib/gsk.ts';

export {
	formatTime12H,
	formatCountdown,
	truncate,
	formatUptime,
	hexToRgba
} from './lib/format.ts';

export {
	generateQrMatrix,
	buildWifiQrString,
	type QrMatrix
} from './lib/qr.ts';

export type {
	ContextMenuItem,
	ContextMenuApi,
	SegmentOption,
	DBusMenuApi,
	DBusMenuBackendLike,
	DBusMenuEntryLike,
	DBusMenuTrayItemLike,
	OskControllerLike,
	AuthScreenMonitor,
	AuthScreenGlassContext,
	ControlTileSlider,
	ControlTileMeter,
	ControlTileSpec,
	UndoToastLevel,
	UndoToastItem,
	A11ySettingsState
} from './lib/types.ts';

// === Shared Device Icon Classification ===
export {
	classifyDevice,
	batteryLevelIcon,
	wifiFrequencyToBand,
	rssiToSignal,
	type DeviceCategory,
	type DeviceClassification,
	type DeviceSignalInput
} from './lib/device-icons.ts';

// === Shared Auth Screen Stylesheet & Session-Lock Host Contract ===
export { default as authScreenCss } from './lib/auth-screen.css';
export type {
	LockSessionProvider,
	LockWidgetHostContract,
	LockWidgetSlot,
	LockWidgetSpec
} from './lib/session-lock-host.ts';

// === Wayland Input Region & Workarea Helpers ===
export {
	applyEmptyInputRegion,
	applyRectsInputRegion,
	clearInputRegion,
	type Rect
} from './lib/input-region.ts';
export { getSurfaceMonitorWorkarea as getMonitorWorkarea } from './lib/surface.ts';

// === Shared Edge Auto-Hide / Reveal & Editable 2D Grid Primitives ===
export { default as EditableGridHeader } from './components/EditableGridHeader.svelte';
export { default as EditableGridStage } from './components/EditableGridStage.svelte';
export {
	clearTimerMap,
	computeEdgeAnchorString,
	createEdgeRevealController,
	createMonitorFocusController,
	getEdgeHotspotSwipeDirection,
	getEdgeRevealTransition,
	isOutputFocused,
	isOutputFullscreen,
	isOutputMaximized,
	isOutputMaximizedOrTiled,
	memoAttach,
	pruneKeyedMaps,
	pruneMonitorRecord,
	resolveTargetMonitorKey,
	splitCompositeKey,
	type EdgeCompositorLike,
	type EdgeMonitorTarget,
	type EdgePosition,
	type EdgeRevealController,
	type EdgeRevealOptions,
	type EdgeRevealTransition,
	type EdgeSwipeDirection,
	type EdgeVisibilityMode,
	type MonitorFocusController,
	type MonitorFocusControllerOptions
} from './lib/edge-reveal.svelte.ts';
export {
	buildEditableGridMenuItems,
	computeGridRowHeight,
	createEditableGridDnd,
	createUndoStack,
	moveItemInArray,
	resolveActiveModuleHandle,
	snapGridSpan,
	useDelayedPresence,
	useLazySurfaceComponent,
	type EditableGridDndHandle,
	type EditableGridDndOptions,
	type EditableGridMenuOptions,
	type LazySurfaceComponentHandle,
	type LazySurfaceComponentOptions,
	type UndoStackHandle
} from './lib/editable-grid.svelte.ts';

// === Shared Pure Emoji Catalog & Safe Math / Unit Evaluator ===
export {
	EMOJI_AND_SYMBOLS,
	EMOJI_BY_ID,
	EMOJI_CATALOG,
	EMOJI_CATEGORIES,
	getCategoryLabel,
	searchEmojiCatalog,
	type EmojiCategoryId,
	type EmojiEntry
} from './lib/emoji-data.ts';
export {
	convertTemperature,
	detectAutoUnitConversion,
	evaluateMathOrUnit,
	evaluatePureMath,
	evaluateSafeMath,
	formatNumberClean,
	formatNumberCompact,
	formatRadixInteger,
	normalizeTempUnit,
	parseRadixInteger,
	type CalcEvaluation,
	type PureMathOptions
} from './lib/math-eval.ts';

// === Stage 3 & 4 Core Primitives (Lifecycle, Scope, Nav, ActionPipe, Surface) ===
export {
	WM_ACTION_EVENTS,
	findMissingWmActions,
	type WmActionEventName,
	type WmActionKey
} from './lib/action-pipe.ts';
export {
	createProviderLifecycle,
	type Disposer,
	type ProviderLifecycle,
	type RetryOptions
} from './lib/provider-lifecycle.ts';
export { createScopeMap, type ScopeMap } from './lib/scope-map.svelte.ts';
export {
	createListNav,
	type ListNavController,
	type ListNavKeyEvent,
	type ListNavOptions
} from './lib/list-nav.ts';
export {
	createPresence,
	type PresenceController,
	type PresenceOptions,
	type PresencePhase,
	type PresenceSnapshot,
	type PresenceSpringConfig
} from './lib/presence.svelte.ts';
export {
	resolvePlacement,
	type LogicalAlign,
	type LogicalSide,
	type PlacementInsets,
	type PlacementOptions,
	type PlacementRect,
	type PlacementSize,
	type ResolvedPlacement
} from './lib/placement.ts';
export {
	createDismissPolicy,
	dismissTopmostSurface,
	getDismissStackDepth,
	type DismissPolicyHandle,
	type DismissPolicyOptions
} from './lib/dismiss-policy.ts';
export {
	SURFACE_FAMILY_KINDS,
	filterBySurface,
	hasSurface,
	resolveSurfaceKind,
	resolveSurfaceLoader,
	type SurfaceBearer,
	type SurfaceFamily
} from './lib/surface-families.ts';
export {
	UI_PRIMITIVE_NAMES,
	getPrimitiveSkinRevision,
	getSlotRevision,
	listActivePrimitiveSkinLayers,
	listRegisteredSlots,
	registerPrimitiveSkins,
	registerSlot,
	resolvePrimitiveSkin,
	resolveSlot,
	resolveSlots,
	resolveLayerStack,
	type SlotEntry,
	type SlotRegistrationOptions,
	type UiPrimitiveName,
	type UiPrimitiveSnippetMap
} from './lib/slots.svelte.ts';
