<script lang="ts">
	/**
	 * Uniform Auto-Rotate Quick-Toggle ControlTile (`src/modules/auto-rotate/AutoRotateTile.svelte`).
	 */
	import type { DeviceOrientation, InputModeContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability, type CapabilityHostLike } from '#ui';
	import { getAutoRotateContext, type AutoRotateTileConfig } from './index.ts';

	const ORIENTATION_LABELS: Record<DeviceOrientation, string> = {
		'left-up': 'Left Up',
		'right-up': 'Right Up',
		'bottom-up': 'Inverted',
		normal: 'Normal'
	};

	let {
		ctx,
		host,
		span = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<AutoRotateTileConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<AutoRotateTileConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAutoRotateContext());
	const inputModeCap = useCapability<InputModeContract>(() => resolvedCtx, () => host, 'input-mode');
	const inputMode = $derived(inputModeCap.value);
	const orientationLabel = $derived(inputMode ? (ORIENTATION_LABELS[inputMode.orientation] ?? 'Normal') : 'Normal');
</script>

{#if inputMode?.hasAccelerometer}
	<ControlTile
		{span}
		icon={inputMode.autoRotate ? 'screen_rotation' : 'screen_lock_rotation'}
		iconFilled={inputMode.autoRotate}
		title="Auto-Rotate"
		shortTitle="Rotate"
		subtitle={inputMode.autoRotate ? orientationLabel : 'Locked'}
		active={inputMode.autoRotate}
		{expanded}
		tooltip={inputMode.autoRotate
			? `Auto-Rotate: On (${orientationLabel}) · Right-click for Displays`
			: 'Auto-Rotate: Locked · Click to enable · Right-click for Displays'}
		actionTooltip={inputMode.autoRotate ? 'Lock screen rotation' : 'Enable automatic screen rotation'}
		onAction={inputMode.setAutoRotate ? () => void inputMode.setAutoRotate?.(!inputMode.autoRotate) : undefined}
		onExpand={() => resolvedCtx?.emit('cc:subpage', 'displays')}
	/>
{/if}
