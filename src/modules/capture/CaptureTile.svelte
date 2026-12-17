<script lang="ts">
	/**
	 * Uniform Screen Capture Quick-Tool ControlTile
	 * (`src/modules/capture/CaptureTile.svelte`).
	 */
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let {
		ctx = null,
		span = 1,
		expanded = false,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext | null;
		span?: number;
		expanded?: boolean;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? captureEngine.ctx);
	const isActive = $derived(captureEngine.toolbarOpen || captureEngine.recording);
	const subtitle = $derived(
		captureEngine.recording
			? `Recording ${captureEngine.elapsedFormatted}`
			: 'Shot · Record · Scan'
	);

	function handleOpen() {
		(onClose ?? onclose)?.();
		if (resolvedCtx) {
			resolvedCtx.emit('capture:open');
		} else {
			void captureEngine.openMode('screenshot', 'region', false);
		}
	}
</script>

<ControlTile
	{span}
	icon="screenshot_region"
	iconFilled={isActive}
	title="Capture"
	shortTitle="Capture"
	{subtitle}
	active={isActive}
	{expanded}
	tooltip="Capture · Screenshot, Record, Scan Text, Translate & Lens"
	actionTooltip="Open Screen Capture"
	onAction={handleOpen}
/>
