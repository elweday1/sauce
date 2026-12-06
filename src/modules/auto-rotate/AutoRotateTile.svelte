<script lang="ts">
	/**
	 * Uniform Auto-Rotate Quick-Toggle ControlTile
	 * (`src/modules/auto-rotate/AutoRotateTile.svelte`).
	 *
	 * - Rendered only when `inputMode.hasAccelerometer` is true.
	 */
	import type { DeviceOrientation, InputModeContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getAutoRotateContext, type AutoRotateTileConfig } from './index.ts';

	let {
		ctx,
		host,
		span = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<AutoRotateTileConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<AutoRotateTileConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAutoRotateContext());
	const inputMode = $derived<InputModeContract | undefined>(
		resolvedCtx?.useOptional<InputModeContract>('input-mode') ??
			host?.registry?.useOptional<InputModeContract>('input-mode')
	);

	function formatOrientation(orient: DeviceOrientation): string {
		switch (orient) {
			case 'left-up':
				return 'Left Up';
			case 'right-up':
				return 'Right Up';
			case 'bottom-up':
				return 'Inverted';
			case 'normal':
			default:
				return 'Normal';
		}
	}

	const orientationLabel = $derived(
		inputMode ? formatOrientation(inputMode.orientation) : 'Normal'
	);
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
		onAction={inputMode.setAutoRotate
			? () => void inputMode.setAutoRotate?.(!inputMode.autoRotate)
			: undefined}
		onExpand={() => resolvedCtx?.emit('cc:subpage', 'displays')}
	/>
{/if}
