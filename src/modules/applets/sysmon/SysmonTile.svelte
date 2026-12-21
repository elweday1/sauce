<script lang="ts">
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, MatIcon } from '#ui';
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
	const session = $derived(sessionProp ?? resolvedCtx?.useOptional<SessionContract>('session') ?? null);
	const store = getSysmonStore(() => session);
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
		const temp = cpuTemp ? ` (${cpuTemp})` : '';
		const gpu = m.hasGpu ? ` · GPU ${gpuPct}%` : '';
		return `CPU ${cpuPct}%${temp} · RAM ${ramDetail}${gpu}`;
	});
	const shortTitle = $derived(hasSample ? `${ramPct}%` : 'Sys');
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

{#if hasSample && rowSpan === 1 && span >= 4}
	<button
		class="tile tile-card-btn interactive sysmon-tile-wide"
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
			<box class="sysmon-metric-col" orientation="vertical" spacing={4} hexpand valign="center">
				<box spacing={4} valign="center" hexpand>
					<label xalign={0} class="sysmon-metric-key">CPU</label>
					<label xalign={0} class="sysmon-metric-val shell-num">{cpuPct}%</label>
					{#if cpuTemp}
						<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>{cpuTemp}</label>
					{/if}
				</box>
				<progressbar
					class="sysmon-mini-bar"
					class:warn={cpuPct >= 75 && cpuPct < 90}
					class:danger={cpuPct >= 90}
					fraction={cpuPct / 100}
					hexpand
				/>
			</box>
			<box class="sysmon-metric-col" orientation="vertical" spacing={4} hexpand valign="center">
				<box spacing={4} valign="center" hexpand>
					<label xalign={0} class="sysmon-metric-key">RAM</label>
					<label xalign={0} class="sysmon-metric-val shell-num">{ramPct}%</label>
					{#if span >= 5 && !m.hasGpu}
						<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>{ramDetail}</label>
					{/if}
				</box>
				<progressbar
					class="sysmon-mini-bar"
					class:warn={m.level === 'warn'}
					class:danger={m.level === 'danger'}
					fraction={ramPct / 100}
					hexpand
				/>
			</box>
			{#if m.hasGpu}
				<box class="sysmon-metric-col" orientation="vertical" spacing={4} hexpand valign="center">
					<box spacing={4} valign="center" hexpand>
						<label xalign={0} class="sysmon-metric-key">GPU</label>
						<label xalign={0} class="sysmon-metric-val shell-num">{gpuPct}%</label>
						{#if gpuTemp}
							<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>{gpuTemp}</label>
						{/if}
					</box>
					<progressbar
						class="sysmon-mini-bar"
						class:warn={gpuPct >= 75 && gpuPct < 90}
						class:danger={gpuPct >= 90}
						fraction={gpuPct / 100}
						hexpand
					/>
				</box>
			{/if}
			<MatIcon name="chevron_right" size={16} class="tile-chevron" />
		</box>
	</button>
{:else if hasSample && rowSpan >= 2 && span >= 3}
	<button
		class="tile tile-card-btn interactive sysmon-tile-tall"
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
		<box orientation="vertical" spacing={6} hexpand vexpand valign="center">
			<box spacing={6} valign="center" hexpand>
				<MatIcon name="monitoring" size={17} filled={ramPct >= 80} />
				<label xalign={0} class="sysmon-metric-val" hexpand ellipsize="end" width-chars={1}>
					System Monitor
				</label>
				{#if m.loadAvg}
					<label xalign={1} class="sysmon-metric-sub shell-num" ellipsize="end" width-chars={1}>{m.loadAvg}</label>
				{/if}
				<MatIcon name="chevron_right" size={16} class="tile-chevron" />
			</box>
			<box orientation="vertical" spacing={2} hexpand>
				<box spacing={4} valign="center" hexpand>
					<label xalign={0} class="sysmon-metric-key">CPU</label>
					<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>
						{cpuPct}%{cpuTemp ? ` · ${cpuTemp}` : ''}
					</label>
				</box>
				<progressbar
					class="sysmon-mini-bar"
					class:warn={cpuPct >= 75 && cpuPct < 90}
					class:danger={cpuPct >= 90}
					fraction={cpuPct / 100}
					hexpand
				/>
			</box>
			<box orientation="vertical" spacing={2} hexpand>
				<box spacing={4} valign="center" hexpand>
					<label xalign={0} class="sysmon-metric-key">RAM</label>
					<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>
						{ramPct}% · {ramDetail}
					</label>
				</box>
				<progressbar
					class="sysmon-mini-bar"
					class:warn={m.level === 'warn'}
					class:danger={m.level === 'danger'}
					fraction={ramPct / 100}
					hexpand
				/>
			</box>
			{#if m.hasGpu}
				<box orientation="vertical" spacing={2} hexpand>
					<box spacing={4} valign="center" hexpand>
						<label xalign={0} class="sysmon-metric-key">GPU</label>
						<label xalign={1} class="sysmon-metric-sub shell-num" hexpand ellipsize="end" width-chars={1}>
							{gpuPct}%{gpuTemp ? ` · ${gpuTemp}` : ''}
						</label>
					</box>
					<progressbar
						class="sysmon-mini-bar"
						class:warn={gpuPct >= 75 && gpuPct < 90}
						class:danger={gpuPct >= 90}
						fraction={gpuPct / 100}
						hexpand
					/>
				</box>
			{/if}
		</box>
	</button>
{:else}
	<ControlTile
		{span}
		{rowSpan}
		icon="monitoring"
		iconFilled={hasSample && m.percent >= 80}
		title="System Monitor"
		{shortTitle}
		{subtitle}
		active={hasSample && m.percent >= 75}
		{expanded}
		{meter}
		tooltip={subtitle}
		onExpand={triggerExpand}
	/>
{/if}
