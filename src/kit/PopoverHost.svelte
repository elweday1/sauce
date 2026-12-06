<script lang="ts">
	/**
	 * Window-Scoped Popover Host (`src/kit/PopoverHost.svelte`).
	 *
	 * Uses GTK `<overlay>` + `<fixed>` paired with `@floating-ui/core` positioning so
	 * in-window popovers and selects never spawn separate Wayland `xdg_popup` grabs:
	 * - Clicking anywhere outside an active popover hits the overlay scrim and dismisses cleanly.
	 * - Opening a child (e.g. searchable `KitSelect`) preserves ancestors while closing siblings.
	 */
	import { setContext, type Snippet } from 'svelte';
	import { shortcut } from '#ui/a11y';
	import { isReducedMotion } from '#ui/motion';
	import { setup, type UiAttachment } from '#ui/surface';
	import {
		createPopoverCoordinator,
		POPOVER_HOST_KEY,
		type PopoverHostContext,
		type PopoverTelemetry,
		type WindowPortalEntry
	} from './popover-context.ts';

	let {
		reduceMotion = false,
		onTelemetry,
		children
	}: {
		reduceMotion?: boolean;
		onTelemetry?: (info: PopoverTelemetry) => void;
		children?: Snippet;
	} = $props();

	let rootHostBox: any = null;
	let windowPortals = $state<WindowPortalEntry[]>([]);
	const coordinator = createPopoverCoordinator();

	const hostCtx: PopoverHostContext = {
		mode: 'window',
		getRootWindow: () => rootHostBox?.get_root?.() ?? rootHostBox,
		registerPopover: (id, close, parentId = null) => coordinator.registerPopover(id, close, parentId),
		notifyOpening: (id, parentId = null) => coordinator.notifyOpening(id, parentId),
		upsertWindowPortal(entry) {
			const idx = windowPortals.findIndex((p) => p.id === entry.id);
			if (idx >= 0) {
				windowPortals[idx] = entry;
			} else {
				windowPortals.push(entry);
			}
		},
		removeWindowPortal(id) {
			const idx = windowPortals.findIndex((p) => p.id === id);
			if (idx >= 0) {
				windowPortals.splice(idx, 1);
			}
		},
		reportTelemetry(info) {
			onTelemetry?.(info);
		}
	};

	setContext(POPOVER_HOST_KEY, hostCtx);

	function attachPortalEscape(portal: WindowPortalEntry): UiAttachment {
		return shortcut('Escape', () => {
			portal.onDismiss();
			return true;
		});
	}
</script>

<overlay
	hexpand={true}
	vexpand={true}
	class:reduce-motion={reduceMotion || isReducedMotion()}
	{@attach setup((w: any) => {
		rootHostBox = w;
		return () => {
			if (rootHostBox === w) rootHostBox = null;
		};
	})}
>
	<box type="child" orientation="vertical" hexpand={true} vexpand={true}>
		{@render children?.()}
	</box>

	{#if windowPortals.length > 0}
		<box
			type="overlay"
			class="kit-scrim-hit"
			hexpand={true}
			vexpand={true}
			onpointerdowncapture={(e) => {
				e.preventDefault();
				e.stopPropagation();
				coordinator.closeAll();
			}}
		/>
		<fixed type="overlay" hexpand={true} vexpand={true}>
			{#each windowPortals as portal (portal.id)}
				<box
					x={portal.ready ? portal.x : -2000}
					y={portal.ready ? portal.y : -2000}
					orientation="vertical"
					spacing={0}
					width-request={portal.width}
					class="kit-popover-card {portal.instant ? 'reduce-motion' : ''}"
					class:high-contrast={portal.highContrast}
					{@attach attachPortalEscape(portal)}
					{@attach setup((w: any) => {
						w?.set_opacity?.(portal.instant && portal.ready ? 1 : 0.01);
						portal.onCardRef?.(w);
						return () => portal.onCardRef?.(null);
					})}
				>
					{@render portal.content()}
				</box>
			{/each}
		</fixed>
	{/if}
</overlay>
