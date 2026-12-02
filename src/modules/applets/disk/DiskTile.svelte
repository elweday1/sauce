<script lang="ts">
	import type { StorageContract } from './types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { formatBytes, getDiskContext, getDiskStorage, type DiskModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		storage: storageProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<DiskModuleConfig>;
		storage?: StorageContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDiskContext());
	const storage = $derived(
		storageProp ?? resolvedCtx?.useOptional<StorageContract>('storage') ?? getDiskStorage() ?? null
	);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const rootMount = $derived(
		storage?.mounts.find((m) => m.mountPoint === '/') ?? storage?.mounts[0] ?? null
	);
	const removableCount = $derived(
		(storage?.drives ?? []).filter((d) => d.removable || (d.encrypted && !d.unlocked)).length
	);
	const lockedCount = $derived((storage?.drives ?? []).filter((d) => d.encrypted && !d.unlocked).length);

	const subtitle = $derived.by(() => {
		if (lockedCount > 0) return `${lockedCount} locked · ${rootMount ? `${Math.round(rootMount.percentUsed)}%` : 'Storage'}`;
		if (removableCount > 0) return `${removableCount} removable · ${rootMount ? `${Math.round(rootMount.percentUsed)}%` : ''}`.replace(/ · $/, '');
		if (rootMount) return `${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)}`;
		return 'No mounts';
	});

	const shortTitle = $derived(rootMount ? `${Math.round(rootMount.percentUsed)}%` : 'Disk');
	const isWarn = $derived(Boolean(rootMount && rootMount.percentUsed >= 85));
</script>

<ControlTile
	{span}
	icon={removableCount > 0 ? 'usb' : 'hard_drive'}
	iconClass={isWarn ? 'shell-warn-icon' : ''}
	title="Storage"
	{shortTitle}
	{subtitle}
	active={removableCount > 0}
	{expanded}
	tooltip={rootMount
		? `Root: ${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)} (${Math.round(rootMount.percentUsed)}%)`
		: 'Storage & removable drives'}
	onExpand={triggerExpand}
/>
