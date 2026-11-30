/**
 * DMS Shell Shared Library — reusable desktop-shell components, state helpers, lyrics & telemetry engines.
 * Anything generic to GTK4/Svelte lives in `svelte-gjs`; desktop-shell UI patterns live here.
 */

export { default as ContextMenu } from './components/ContextMenu.svelte';
export { default as ActionRow } from './components/ActionRow.svelte';
export { default as SegmentedControl } from './components/SegmentedControl.svelte';
export { default as PopoverHeader } from './components/PopoverHeader.svelte';
export { default as WavySeekbar } from './components/WavySeekbar.svelte';
export { default as LyricsView } from './components/LyricsView.svelte';
export { default as BarLyricLine } from './components/BarLyricLine.svelte';
export { default as CoverImage } from './components/CoverImage.svelte';
export { default as BlurredBackdrop } from './components/BlurredBackdrop.svelte';
export { default as TrayIcon } from './components/TrayIcon.svelte';
export { default as DBusMenuPopover } from './components/DBusMenuPopover.svelte';
export type { ContextMenuApi, ContextMenuItem, SegmentOption, DBusMenuApi } from './types.js';
export { default as MiniMetricChart } from './components/MiniMetricChart.svelte';
export { default as AdvancedMediaPlayer } from './components/AdvancedMediaPlayer.svelte';
export { default as BatteryHistoryChart } from './components/BatteryHistoryChart.svelte';
export { default as WallpaperPicker } from './components/WallpaperPicker.svelte';
export { default as PasswordShapes } from './components/PasswordShapes.svelte';
export { default as ControlTile } from './components/ControlTile.svelte';
export { default as ShellBoundary } from './components/ShellBoundary.svelte';
export type { ControlTileSlider, ControlTileSpec } from './types.js';

export { default as MatIcon } from '../components/MatIcon.svelte';
export { default as MaterialSlider } from '../components/MaterialSlider.svelte';
export { default as RadialGauge } from '../components/RadialGauge.svelte';
export { default as SparklineChart } from '../components/SparklineChart.svelte';
export { default as BatteryMeter } from '../components/BatteryMeter.svelte';
export { default as MediaVisualizer } from '../components/MediaVisualizer.svelte';

export {
	getShellStatePath,
	readShellState,
	writeShellState,
	togglePinEntry,
	sortPinnedFirst
} from './lib/state-store.js';
export {
	normalizeTrackQuery,
	parseLrc,
	parseTtml,
	parseLyricsPlus,
	prepareLyricGroups,
	buildLyricsItems,
	findActiveGroupIndex,
	findCentreItemIndex,
	computePartFillRatio,
	isRtlText,
	fetchLyrics,
	createDemoLyricsResult,
	type LyricWord,
	type LyricRawLine,
	type LyricPart,
	type LyricGroup,
	type LyricDisplayItem,
	type LyricsResult,
	type LyricsProviderId,
	type LyricsSyncKind,
	type LyricsQuery
} from './lib/lyrics.js';
export { extractArtAccent, type ArtAccent } from './lib/art-accent.js';
export {
	loadBatteryHistory,
	segmentBatterySamples,
	parseGdbusHistoryOutput,
	classifySampleKind,
	translateBatteryState,
	type BatterySample,
	type BatterySegment,
	type BatterySegmentKind,
	type BatteryHistoryData
} from './lib/battery-history.js';
export { formatUptime, hexToRgba, truncate } from '../lib/format.js';
export {
	buildShellCss,
	buildDmsBarCss,
	getHomeDir,
	loadShellConfig,
	loadDmsBarConfig,
	shouldAutoOpen,
	type ShellConfig,
	type ShellPalette,
	type DmsBarConfig,
	type DmsPalette
} from '../lib/theme.js';
