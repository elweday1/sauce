<script lang="ts">
	import { animatePopover, announce, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		getEmojiContext,
		getEmojiStore,
		getRecentEmojiEntries,
		selectEmojiEntry,
		type EmojiModuleConfig
	} from './index.ts';
	import EmojiPanel from './EmojiPanel.svelte';

	let {
		ctx,
		config,
		active = false,
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<EmojiModuleConfig> | null;
		config?: EmojiModuleConfig;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getEmojiContext());
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const store = getEmojiStore();
	const recentEntries = $derived(getRecentEmojiEntries(store.current.recentIds).slice(0, 6));

	let ctxMenu: ContextMenuApi | null = null;
	let popoverWidget: any = null;
	let pillWidget: any = null;
	let popoverOpen = $state(false);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Recent Emoji & Symbols', section: true },
		...(recentEntries.length > 0
			? recentEntries.map((entry) => ({
					id: `copy-${entry.id}`,
					label: entry.isMaterialIcon ? entry.name : `${entry.glyph}  ${entry.name}`,
					icon: entry.isMaterialIcon ? entry.glyph : undefined,
					action: () => {
						selectEmojiEntry(entry, effectiveConfig.maxRecent);
						announce(pillWidget, `Copied ${entry.name}`, 'medium');
					}
				}))
			: [{ id: 'empty', label: 'No recent picks yet', disabled: true }]),
		{ id: 'sep', label: '', separator: true },
		{
			id: 'clear',
			label: 'Clear Recent History',
			icon: 'delete_sweep',
			danger: true,
			disabled: recentEntries.length === 0,
			action: () => {
				store.set({ recentIds: [] });
				announce(pillWidget, 'Cleared recent emoji history', 'medium');
			}
		}
	]);

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen && popoverWidget) popoverWidget.popdown?.();
		else popoverOpen = true;
	}

	const attachPill = setup((w: any) => {
		pillWidget = w;
		const off = resolvedCtx?.on('emoji:toggle', () => {
			handleClick();
		});
		return () => {
			off?.();
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		queueMicrotask(() => {
			if (popoverOpen && popoverWidget === w) w.popup?.();
		});
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});
</script>

<button
	{@attach attachPill}
	class="shell-pill icon-only em-pill"
	class:active={active || popoverOpen}
	valign="center"
	focusable
	aria-label="Emoji and symbols picker"
	aria-expanded={active || popoverOpen}
	aria-haspopup={true}
	tooltip="Emoji, NerdFont & Material Symbols (Right-click or long-press: Recent)"
	onclick={handleClick}
	{@attach contextMenuTrigger(() => ctxMenu)}
>
	<ContextMenu items={ctxItems} label="Recent emoji quick copy" onbind={(api) => (ctxMenu = api)} />

	{#if popoverOpen}
		<popover
			{@attach animatePopover()}
			{@attach attachPopover}
			autohide={true}
			class="shell-popover"
			position="bottom"
			has-arrow={false}
			onclosed={() => (popoverOpen = false)}
		>
			<EmojiPanel
				presentation="popover"
				ctx={resolvedCtx ?? undefined}
				config={effectiveConfig}
				onClose={() => popoverWidget?.popdown?.()}
			/>
		</popover>
	{/if}

	<MatIcon name="mood" size={16} />
</button>
