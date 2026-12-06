<script lang="ts">
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		clearRecentEmojiHistory,
		getEmojiContext,
		getEmojiStore,
		getRecentEmojiEntries,
		selectEmojiEntry,
		type EmojiModuleConfig
	} from './index.ts';
	import EmojiPanel from './EmojiPanel.svelte';

	interface PopoverWidgetLike {
		popup?: () => void;
		popdown?: () => void;
		get_visible?: () => boolean;
	}

	let {
		ctx,
		config,
		active = false,
		orientation = 'horizontal',
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<EmojiModuleConfig> | null;
		config?: EmojiModuleConfig;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getEmojiContext());
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const isVertical = $derived(orientation === 'vertical');
	const store = getEmojiStore();
	const recentEntries = $derived(getRecentEmojiEntries(store.current?.recentIds).slice(0, 6));

	let ctxMenu: ContextMenuApi | null = null;
	let popoverWidget: PopoverWidgetLike | null = null;
	let pillWidget: unknown = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if (delegateOpen && popoverOpen) {
			popoverOpen = false;
		}
	});

	$effect(() => {
		const activeCtx = resolvedCtx;
		if (!activeCtx || delegateOpen) return;
		return activeCtx.on('emoji:toggle', () => {
			handleClick();
		});
	});

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Recent Emoji & Symbols', section: true },
		...(recentEntries.length > 0
			? recentEntries.map((entry) => ({
					id: `copy-${entry.id}`,
					label: entry.isMaterialIcon ? entry.name : `${entry.glyph}  ${entry.name}`,
					icon: entry.isMaterialIcon ? entry.glyph : undefined,
					action: () => {
						selectEmojiEntry(entry, effectiveConfig.maxRecent);
						if (pillWidget) announce(pillWidget, `Copied ${entry.name}`, 'medium');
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
				clearRecentEmojiHistory();
				if (pillWidget) announce(pillWidget, 'Cleared recent emoji history', 'medium');
			}
		}
	]);

	function closePopover() {
		if (popoverWidget && typeof popoverWidget.popdown === 'function') {
			popoverWidget.popdown();
			if (!popoverWidget.get_visible?.()) {
				popoverOpen = false;
			}
		} else {
			popoverOpen = false;
		}
	}

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen) closePopover();
		else popoverOpen = true;
	}

	const attachPill = setup((w: unknown) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: PopoverWidgetLike) => {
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
	halign={isVertical ? 'center' : undefined}
	focusable
	aria-label="Emoji and symbols picker"
	aria-expanded={active || popoverOpen}
	aria-haspopup={true}
	tooltip={active || popoverOpen
		? undefined
		: 'Emoji, NerdFont & Material Symbols (Right-click or long-press: Recent)'}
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
			onkeydown={(e) => {
				if (e.key === 'Escape') {
					e.preventDefault();
					closePopover();
				}
			}}
			onclosed={() => (popoverOpen = false)}
		>
			<EmojiPanel
				presentation="popover"
				active={popoverOpen}
				ctx={resolvedCtx ?? undefined}
				config={effectiveConfig}
				onClose={closePopover}
			/>
		</popover>
	{/if}

	<MatIcon name="mood" size={16} class={active || popoverOpen ? 'shell-primary-icon' : ''} />
</button>
