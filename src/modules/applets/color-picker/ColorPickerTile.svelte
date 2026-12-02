<script lang="ts">
	import type { CompositorContract } from '#modules/niri/types';
	import type { PortalContract } from '#modules/xdg-portal/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import {
		getColorPickerContext,
		getColorPickerStore,
		pickScreenColor,
		type ColorPickerModuleConfig
	} from './index.ts';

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
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const compositor = $derived(compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});

	const store = getColorPickerStore();
	const activeHex = $derived(store.current.activeHex);
	const canPick = $derived(Boolean(portal?.pickColor || compositor?.colorPicker?.pickColor));

	let picking = $state(false);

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
			picking = false;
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
	tooltip={`Color Picker · Last color ${activeHex} (Click: Pick from screen · Expand: Formats & WCAG contrast)`}
	actionTooltip="Pick pixel color from screen"
	onAction={() => void handlePick()}
	onExpand={triggerExpand}
/>
