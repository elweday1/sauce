<script lang="ts">
	import { onDestroy } from 'svelte';
	import { LayerSurface, registerLayer } from '#ui';
	import { setup } from '#ui/surface';
	import {
		getMaterialGlassController,
		isMaterialGlassOpen,
		setMaterialGlassOpen,
		subscribeMaterialGlassOpen
	} from './index.ts';

	let open = $state(isMaterialGlassOpen());
	const unsub = subscribeMaterialGlassOpen((next) => {
		open = next;
	});
	onDestroy(() => {
		unsub();
	});

	const stage = getMaterialGlassController();

	const attachCanvas = setup((w: any) => stage.attachCanvas(w));

	function handleKeyDown(e: { key?: string; preventDefault?: () => void }) {
		if (e.key === 'Escape') {
			e.preventDefault?.();
			setMaterialGlassOpen(false);
		}
	}

	function handlePointerDown(e: { offsetX?: number }) {
		stage.handlePress(e.offsetX ?? 0);
	}

	function handlePointerUp() {
		stage.handleRelease();
	}

	function handlePointerCancel() {
		stage.handleCancel();
	}

	$effect(() =>
		registerLayer('material-glass.stage', {
			label: 'MaterialGlass Stage',
			description: 'Standalone MaterialGlass optics & spring choreography showcase',
			icon: 'auto_awesome',
			group: 'Overlays',
			ownerModuleId: 'material-glass',
			defaults: {
				layer: 'overlay',
				anchor: [],
				exclusivity: 'ignore',
				keymode: 'on-demand',
				inputMode: 'full'
			}
		})
	);
</script>

{#if open}
	<LayerSurface
		id="material-glass.stage"
		namespace="shell-material-glass"
		title="MaterialGlass Stage"
		windowClass="material-glass-window"
		defaults={{
			layer: 'overlay',
			anchor: [],
			exclusivity: 'ignore',
			keymode: 'on-demand',
			inputMode: 'full'
		}}
		onkeydowncapture={handleKeyDown}
	>
		<drawingarea
			width-request={460}
			height-request={170}
			hexpand
			vexpand
			onpointerdown={handlePointerDown}
			onpointerup={handlePointerUp}
			onpointerleave={handlePointerCancel}
			{@attach attachCanvas}
		/>
	</LayerSurface>
{/if}
