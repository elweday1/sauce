<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { CompositorContract, PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability } from '#ui';
	import {
		getColorPickerContext,
		getColorPickerStore,
		normalizeHex,
		pickScreenColor,
		type ColorPickerModuleConfig
	} from './color-picker.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		config,
		portal: portalProp,
		compositor: compositorProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<ColorPickerModuleConfig>;
		config?: ColorPickerModuleConfig;
		portal?: PortalContract | null;
		compositor?: CompositorContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getColorPickerContext());
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, null, 'portal');
	const compCap = useCapability<CompositorContract>(() => resolvedCtx, null, 'compositor');
	const portal = $derived(portalProp ?? portalCap.value ?? null);
	const compositor = $derived(compositorProp ?? compCap.value ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});

	const store = getColorPickerStore();
	const activeHex = $derived(normalizeHex(store.current.activeHex) ?? '#86B7E8');
	const canPick = $derived(Boolean(portal?.pickColor || compositor?.colorPicker?.pickColor));

	let picking = $state(false);
	let destroyed = false;
	onDestroy(() => {
		destroyed = true;
	});

	async function handlePick() {
		if (picking) return;
		if (!canPick) {
			triggerExpand?.();
			return;
		}
		picking = true;
		try {
			await pickScreenColor(portal, compositor, effectiveConfig);
		} finally {
			if (!destroyed) picking = false;
		}
	}
</script>

<ControlTile
	{span}
	icon="colorize"
	title="Color Picker"
	shortTitle={activeHex}
	subtitle={picking ? 'Picking pixel…' : activeHex}
	active={picking}
	{expanded}
	tooltip={canPick
		? `Color Picker · Last color ${activeHex} (Click: Pick from screen · Expand: Formats & WCAG contrast)`
		: `Color Picker · Last color ${activeHex} (Click: Open color converter & WCAG contrast)`}
	actionTooltip={canPick ? 'Pick pixel color from screen' : 'Open Color Picker panel'}
	onAction={() => void handlePick()}
	onExpand={triggerExpand}
/>
