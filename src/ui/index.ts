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
export { default as BlurredBackdrop } from './components/BlurredBackdrop.svelte';
export { default as ContextMenu } from './components/ContextMenu.svelte';
export { default as ControlTile } from './components/ControlTile.svelte';
export { default as CoverImage } from './components/CoverImage.svelte';
export { default as DBusMenuPopover } from './components/DBusMenuPopover.svelte';
export { default as LiveThumbFrame } from './components/LiveThumbFrame.svelte';
export { default as MatIcon } from './components/MatIcon.svelte';
export { default as MaterialSlider } from './components/MaterialSlider.svelte';
export { default as MiniMetricChart } from './components/MiniMetricChart.svelte';
export { default as PasswordShapes } from './components/PasswordShapes.svelte';
export { default as PopoverHeader } from './components/PopoverHeader.svelte';
export { default as RadialGauge } from './components/RadialGauge.svelte';
export { default as SegmentedControl } from './components/SegmentedControl.svelte';
export { default as ShellBoundary } from './components/ShellBoundary.svelte';
export { default as TrayIcon } from './components/TrayIcon.svelte';
export { default as UndoToast } from './components/UndoToast.svelte';

// === Shared UI Libraries & Types (`src/ui/lib/*`) ===
export {
	applyA11yGlobally,
	applyA11yToWindow,
	applyPersistedA11yOnStartup,
	getA11yStore,
	setA11yBaseFontSize
} from './lib/a11y-state.ts';

export { evictBlurCache, preloadBlurredBackdrop } from './lib/blurred-backdrop-cache.ts';

export {
	requestThumbnail,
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
	createModalTransition,
	type ModalTransitionController,
	type ModalTransitionOptions
} from './lib/modal-transition.ts';

export { passthroughInputRegion } from './lib/input-region.ts';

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
	ControlTileSlider,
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

// === Pluggable External App Theme Sync Targets ===
export {
	createDefaultThemeSyncTargets,
	gtkThemeSyncTarget,
	kittyThemeSyncTarget,
	ghosttyThemeSyncTarget,
	footThemeSyncTarget,
	qt6ctThemeSyncTarget,
	kdeGlobalsThemeSyncTarget
} from './lib/theme-sync-targets.ts';
