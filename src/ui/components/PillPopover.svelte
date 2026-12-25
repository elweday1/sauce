<script module lang="ts">
	let nextPillPopoverId = 0;
	function allocPillPopoverId(): number {
		nextPillPopoverId += 1;
		return nextPillPopoverId;
	}
</script>

<script lang="ts">
	/**
	 * Reusable Lazy-Mounted Pill Popover (`src/ui/components/PillPopover.svelte`).
	 *
	 * Consolidates the repeated `<popover>` + `animatePopover` + `focusTrap` + `shell-popover`
	 * pattern shared across bar pill and tile applets.
	 *
	 * - TRUE LAZY MOUNTING (default): renders zero GTK4 widgets while `open` is `false`.
	 * - Optional `eager` mode: always mounts `<popover>` so GTK `<menubutton>` owns its child popover lifecycle.
	 * - Calls `popup()` on the next microtask after mount (lazy mode) so GTK positions it against the parent.
	 * - Supports `bind:open` for declarative control, plus optional `onmap`/`onclose`/`onbind` hooks.
	 */
	import type { Snippet } from 'svelte';
	import { focusTrap } from '../lib/a11y.ts';
	import { createDismissPolicy, dismissTopmostSurface } from '../lib/dismiss-policy.ts';
	import { animatePopover, type AnimatePopoverOptions } from '../lib/motion.ts';
	import { setup } from '../lib/surface.ts';

	export type PillPopoverPosition = 'top' | 'bottom' | 'left' | 'right';

	let {
		open = $bindable(false),
		eager = false,
		position = 'bottom',
		autohide = true,
		hasArrow = false,
		class: className = '',
		openDuration,
		closeDuration,
		compositorDriven,
		trapFocus = true,
		autoFocus = true,
		restoreFocus = true,
		ariaLabel,
		onmap,
		onclose,
		onbind,
		children
	}: {
		open?: boolean;
		eager?: boolean;
		position?: PillPopoverPosition;
		autohide?: boolean;
		hasArrow?: boolean;
		class?: string;
		openDuration?: number;
		closeDuration?: number;
		compositorDriven?: boolean;
		trapFocus?: boolean;
		autoFocus?: boolean;
		restoreFocus?: boolean;
		ariaLabel?: string;
		onmap?: () => void;
		onclose?: () => void;
		onbind?: (widget: any | null) => void;
		children?: Snippet;
	} = $props();

	let popoverWidget: any = null;
	const dismissPolicy = createDismissPolicy({
		id: `pill-popover:${allocPillPopoverId()}`,
		groupId: 'pill-popover',
		onDismiss: () => requestClose()
	});

	$effect(() => {
		if (open) dismissPolicy.activate();
		else dismissPolicy.deactivate();
		return () => dismissPolicy.dispose();
	});

	// `blur-r-popover` keeps the compositor glass radius aligned with the theme's popover
	// chrome radius (`--shell-radius-popover`) — mismatched tokens paint a double edge.
	const resolvedClass = $derived(
		className.trim()
			? `shell-popover blur-r-popover ${className.trim()}`
			: 'shell-popover blur-r-popover'
	);

	function handleMap(): void {
		if (eager && !open) open = true;
		dismissPolicy.activate();
		onmap?.();
	}

	function handleClosed(): void {
		dismissPolicy.deactivate();
		if (open) open = false;
		onclose?.();
	}

	function requestClose(): void {
		if (popoverWidget?.popdown) {
			popoverWidget.popdown();
		} else {
			handleClosed();
		}
	}

	const noopAttach = () => {};

	const attachAnim = $derived.by(() => {
		const opts: AnimatePopoverOptions = {};
		if (openDuration !== undefined) opts.openDurationMs = openDuration;
		if (closeDuration !== undefined) opts.closeDurationMs = closeDuration;
		if (compositorDriven !== undefined) opts.compositorDriven = compositorDriven;
		return animatePopover(Object.keys(opts).length > 0 ? opts : undefined);
	});

	const attachFocus = $derived(
		trapFocus
			? focusTrap({
					autoFocus,
					restoreFocus,
					active: () => open,
					onEscape: () => {
						if (!dismissTopmostSurface()) requestClose();
					}
				})
			: noopAttach
	);

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		onbind?.(widget);
		if (!eager) {
			queueMicrotask(() => {
				if (open && popoverWidget === widget) widget.popup?.();
			});
		}
		return () => {
			if (popoverWidget === widget) {
				popoverWidget = null;
				onbind?.(null);
			}
		};
	});
</script>

{#if eager || open}
	<popover
		{@attach attachAnim}
		{@attach attachPopover}
		{@attach attachFocus}
		{autohide}
		class={resolvedClass}
		{position}
		has-arrow={hasArrow}
		aria-label={ariaLabel}
		onmap={handleMap}
		onclosed={handleClosed}
	>
		{@render children?.()}
	</popover>
{/if}
