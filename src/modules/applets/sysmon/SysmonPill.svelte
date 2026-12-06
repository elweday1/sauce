<script lang="ts">
	import type { SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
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
	import { getSysmonContext, type SysmonModuleConfig } from './index.ts';
	import { getSysmonStore } from './sysmon-store.svelte.ts';
	import SysmonPanel from './SysmonPanel.svelte';

	let {
		ctx,
		config,
		active = false,
		onOpenPanel,
		onTogglePanel,
		session: sessionProp,
		showInGb,
		showSwap
	}: {
		ctx?: ModuleContext<SysmonModuleConfig> | null;
		config?: SysmonModuleConfig;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		session?: SessionContract | null;
		showInGb?: boolean;
		showSwap?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getSysmonContext());
	const session = $derived(sessionProp ?? resolvedCtx?.useOptional<SessionContract>('session') ?? undefined);
	const useGb = $derived(showInGb ?? config?.showInGb ?? resolvedCtx?.config?.showInGb ?? true);
	const useSwap = $derived(showSwap ?? config?.showSwap ?? resolvedCtx?.config?.showSwap ?? false);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

	const store = getSysmonStore(() => session);
	const m = $derived(store.current);
	const hasSample = $derived(m.totalGb > 0);

	$effect(() => {
		const ms = config?.pollIntervalMs ?? resolvedCtx?.config?.pollIntervalMs;
		if (ms !== undefined) store.configure({ pollIntervalMs: ms });
	});

	const barText = $derived.by(() => {
		if (!hasSample) return '—';
		const base = useGb ? `${m.usedGb.toFixed(1)} GB` : `${m.percent}%`;
		return useSwap && m.swapTotalGb > 0 ? `${base} · ${m.swapPercent}%` : base;
	});

	let pillCtx: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'System Monitor', section: true },
		{
			id: 'sort-ram',
			label: 'Sort Processes by Memory',
			icon: 'developer_board',
			checked: m.sortBy === 'memory',
			action: () => store.selectSort('memory')
		},
		{
			id: 'sort-cpu',
			label: 'Sort Processes by CPU',
			icon: 'memory',
			checked: m.sortBy === 'cpu',
			action: () => store.selectSort('cpu')
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'refresh',
			label: 'Refresh Telemetry',
			icon: 'refresh',
			action: () => void store.refreshNow()
		},
		{
			id: 'copy',
			label: 'Copy System Summary',
			icon: 'content_copy',
			action: () => {
				clipboard.writeText(
					`RAM ${m.usedGb.toFixed(1)}/${m.totalGb.toFixed(1)} GB (${m.percent}%) · CPU ${m.cpuPercent}%${m.cpuTempC !== null ? ` (${m.cpuTempC}°C)` : ''} · Load ${m.loadAvg}`
				);
				announce(pillWidget, 'Copied system telemetry summary', 'medium');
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
		return () => {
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
	class="shell-pill sm-pill"
	class:active={active || popoverOpen}
	class:warn={m.level === 'warn'}
	class:danger={m.level === 'danger'}
	valign="center"
	focusable
	aria-label={hasSample
		? `Memory ${m.usedGb.toFixed(1)} of ${m.totalGb.toFixed(1)} GB (${m.percent}%), CPU ${m.cpuPercent}%`
		: 'System Monitor: loading telemetry'}
	aria-expanded={active || popoverOpen}
	aria-haspopup={true}
	tooltip={hasSample
		? `RAM: ${m.usedGb.toFixed(1)} / ${m.totalGb.toFixed(1)} GB (${m.percent}%) · CPU: ${m.cpuPercent}%${m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''} (Right-click or long-press: Menu)`
		: 'System Monitor (Right-click or long-press: Menu)'}
	onclick={handleClick}
	{@attach contextMenuTrigger(() => pillCtx)}
>
	<ContextMenu items={ctxItems} label="System monitor quick actions" onbind={(api) => (pillCtx = api)} />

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
			<SysmonPanel presentation="popover" ctx={resolvedCtx ?? undefined} {session} />
		</popover>
	{/if}

	<box spacing={6} valign="center">
		<MatIcon
			name="developer_board"
			size={16}
			class={m.level === 'danger' ? 'shell-danger-icon' : m.level === 'warn' ? 'shell-warn-icon' : ''}
		/>
		<label class="shell-num" width-chars={useSwap ? 14 : 7} xalign={1}>{barText}</label>
	</box>
</button>
