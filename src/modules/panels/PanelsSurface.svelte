<script lang="ts">
	/**
	 * Panels Coordinator (`src/modules/panels/PanelsSurface.svelte`).
	 *
	 * Mounts the primary bottom panel strip plus an optional continuous top-bar panel
	 * (reusing the exact same `PanelStrip` + `EdgeStripHost` engine).
	 */
	import { registerLayer, useConfigRev } from '#ui';
	import { getPanelsContext, type PanelsConfig } from './index.ts';
	import { panelEntries, TOP_BAR_PANEL_PRESET, type PanelEntry } from './panels-layout.svelte.ts';
	import PanelStrip from './PanelStrip.svelte';

	const ctx = getPanelsContext();
	const configRev = useConfigRev(() => ctx);
	const cfg = $derived<PanelsConfig>((void configRev.value, ctx?.config ?? {}));
	const islandHeight = $derived(Number(cfg.height ?? 64));
	const topBarHeight = $derived(Number(cfg.topBarHeight ?? TOP_BAR_PANEL_PRESET.height));
	const pillHeight = $derived(Number(cfg.pillHeight ?? 30));
	const itemSpacing = $derived(Number(cfg.itemSpacing ?? TOP_BAR_PANEL_PRESET.spacing));
	const iconSize = $derived(Number(cfg.iconSize ?? 14));
	const marginBottom = $derived(Number(cfg.marginBottom ?? 4));
	const marginSide = $derived(Number(cfg.marginSide ?? 16));
	const showBottom = $derived(Boolean(cfg.showBottomPanel));
	const showTop = $derived(cfg.showTopBarMirror !== false);
	const topHasDock = $derived(
		showTop &&
			TOP_BAR_PANEL_PRESET.items.some((e) => e === 'dock' || (Array.isArray(e) && e.includes('dock')))
	);
	const items = $derived<readonly PanelEntry[]>(
		topHasDock
			? panelEntries().flatMap<PanelEntry>((e) =>
					e === 'dock' ? [] : Array.isArray(e) ? [e.filter((m) => m !== 'dock')] : [e]
				)
			: panelEntries()
	);

	// Register active panel layers with Settings → Layers (including owner content editor pane).
	$effect(() => {
		const offBottom = showBottom
			? registerLayer('panels', {
					label: 'Bottom Panel',
					description: 'Floating bottom panel islands hosting module glances, strips, and views',
					icon: 'dock_to_bottom',
					group: 'Panels',
					ownerModuleId: 'panels',
					relatedPage: 'workspace/panels',
					supportsSize: true,
					defaults: {
						layer: 'top',
						anchor: ['bottom', 'left', 'right'],
						margin: { top: 0, right: marginSide, bottom: marginBottom, left: marginSide },
						exclusivity: cfg.reserveSpace !== false ? islandHeight : 'ignore',
						keymode: 'none',
						inputMode: 'children',
						outerSize: islandHeight
					},
					loadContentPane: () => import('./PanelsLayoutPane.svelte').then((m) => m.default)
				})
			: null;
		const offTop = showTop
			? registerLayer('panels-top', {
					label: 'Top Bar Panel',
					description: 'Continuous top-edge bar built with the panels system',
					icon: 'view_stream',
					group: 'Panels',
					ownerModuleId: 'panels',
					relatedPage: 'workspace/panels',
					supportsSize: true,
					defaults: {
						layer: 'top',
						anchor: ['top', 'left', 'right'],
						margin: {
							top: TOP_BAR_PANEL_PRESET.marginEdge,
							right: TOP_BAR_PANEL_PRESET.marginSide,
							bottom: 0,
							left: TOP_BAR_PANEL_PRESET.marginSide
						},
						exclusivity: TOP_BAR_PANEL_PRESET.reserveSpace ? topBarHeight : 'ignore',
						keymode: 'none',
						inputMode: 'children',
						outerSize: topBarHeight
					},
					loadContentPane: () => import('./PanelsLayoutPane.svelte').then((m) => m.default)
				})
			: null;
		return () => {
			offBottom?.();
			offTop?.();
		};
	});
</script>

{#if showBottom}
	<PanelStrip
		id="bottom"
		inputScope="panels"
		edge="bottom"
		surfaceMode="islands"
		height={islandHeight}
		{pillHeight}
		{iconSize}
		marginEdge={marginBottom}
		{marginSide}
		spacing={itemSpacing}
		reserveSpace={cfg.reserveSpace !== false}
		ccGlances={['wifi', 'audio', 'battery']}
		{items}
		registerNotifController={true}
		title="Panels"
	/>
{/if}

{#if showTop}
	<PanelStrip
		id={TOP_BAR_PANEL_PRESET.id}
		inputScope="panels-top"
		edge={TOP_BAR_PANEL_PRESET.edge}
		surfaceMode={TOP_BAR_PANEL_PRESET.surfaceMode}
		height={topBarHeight}
		{pillHeight}
		{iconSize}
		marginEdge={TOP_BAR_PANEL_PRESET.marginEdge}
		marginSide={TOP_BAR_PANEL_PRESET.marginSide}
		spacing={itemSpacing}
		reserveSpace={TOP_BAR_PANEL_PRESET.reserveSpace}
		ccGlances={TOP_BAR_PANEL_PRESET.ccGlances}
		items={TOP_BAR_PANEL_PRESET.items}
		registerNotifController={!showBottom}
		title="Panels Top Bar"
	/>
{/if}
