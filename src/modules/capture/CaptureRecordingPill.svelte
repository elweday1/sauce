<script lang="ts">
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import { applyA11yToWindow, LayerSurface, MatIcon } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let { monitor = null, isTablet = false }: { monitor?: any; isTablet?: boolean } = $props();
</script>

<LayerSurface
	id="capture.recording"
	namespace="shell-capture-recording"
	windowClass={['shell-capture-window', { 'tablet-mode': isTablet }]}
	defaults={{
		layer: 'overlay',
		anchor: ['top', 'right'],
		margin: { top: 18, right: 18, bottom: 0, left: 0 },
		exclusivity: 'ignore',
		keymode: 'none',
		inputMode: 'full',
		transition: 'fade',
		durationMs: 140
	}}
	meta={{
		label: 'Recording Indicator',
		description: 'Active screen recording timer and stop button',
		icon: 'radio_button_checked',
		group: 'Capture',
		ownerModuleId: 'capture'
	}}
	{monitor}
	onWindowBind={(w) => { if (w) applyA11yToWindow(w); }}
>
	<button
		class="cap-rec-pill"
		{@attach blurTarget('pill')}
		focusable
		aria-label={`Recording ${captureEngine.elapsedFormatted}. Activate to stop recording`}
		tooltip="Click to stop recording"
		onclick={() => captureEngine.stopRecording()}
	>
		<box spacing={8} valign="center">
			<MatIcon name="radio_button_checked" size={16} class="shell-danger-icon" />
			<label class="cap-rec-time shell-num">{captureEngine.elapsedFormatted}</label>
			<label class="cap-rec-stop">Stop</label>
		</box>
	</button>
</LayerSurface>
