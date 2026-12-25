<script lang="ts">
	import type { StorageContract } from './types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability } from '#ui';
	import { formatBytes, getDiskContext, getDiskStorage, type DiskModuleConfig } from './index.ts';

	let {
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		storage: storageProp
	}: {
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<DiskModuleConfig>;
		storage?: StorageContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDiskContext());
	const storageCap = useCapability<StorageContract>(() => resolvedCtx, null, 'storage');
	const storage = $derived(storageProp ?? storageCap.value ?? getDiskStorage() ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const rootMount = $derived(storage?.mounts.find((m) => m.mountPoint === '/') ?? storage?.mounts[0] ?? null);
	const rootPct = $derived(rootMount ? Math.round(rootMount.percentUsed) : 0);
	const removableCount = $derived(
		(storage?.drives ?? []).filter((d) => d.removable || (d.encrypted && !d.unlocked)).length
	);
	const lockedCount = $derived((storage?.drives ?? []).filter((d) => d.encrypted && !d.unlocked).length);
	const unhealthyCount = $derived((storage?.driveHealth ?? []).filter((h) => !h.healthy).length);

	const subtitle = $derived.by(() => {
		if (lockedCount > 0) return rootMount ? `${lockedCount} locked · ${rootPct}%` : `${lockedCount} locked`;
		if (removableCount > 0) return rootMount ? `${removableCount} removable · ${rootPct}%` : `${removableCount} removable`;
		if (unhealthyCount > 0) return `${unhealthyCount} SMART warning${unhealthyCount === 1 ? '' : 's'}`;
		if (rootMount) return `${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)}`;
		return storage ? 'No mounts' : 'Unavailable';
	});

	const isDanger = $derived(unhealthyCount > 0 || Boolean(rootMount && rootMount.percentUsed >= 92));
	const isWarn = $derived(!isDanger && Boolean(rootMount && rootMount.percentUsed >= 80));

	const tileTooltip = $derived.by(() => {
		const parts: string[] = [];
		if (rootMount) {
			const label = rootMount.mountPoint === '/' ? 'Root' : rootMount.mountPoint;
			parts.push(`${label}: ${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)} (${rootPct}%)`);
		}
		if (removableCount > 0) parts.push(`${removableCount} removable${lockedCount > 0 ? ` (${lockedCount} locked)` : ''}`);
		if (unhealthyCount > 0) parts.push(`${unhealthyCount} SMART warning${unhealthyCount === 1 ? '' : 's'}`);
		return parts.length > 0 ? parts.join(' · ') : 'Storage & removable drives';
	});
</script>

<ControlTile
	{span}
	{rowSpan}
	icon={unhealthyCount > 0 ? 'warning' : removableCount > 0 ? 'usb' : 'hard_drive'}
	tone={isDanger ? 'danger' : isWarn ? 'warning' : 'info'}
	iconClass={isDanger ? 'shell-danger-icon' : isWarn ? 'shell-warn-icon' : ''}
	title="Storage"
	shortTitle={rootMount ? `${rootPct}%` : 'Disk'}
	{subtitle}
	active={removableCount > 0}
	{expanded}
	tooltip={tileTooltip}
	meter={rootMount
		? { value: rootPct, max: 100, label: `${rootPct}%`, tone: isDanger ? 'error' : isWarn ? 'warning' : 'primary' }
		: null}
	onExpand={triggerExpand}
/>
