<script lang="ts">
	/**
	 * Uniform Clipboard ControlTile (`src/modules/applets/clipboard/ClipboardTile.svelte`).
	 */
	import type { ClipboardContract } from '#modules/clipboard-daemon/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import { ControlTile } from '#ui';
	import { getClipboardContext, type ClipboardConfig } from './index.ts';
	import ClipboardPanel from './ClipboardPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<ClipboardConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<ClipboardConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getClipboardContext());
	const clipboard = $derived<ClipboardContract | undefined>(
		resolvedCtx?.useOptional<ClipboardContract>('clipboard') ?? host?.registry?.useOptional<ClipboardContract>('clipboard')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const count = $derived(clipboard?.entries.length ?? 0);
	const pinnedCount = $derived((clipboard?.entries ?? []).filter((e) => Boolean(e.pinned)).length);
	const subtitle = $derived(
		count === 0
			? 'Empty'
			: `${count} item${count === 1 ? '' : 's'}${pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''}`
	);

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
	}

	const attachPop = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (localPopOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if clipboard}
	<box hexpand vexpand>
		{#if localPopOpen && !externalExpand}
			<popover
				{@attach animatePopover()}
				{@attach attachPop}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (localPopOpen = false)}
			>
				<ClipboardPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={() => (localPopOpen = false)}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			icon="content_paste"
			iconFilled={expanded || localPopOpen}
			title="Clipboard"
			shortTitle={`${count}`}
			{subtitle}
			active={expanded || localPopOpen}
			expanded={expanded || localPopOpen}
			tooltip={`Clipboard: ${subtitle}`}
			onExpand={handleExpand}
		/>
	</box>
{/if}
