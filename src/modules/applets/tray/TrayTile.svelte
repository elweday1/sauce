<script lang="ts">
	import type { TrayContract, TrayItemInfo } from './types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getTrayContext, getTrayService, type TrayModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		tray: trayProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<TrayModuleConfig> | null;
		tray?: TrayContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getTrayContext());
	const tray = $derived(
		trayProp ?? resolvedCtx?.useOptional<TrayContract>('tray') ?? getTrayService() ?? null
	);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const items = $derived<TrayItemInfo[]>(
		(tray?.items ?? []).filter((i) => i.visibility !== 'disabled')
	);
	const subtitle = $derived.by(() => {
		if (items.length === 0) return 'No active icons';
		if (items.length === 1) return items[0].title || items[0].id;
		return `${items.length} tray apps`;
	});
</script>

<ControlTile
	{span}
	icon="widgets"
	iconFilled={items.length > 0}
	title="System Tray"
	shortTitle={items.length > 0 ? `${items.length} Tray` : 'Tray'}
	{subtitle}
	active={items.length > 0}
	{expanded}
	tooltip={subtitle}
	onExpand={triggerExpand}
/>
