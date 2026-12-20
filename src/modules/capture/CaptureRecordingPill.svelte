<script lang="ts">
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import { applyA11yToWindow, MatIcon } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let { monitor = null, isTablet = false }: { monitor?: any; isTablet?: boolean } = $props();
</script>

<window
	class={['shell-capture-window', { 'tablet-mode': isTablet }]}
	namespace="shell-capture-recording"
	layer="overlay"
	anchor="top right"
	layer-margin-top={18}
	layer-margin-right={18}
	exclusivity="ignore"
	keymode="none"
	{monitor}
	decorated={false}
	{@attach setup((w: any) => applyA11yToWindow(w))}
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
</window>
