<script lang="ts">
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, MatIcon, useCapability } from '#ui';
	import { getSysmonContext, type SysmonModuleConfig } from './index.ts';
	import { getSysmonStore } from './sysmon-store.svelte.ts';

	let {
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		session: sessionProp
	}: {
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<SysmonModuleConfig> | null;
		session?: SessionContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getSysmonContext());
	const sessionCap = useCapability<SessionContract>(() => resolvedCtx, null, 'session');
	const session = $derived(sessionProp ?? sessionCap.value ?? null);
	const store = getSysmonStore(() => session ?? undefined);
	const m = $derived(store.current);
	const hasSample = $derived(m.totalGb > 0);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const cpuPct = $derived(Math.max(0, Math.min(100, Math.round(m.cpuPercent))));
	const ramPct = $derived(Math.max(0, Math.min(100, Math.round(m.percent))));
	const gpuPct = $derived(Math.max(0, Math.min(100, Math.round(m.gpuPercent))));
	const cpuTemp = $derived(m.cpuTempC != null ? `${Math.round(m.cpuTempC)}°` : '');
	const gpuTemp = $derived(m.gpuTempC != null ? `${Math.round(m.gpuTempC)}°` : '');
	const ramDetail = $derived(hasSample ? `${m.usedGb.toFixed(1)}/${m.totalGb.toFixed(0)}G` : '');

	const subtitle = $derived.by(() => {
		if (!hasSample) return 'Sampling…';
		if (span <= 3) return `CPU ${cpuPct}% · RAM ${ramPct}%`;
		return `CPU ${cpuPct}%${cpuTemp ? ` (${cpuTemp})` : ''} · RAM ${ramDetail}${m.hasGpu ? ` · GPU ${gpuPct}%` : ''}`;
	});

	const metrics = $derived([
		{
			id: 'cpu',
			key: 'CPU',
			pct: cpuPct,
			wideSub: cpuTemp,
			tallSub: `${cpuPct}%${cpuTemp ? ` · ${cpuTemp}` : ''}`,
			warn: cpuPct >= 75 && cpuPct < 90,
			danger: cpuPct >= 90
		},
		{
			id: 'ram',
			key: 'RAM',
			pct: ramPct,
			wideSub: span >= 5 && !m.hasGpu ? ramDetail : '',
			tallSub: `${ramPct}% · ${ramDetail}`,
			warn: m.level === 'warn',
			danger: m.level === 'danger'
		},
		...(m.hasGpu
			? [
					{
						id: 'gpu',
						key: 'GPU',
						pct: gpuPct,
						wideSub: gpuTemp,
						tallSub: `${gpuPct}%${gpuTemp ? ` · ${gpuTemp}` : ''}`,
						warn: gpuPct >= 75 && gpuPct < 90,
						danger: gpuPct >= 90
					}
				]
			: [])
	]);

	const meter = $derived(
		hasSample
			? {
					value: m.percent,
					max: 100,
					label: `${ramPct}%`,
					tone: (m.level === 'danger' ? 'error' : m.level === 'warn' ? 'warning' : 'primary') as
						| 'error'
						| 'warning'
						| 'primary'
				}
			: null
	);
</script>

{#if hasSample && ((rowSpan === 1 && span >= 4) || (rowSpan >= 2 && span >= 3))}
	{@const isWide = rowSpan === 1 && span >= 4}
	<button
		class={['tile', 'tile-card-btn', 'interactive', isWide ? 'sysmon-tile-wide' : 'sysmon-tile-tall']}
		class:active={ramPct >= 75 || cpuPct >= 80}
		vexpand
		hexpand
		valign="fill"
		halign="fill"
		overflow="hidden"
		focusable
		aria-expanded={expanded}
		aria-label="System Monitor"
		tooltip={subtitle}
		onclick={() => triggerExpand?.()}
	>
		{#if isWide}
			<box spacing={8} hexpand valign="center">
				<box
					class="tile-icon-circle"
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					valign="center"
					halign="center"
				>
					<MatIcon name="monitoring" size={18} filled={ramPct >= 80} center />
				</box>
				{#each metrics as row (row.id)}
					<box class="sysmon-metric-col" orientation="vertical" spacing={4} hexpand valign="center">
						<box spacing={4} valign="center" hexpand>
							<label xalign={0} class="sysmon-metric-key">{row.key}</label>
							<label xalign={0} class="sysmon-metric-val shell-num">{row.pct}%</label>
							{#if row.wideSub}
								<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>{row.wideSub}</label>
							{/if}
						</box>
						<progressbar class="sysmon-mini-bar" class:warn={row.warn} class:danger={row.danger} fraction={row.pct / 100} hexpand />
					</box>
				{/each}
				<MatIcon name="chevron_right" size={16} class="tile-chevron" />
			</box>
		{:else}
			<box orientation="vertical" spacing={6} hexpand vexpand valign="center">
				<box spacing={6} valign="center" hexpand>
					<MatIcon name="monitoring" size={17} filled={ramPct >= 80} />
					<label xalign={0} class="sysmon-metric-val" hexpand ellipsize="end" width-chars={1}>System Monitor</label>
					{#if m.loadAvg}
						<label xalign={1} class="sysmon-metric-sub shell-num" ellipsize="end" width-chars={1}>{m.loadAvg}</label>
					{/if}
					<MatIcon name="chevron_right" size={16} class="tile-chevron" />
				</box>
				{#each metrics as row (row.id)}
					<box orientation="vertical" spacing={2} hexpand>
						<box spacing={4} valign="center" hexpand>
							<label xalign={0} class="sysmon-metric-key">{row.key}</label>
							<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>{row.tallSub}</label>
						</box>
						<progressbar class="sysmon-mini-bar" class:warn={row.warn} class:danger={row.danger} fraction={row.pct / 100} hexpand />
					</box>
				{/each}
			</box>
		{/if}
	</button>
{:else}
	<ControlTile
		{span}
		{rowSpan}
		icon="monitoring"
		iconFilled={hasSample && m.percent >= 80}
		title="System Monitor"
		shortTitle={hasSample ? `${ramPct}%` : 'Sys'}
		{subtitle}
		active={hasSample && m.percent >= 75}
		{expanded}
		{meter}
		tooltip={subtitle}
		onExpand={triggerExpand}
	/>
{/if}
