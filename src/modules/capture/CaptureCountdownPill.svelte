<script lang="ts">
	import { announce, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import { applyA11yToWindow, LayerSurface, MatIcon } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let { monitor = null, isTablet = false }: { monitor?: any; isTablet?: boolean } = $props();
	let cleanup: (() => void) | null = null;
	const a11yAttach = setup((w: any) => {
		applyA11yToWindow(w);
		announce(w, `Capturing in ${captureEngine.countdownRemaining} seconds`, 'high');
	});
	const escAttach = shortcut('Escape', () => captureEngine.cancelCountdown());
	function bindWin(w: any | null): void {
		cleanup?.();
		cleanup = null;
		if (!w) return;
		const d1 = a11yAttach({ widget: w } as any);
		const d2 = escAttach({ widget: w } as any);
		cleanup = () => {
			if (typeof d1 === 'function') d1();
			if (typeof d2 === 'function') d2();
		};
	}
</script>

<LayerSurface
	id="capture.countdown"
	namespace="shell-capture-countdown"
	windowClass={['shell-capture-window', { 'tablet-mode': isTablet }]}
	defaults={{
		layer: 'overlay',
		anchor: ['top'],
		margin: { top: 28, right: 0, bottom: 0, left: 0 },
		exclusivity: 'ignore',
		keymode: 'exclusive',
		inputMode: 'full',
		transition: 'fade',
		durationMs: 140
	}}
	meta={{
		label: 'Capture Countdown',
		description: 'Countdown pill shown before timed screenshots/recordings',
		icon: 'timer',
		group: 'Capture',
		ownerModuleId: 'capture'
	}}
	{monitor}
	onWindowBind={bindWin}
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
</LayerSurface>
