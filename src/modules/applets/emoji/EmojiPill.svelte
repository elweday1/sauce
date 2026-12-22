<script lang="ts">
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, type ContextMenuItem } from '#ui';
	import {
		clearRecentEmojiHistory,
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
		orientation: _orientation = 'horizontal',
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
	const store = getEmojiStore();
	const recentEntries = $derived(getRecentEmojiEntries(store.current?.recentIds).slice(0, 6));

	let pillWidget: unknown = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if (delegateOpen && popoverOpen) popoverOpen = false;
	});

	$effect(() => {
		const activeCtx = resolvedCtx;
		if (!activeCtx || delegateOpen) return;
		return activeCtx.on('emoji:toggle', () => {
			popoverOpen = !popoverOpen;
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
</script>

<StatusPill
	bind:open={popoverOpen}
	class="icon-only em-pill"
	{active}
	ariaLabel="Emoji and symbols picker"
	tooltip={active || popoverOpen ? '' : 'Emoji, NerdFont & Material Symbols (Right-click or long-press: Recent)'}
	onOpenPanel={delegateOpen}
	menuItems={ctxItems}
	menuLabel="Recent emoji quick copy"
	onbind={(w) => (pillWidget = w)}
>
	{#snippet popover(close)}
		<EmojiPanel
			presentation="popover"
			active
			ctx={resolvedCtx ?? undefined}
			config={effectiveConfig}
			onClose={close}
		/>
	{/snippet}

	<MatIcon name="mood" size={16} class={active || popoverOpen ? 'shell-primary-icon' : ''} />
</StatusPill>
