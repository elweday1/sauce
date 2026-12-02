<script lang="ts">
	/**
	 * Uniform Clipboard Bar Pill (`src/modules/applets/clipboard/ClipboardPill.svelte`).
	 */
	import type { ClipboardContract } from '#modules/clipboard-daemon/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getClipboardContext, type ClipboardConfig } from './index.ts';
	import ClipboardPanel from './ClipboardPanel.svelte';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<ClipboardConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<ClipboardConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getClipboardContext());
	const mergedConfig = $derived<ClipboardConfig>({
		showCount: true,
		...(resolvedCtx?.config ?? {}),
		...(config ?? {})
	});
	const clipboard = $derived<ClipboardContract | undefined>(
		resolvedCtx?.useOptional<ClipboardContract>('clipboard') ?? host?.registry?.useOptional<ClipboardContract>('clipboard')
	);

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	const count = $derived(clipboard?.entries.length ?? 0);
	const latest = $derived(clipboard?.entries[0] ?? null);

	const ariaLabel = $derived(
		count > 0
			? `Clipboard history, ${count} item${count === 1 ? '' : 's'}${latest ? `, latest: ${truncate(latest.preview, 32)}` : ''}`
			: 'Clipboard history, empty'
	);

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!clipboard) return [];
		return [
			{ id: 'hdr', label: `Clipboard (${count})`, section: true },
			...(latest
				? [
						{
							id: 'copy-latest',
							label: `Re-copy: ${truncate(latest.preview, 22)}`,
							icon: 'content_copy',
							action: () => void clipboard.select(latest.id)
						} satisfies ContextMenuItem
					]
				: []),
			{
				id: 'refresh',
				label: 'Refresh History',
				icon: 'refresh',
				action: () => void clipboard.refresh?.()
			},
			{ id: 'sep1', label: '', separator: true },
			{
				id: 'open',
				label: 'Open Clipboard History',
				icon: 'content_paste',
				action: () => handleClick()
			}
		];
	});

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if clipboard}
	<button
		class="shell-pill clip-pill"
		class:active={popOpen}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={popOpen}
		aria-haspopup={true}
		tooltip={ariaLabel}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onclick={handleClick}
	>
		<ContextMenu label="Clipboard quick actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		{#if popOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<ClipboardPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<box spacing={4} valign="center">
			<MatIcon name="content_paste" size={15} class={count > 0 ? 'shell-primary-icon' : 'shell-muted'} />
			{#if mergedConfig.showCount && count > 0}
				<label class="shell-num clip-pill-count">{count}</label>
			{/if}
		</box>
	</button>
{/if}
