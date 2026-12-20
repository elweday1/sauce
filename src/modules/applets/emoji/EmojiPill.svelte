<script lang="ts">
	import { announce } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PillPopover,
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
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popoverOpen = false;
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

	<PillPopover
		bind:open={popoverOpen}
		position="bottom"
		onbind={(w) => (popoverWidget = w)}
	>
		<EmojiPanel
			presentation="popover"
			active={popoverOpen}
			ctx={resolvedCtx ?? undefined}
			config={effectiveConfig}
			onClose={closePopover}
		/>
	</PillPopover>

	<MatIcon name="mood" size={16} class={active || popoverOpen ? 'shell-primary-icon' : ''} />
</button>
