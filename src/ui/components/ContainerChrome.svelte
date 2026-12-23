<script lang="ts">
	/**
	 * Generic Container Chrome Surface (`src/ui/components/ContainerChrome.svelte`).
	 *
	 * Reusable layer-shell-style primitive for attaching ANY shell surface (tab bar, floating
	 * pill, vertical rail, corner badge, window HUD, touch handle, status indicator) to a
	 * compositor column or window via `ext_container_chrome_v1`.
	 *
	 * Zero title smuggling (`GtkWidget.name` only), zero `width-request` fights with Wayland
	 * `configure`, automatic `ext_background_effect_v1` blur, and direct `startMove`/`startResize`
	 * handoff into compositor grabs.
	 */

	import { setContext, type Snippet } from 'svelte';
	import { setup } from '../lib/surface.ts';
	import { applyA11yToWindow } from '../lib/a11y-state.ts';
	import {
		formatContainerChromeName,
		triggerChromeStartMove,
		triggerChromeStartResize,
		type ContainerChromeAnchorInput,
		type ContainerChromeHandle,
		type ContainerChromeMargin,
		type ContainerChromeTarget
	} from '../lib/container-chrome.ts';

	const CHROME_CONTEXT_KEY = Symbol.for('sauce.containerChrome');

	let {
		target,
		anchor = ['top', 'left', 'right'],
		margin = 0,
		exclusive = 0,
		mergeFrame = false,
		zOrder = 0,
		visible = true,
		class: className = '',
		children
	}: {
		target: ContainerChromeTarget;
		anchor?: ContainerChromeAnchorInput;
		margin?: ContainerChromeMargin;
		exclusive?: number;
		mergeFrame?: boolean;
		zOrder?: number;
		visible?: boolean;
		class?: string;
		children?: Snippet<[ContainerChromeHandle]>;
	} = $props();

	let winWidget: any = null;

	const chromeName = $derived(
		formatContainerChromeName({
			target,
			anchor,
			margin,
			exclusive,
			mergeFrame,
			zOrder
		})
	);

	const handle: ContainerChromeHandle = {
		startMove(targetWindowId = 0): boolean {
			return triggerChromeStartMove(winWidget, targetWindowId);
		},
		startResize(edges: number): boolean {
			return triggerChromeStartResize(winWidget, edges);
		}
	};

	setContext(CHROME_CONTEXT_KEY, handle);

	const attachWindow = setup((win: any) => {
		winWidget = win;
		applyA11yToWindow(win);
		return () => {
			if (winWidget === win) winWidget = null;
		};
	});
</script>

<window
	name={chromeName}
	class={['shell-container-chrome', className]}
	decorated={false}
	resizable={true}
	focusable={false}
	focus-on-click={false}
	{visible}
	oncloserequest={() => true}
	{@attach attachWindow}
>
	{@render children?.(handle)}
</window>
