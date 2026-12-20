<script lang="ts">
	import { announce, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import { applyA11yToWindow, MatIcon } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let { monitor = null, isTablet = false }: { monitor?: any; isTablet?: boolean } = $props();
</script>

<window
	class={['shell-capture-window', { 'tablet-mode': isTablet }]}
	namespace="shell-capture-countdown"
	layer="overlay"
	anchor="top"
	layer-margin-top={28}
	exclusivity="ignore"
	keymode="exclusive"
	{monitor}
	decorated={false}
	{@attach setup((w: any) => {
		applyA11yToWindow(w);
		announce(w, `Capturing in ${captureEngine.countdownRemaining} seconds`, 'high');
	})}
	{@attach shortcut('Escape', () => captureEngine.cancelCountdown())}
>
	<box class="shell-surface-popover cap-countdown-pill" spacing={10} valign="center" {@attach blurTarget('pill')}>
		<MatIcon name="timer" size={18} class="shell-primary-icon" />
		<label class="cap-countdown-text shell-num">
			Capturing in {captureEngine.countdownRemaining}s…
		</label>
		<button
			class="shell-chip sm"
			focusable
			aria-label="Cancel capture countdown"
			onclick={() => captureEngine.cancelCountdown()}
		>
			Cancel
		</button>
	</box>
</window>
