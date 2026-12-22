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
export { default as ContextMenu } from './components/ContextMenu.svelte';
export { default as ControlTile } from './components/ControlTile.svelte';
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
export { default as RadialGauge } from './components/RadialGauge.svelte';
export { default as SegmentedControl } from './components/SegmentedControl.svelte';
export { default as SelectBox } from './components/SelectBox.svelte';
export { default as ComboBox } from './components/SelectBox.svelte';
export type { SelectBoxOption } from './lib/types.ts';
export { default as SettingExpanderRow } from './components/SettingExpanderRow.svelte';
export { default as SettingGroup } from './components/SettingGroup.svelte';
export { default as SettingRow } from './components/SettingRow.svelte';
export { default as SettingSelectRow } from './components/SettingSelectRow.svelte';
export { default as SettingSwitchRow } from './components/SettingSwitchRow.svelte';
export { default as ShellBoundary } from './components/ShellBoundary.svelte';
export { default as Slider } from './components/Slider.svelte';
export { default as TrayIcon } from './components/TrayIcon.svelte';
export { default as UndoToast } from './components/UndoToast.svelte';
export { default as VirtualList } from './components/VirtualList.svelte';

// === Shared UI Libraries & Types (`src/ui/lib/*`) ===
export {
	useModuleConfig,
	useConfigRev,
	createConfigRevision,
	type ModuleConfigHandle,
	type ConfigRevisionHandle
} from './lib/module-config.svelte.ts';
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
	createWorkerStateMirror,
	type WorkerMirrorBridge,
	type WorkerStateMirror,
	type WorkerStateMirrorOptions
} from './lib/worker-mirror.svelte.ts';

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

export { passthroughInputRegion } from './lib/input-region.ts';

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

// === Promoted Kit Primitives (Zero-GTK, W3C Events) ===
export {
	KitButton as Button,
	KitSwitch as Switch,
	KitSelect as Select,
	KitRow as Row,
	KitGroup as Group,
	KitSegmented as Segmented,
	KitInput as Input,
	KitTabs as Tabs,
	KitGauge as Gauge,
	KitSparkline as Sparkline,
	KitTile as Tile,
	KitToast as Toast,
	KitCanvas as Canvas,
	KitPopover as Popover,
	LayerPopover,
	LayerSurface,
	PopoverHost,
	kitCss,
	KitButton,
	KitSwitch,
	KitSlider,
	KitRow,
	KitGroup,
	KitSegmented,
	KitSelect,
	KitInput,
	KitTabs,
	KitGauge,
	KitSparkline,
	KitTile,
	KitContextMenu,
	KitToast,
	KitIcon,
	KitCanvas,
	KitPopover,
	type SegmentedOption,
	type SelectOption,
	type KitCanvasDrawContext,
	type KitTabItem,
	type KitMenuItem,
	computeLayerWindowOrigin,
	computeAnchoredPosition,
	getMonitorWorkarea,
	getLayerWindowRect,
	resolveTriggerRect,
	measureNaturalSize,
	type Rect,
	type AnchorPlacement,
	type LayerWindowAnchors,
	type LayerWindowMargins,
	type LayerWindowMetrics,
	type AnchorComputeOptions,
	type ComputedAnchorPosition,
	applyEmptyInputRegion,
	applyRectsInputRegion,
	applyScrimWithHoles,
	clearInputRegion,
	POPOVER_HOST_KEY,
	createPopoverCoordinator,
	type PopoverHostContext,
	type PopoverTelemetry,
	type ScrimRequest,
	type WindowPortalEntry
} from '../kit/index.ts';
