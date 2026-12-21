<script lang="ts">
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getSysmonContext, type SysmonModuleConfig } from './index.ts';
	import { getSysmonStore } from './sysmon-store.svelte.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		session: sessionProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<SysmonModuleConfig> | null;
		session?: SessionContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getSysmonContext());
	const session = $derived(sessionProp ?? resolvedCtx?.useOptional<SessionContract>('session') ?? null);
	const store = getSysmonStore(() => session);
	const m = $derived(store.current);
	const hasSample = $derived(m.totalGb > 0);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const subtitle = $derived(
		hasSample
			? `RAM ${m.usedGb.toFixed(1)} / ${m.totalGb.toFixed(0)} GB (${m.percent}%)`
			: 'Sampling…'
	);
	const shortTitle = $derived(hasSample ? `${m.percent}%` : 'Sys');
</script>

<ControlTile
	{span}
	icon="monitoring"
	iconFilled={hasSample && m.percent >= 80}
	title="System Monitor"
	{shortTitle}
	{subtitle}
	active={hasSample && m.percent >= 75}
	{expanded}
	tooltip={subtitle}
	onExpand={triggerExpand}
/>
