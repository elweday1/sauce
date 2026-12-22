<script module lang="ts">
	import type { buildDisplayRows as _buildDisplayRows } from './sysmon-store.svelte.ts';
	let moduleCachedClosedRows: ReturnType<typeof _buildDisplayRows> = [];
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import type { SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, shortcut } from '#ui/a11y';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		EmptyState,
		MatIcon,
		MiniMetricChart,
		PanelScroll,
		PanelShell,
		SegmentedControl,
		StatusBanner,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '#ui';
	import { getSysmonContext, type SysmonModuleConfig } from './index.ts';
	import {
		buildDisplayRows,
		describeStat,
		formatProcessDuration,
		formatRamMb,
		formatRateMb,
		getSysmonStore,
		resolveProcessGlyph,
		type ProcessActionResult,
		type ProcessEntry,
		type ProcessFilterMode,
		type ProcessSortKey
	} from './sysmon-store.svelte.ts';

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		session: sessionProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext<SysmonModuleConfig>;
		session?: SessionContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getSysmonContext());
	const session = $derived(sessionProp ?? resolvedCtx?.useOptional<SessionContract>('session') ?? undefined);
	const handleClose = $derived(onClose ?? onclose);

	const store = getSysmonStore(() => session);
	let frozenMetrics = $state.raw(untrack(() => store.current));
	$effect(() => {
		if (active) {
			frozenMetrics = store.current;
		}
	});
	const m = $derived(active ? store.current : frozenMetrics);

	let searchQuery = $state('');
	let filterMode = $state<ProcessFilterMode>('all');
	let grouped = $state(true);
	let manualFreeze = $state(false);
	let selectedDevice = $state<'cpu' | 'memory' | 'gpu' | 'disk' | 'net'>('memory');
	let expandedDetail = $state<{ pid: number; groupKey?: string } | null>(null);
	let openGroups = $state<Record<string, boolean>>({});
	let visibleLimit = $state(24);
	let listReady = $state(
		untrack(() => moduleCachedClosedRows.length > 0 || store.current.allProcesses.length > 0)
	);
	let actionError = $state<string | null>(null);
	let errorDismissTimer: ReturnType<typeof setTimeout> | null = null;

	// Non-reactive snapshot of row/child order used while order is frozen
	let frozenRowKeys: string[] = [];
	let frozenChildPids = new Map<string, number[]>();
	let lastQuerySig = '';

	// Defer initial cold process list mount only if no cached rows exist yet; preserve warm rows for instant reopen
	$effect(() => {
		if (!active) {
			untrack(() => {
				if (moduleCachedClosedRows.length === 0) listReady = false;
				armedDanger = null;
				actionError = null;
				expandedDetail = null;
				frozenRowKeys = [];
				frozenChildPids = new Map();
			});
			return;
		}
		if (untrack(() => m.allProcesses.length > 0 || moduleCachedClosedRows.length > 0)) {
			listReady = true;
			return;
		}
		const tid = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(tid);
	});

	// Reset pagination when filter/search changes
	$effect(() => {
		void searchQuery;
		void filterMode;
		void grouped;
		visibleLimit = 24;
	});
	let sharedRowMenu: ContextMenuApi | null = null;
	let activeMenuRow = $state<{ proc: ProcessEntry; groupPids: number[] } | null>(null);
	let panelWidget: any = null;
	const activeMenuItems = $derived(
		activeMenuRow ? procMenuItems(activeMenuRow.proc, activeMenuRow.groupPids) : []
	);
	function openRowMenu(proc: ProcessEntry, groupPids: number[]) {
		activeMenuRow = { proc, groupPids };
		queueMicrotask(() => sharedRowMenu?.open());
	}

	interface ArmedDangerAction {
		kind: 'sigkill' | 'tree' | 'group';
		pid: number;
		pids?: number[];
		name: string;
	}
	let armedDanger = $state<ArmedDangerAction | null>(null);

	const load1m = $derived(m.loadAvg.split(' ')[0] || '0.00');
	const totalRamMb = $derived(Math.max(1024, m.totalGb * 1024));
	const diskPeak = $derived(Math.max(0, ...m.diskHistory));
	const netPeak = $derived(Math.max(0, ...m.netHistory));
	const effectiveDevice = $derived(
		selectedDevice === 'gpu' && !m.hasGpu ? 'memory' : selectedDevice
	);

	const focusInfo = $derived.by(() => {
		switch (effectiveDevice) {
			case 'cpu':
				return {
					label: 'CPU',
					detail: `${m.cpuPercent}% active · Load ${m.loadAvg}${m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''}`
				};
			case 'gpu':
				return {
					label: 'GPU',
					detail: `${m.gpuPercent}% active${m.gpuTempC !== null ? ` · ${m.gpuTempC}°C` : ' · DRM'}`
				};
			case 'disk':
				return {
					label: 'Disk I/O',
					detail: `${formatRateMb(m.diskRateMb)} · Peak ${formatRateMb(diskPeak)}`
				};
			case 'net':
				return {
					label: 'Network',
					detail: `${formatRateMb(m.netRateMb)} · Peak ${formatRateMb(netPeak)}`
				};
			default:
				return {
					label: 'Memory',
					detail: `${m.usedGb.toFixed(1)}/${m.totalGb.toFixed(1)} GB · Avail ${m.availableGb.toFixed(1)}G · Cached ${m.cachedGb.toFixed(1)}G${m.swapTotalGb > 0 ? ` · Swap ${m.swapUsedGb.toFixed(1)}/${m.swapTotalGb.toFixed(1)}G` : ''}`
				};
		}
	});

	const orderFrozen = $derived(
		manualFreeze ||
			expandedDetail !== null ||
			armedDanger !== null ||
			Object.values(openGroups).some(Boolean)
	);

	const displayRows = $derived.by(() => {
		if (!active || !listReady) {
			if (moduleCachedClosedRows.length > 0) return moduleCachedClosedRows;
			const cur = untrack(() => m);
			if (cur.allProcesses.length > 0) {
				const warmRows = buildDisplayRows(cur.allProcesses, {
					search: searchQuery,
					filter: filterMode,
					grouped,
					sortBy: cur.sortBy,
					ascending: cur.sortAscending,
					currentUser: cur.currentUser
				});
				moduleCachedClosedRows = warmRows;
				return warmRows;
			}
			return moduleCachedClosedRows;
		}
		const querySig = `${searchQuery}|${filterMode}|${grouped}|${m.sortBy}|${m.sortAscending}`;
		const usePrevOrder =
			orderFrozen && querySig === lastQuerySig && frozenRowKeys.length > 0;
		const rows = buildDisplayRows(m.allProcesses, {
			search: searchQuery,
			filter: filterMode,
			grouped,
			sortBy: m.sortBy,
			ascending: m.sortAscending,
			currentUser: m.currentUser,
			prevRowKeys: usePrevOrder ? frozenRowKeys : undefined,
			prevChildPids: usePrevOrder ? frozenChildPids : undefined
		});
		lastQuerySig = querySig;
		frozenRowKeys = rows.map((r) => r.groupKey);
		const nextChildren = new Map<string, number[]>();
		for (const r of rows) {
			if (r.children.length > 1) {
				nextChildren.set(
					r.groupKey,
					r.children.map((c) => c.pid)
				);
			}
		}
		frozenChildPids = nextChildren;
		moduleCachedClosedRows = rows;
		return rows;
	});
	const visibleRows = $derived(displayRows.slice(0, visibleLimit));
	const remainingRows = $derived(Math.max(0, displayRows.length - visibleRows.length));

	$effect(() => {
		store.setHoldOrder(active && orderFrozen);
	});

	const FILTER_OPTS: Array<SegmentOption<ProcessFilterMode>> = [
		{ id: 'all', label: 'All' },
		{ id: 'user', label: 'User' },
		{ id: 'system', label: 'System' }
	];

	const deviceTiles = $derived.by(() => {
		const fmtPeak = (mb: number) =>
			mb >= 1 ? `↑${mb.toFixed(mb >= 10 ? 0 : 1)}M` : `↑${Math.round(mb * 1024)}K`;

		const list: Array<{
			id: 'cpu' | 'memory' | 'gpu' | 'disk' | 'net';
			label: string;
			icon: string;
			value: string;
			badge: string;
			tooltip: string;
			history: number[];
			maximum: number;
			color: [number, number, number];
			sortKey?: ProcessSortKey;
		}> = [
			{
				id: 'cpu',
				label: 'CPU',
				icon: 'memory',
				value: `${m.cpuPercent}%`,
				badge: m.cpuTempC !== null ? `${m.cpuTempC}°` : `L ${load1m}`,
				tooltip: `CPU ${m.cpuPercent}%${m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''} · Load ${m.loadAvg}`,
				history: m.cpuHistory,
				maximum: 100,
				color:
					m.cpuPercent >= 85
						? [0.95, 0.36, 0.39]
						: m.cpuPercent >= 65
							? [0.95, 0.72, 0.25]
							: [0.48, 0.72, 0.96],
				sortKey: 'cpu'
			},
			{
				id: 'memory',
				label: 'RAM',
				icon: 'developer_board',
				value: `${m.percent}%`,
				badge: `${m.usedGb.toFixed(1)}G`,
				tooltip: `${m.usedGb.toFixed(1)} / ${m.totalGb.toFixed(1)} GB · Cached ${m.cachedGb.toFixed(1)} GB`,
				history: m.ramHistory,
				maximum: 100,
				color:
					m.level === 'danger'
						? [0.95, 0.34, 0.38]
						: m.level === 'warn'
							? [0.94, 0.7, 0.24]
							: [0.68, 0.84, 0.98],
				sortKey: 'memory'
			}
		];

		if (m.hasGpu) {
			list.push({
				id: 'gpu',
				label: 'GPU',
				icon: 'sports_esports',
				value: `${m.gpuPercent}%`,
				badge: m.gpuTempC !== null ? `${m.gpuTempC}°` : 'DRM',
				tooltip: `GPU ${m.gpuPercent}%${m.gpuTempC !== null ? ` · ${m.gpuTempC}°C` : ''}`,
				history: m.gpuHistory,
				maximum: 100,
				color: [0.72, 0.62, 0.98]
			});
		}

		list.push(
			{
				id: 'disk',
				label: 'Disk',
				icon: 'hard_drive',
				value: formatRateMb(m.diskRateMb),
				badge: diskPeak >= 0.5 ? fmtPeak(diskPeak) : 'I/O',
				tooltip: `Disk I/O ${formatRateMb(m.diskRateMb)} · Peak ${formatRateMb(diskPeak)}`,
				history: m.diskHistory,
				maximum: Math.max(5, diskPeak),
				color: [0.46, 0.86, 0.66]
			},
			{
				id: 'net',
				label: 'Net',
				icon: 'swap_vert',
				value: formatRateMb(m.netRateMb),
				badge: netPeak >= 0.1 ? fmtPeak(netPeak) : 'Link',
				tooltip: `Network ${formatRateMb(m.netRateMb)} · Peak ${formatRateMb(netPeak)}`,
				history: m.netHistory,
				maximum: Math.max(1, netPeak),
				color: [0.96, 0.72, 0.44]
			}
		);

		return list;
	});

	function ramStatClass(rssMb: number): string {
		const pct = (rssMb / totalRamMb) * 100;
		if (pct >= 18) return 'shell-danger-icon';
		if (pct >= 9) return 'shell-warn-icon';
		return '';
	}

	function cpuStatClass(cpuPct: number): string {
		if (cpuPct >= 65) return 'shell-danger-icon';
		if (cpuPct >= 25) return 'shell-warn-icon';
		return 'shell-muted';
	}

	function sortArrow(col: ProcessSortKey): string | null {
		if (m.sortBy !== col) return null;
		const isAsc = col === 'name' || col === 'pid' ? !m.sortAscending : m.sortAscending;
		return isAsc ? 'arrow_upward' : 'arrow_downward';
	}

	function showActionError(msg: string) {
		actionError = msg;
		if (errorDismissTimer !== null) clearTimeout(errorDismissTimer);
		errorDismissTimer = setTimeout(() => {
			errorDismissTimer = null;
			actionError = null;
		}, 5000);
		announce(panelWidget, msg, 'high');
	}

	async function runProcAction(promise: Promise<ProcessActionResult>, successMsg: string) {
		const res = await promise;
		if (res.ok) {
			actionError = null;
			announce(panelWidget, successMsg, 'medium');
		} else {
			showActionError(res.error ?? 'Process action failed');
		}
	}

	function armDanger(action: ArmedDangerAction) {
		armedDanger = action;
		const verb =
			action.kind === 'sigkill'
				? `Force kill ${action.name} (PID ${action.pid}) with SIGKILL`
				: action.kind === 'tree'
					? `End process tree for ${action.name} (PID ${action.pid})`
					: `Quit all ${action.pids?.length ?? 0} processes in ${action.name}`;
		announce(panelWidget, `Confirm: ${verb}`, 'high');
	}

	async function executeArmedDanger() {
		const act = armedDanger;
		if (!act) return;
		armedDanger = null;
		const [promise, okMsg, errMsg, shouldClear] =
			act.kind === 'sigkill'
				? [
						store.forceKillProcess(act.pid),
						`Sent SIGKILL to ${act.name} (PID ${act.pid})`,
						`Could not kill ${act.name}`,
						() => expandedDetail?.pid === act.pid
					]
				: act.kind === 'tree'
					? [
							store.endProcessTree(act.pid),
							`Ended process tree for ${act.name}`,
							`Could not end tree for ${act.name}`,
							() => expandedDetail?.pid === act.pid
						]
					: act.kind === 'group' && act.pids
						? [
								store.killGroup(act.pids, false),
								`Sent SIGTERM to ${act.pids.length} ${act.name} processes`,
								`Could not quit ${act.name} processes`,
								() => Boolean(expandedDetail && act.pids?.includes(expandedDetail.pid))
							]
						: [null, '', '', () => false];
		if (!promise) return;
		const res = await promise;
		if (res.ok) {
			if (shouldClear()) expandedDetail = null;
			announce(panelWidget, okMsg, 'medium');
		} else {
			showActionError(res.error ?? errMsg);
		}
	}

	function handlePanelEscape(): boolean {
		if (armedDanger !== null) {
			armedDanger = null;
			return true;
		}
		if (actionError !== null) {
			actionError = null;
			return true;
		}
		return false;
	}

	function procMenuItems(proc: ProcessEntry, groupPids?: number[]): ContextMenuItem[] {
		const multiCount = groupPids && groupPids.length > 1 ? groupPids.length : 0;
		return [
			{ id: 'hdr', label: `${truncate(proc.name, 20)} · PID ${proc.pid}`, section: true },
			{
				id: 'copy-pid',
				label: 'Copy PID',
				icon: 'tag',
				subtitle: String(proc.pid),
				action: () => {
					clipboard.writeText(String(proc.pid));
					announce(panelWidget, `Copied PID ${proc.pid}`, 'medium');
				}
			},
			{
				id: 'copy-cmd',
				label: 'Copy Full Command',
				icon: 'code',
				action: () => {
					clipboard.writeText(proc.fullCommand);
					announce(panelWidget, 'Copied process command line', 'medium');
				}
			},
			{ id: 'sep1', label: '', separator: true },
			{
				id: 'pause',
				label: proc.isPaused ? 'Resume (SIGCONT)' : 'Pause (SIGSTOP)',
				icon: proc.isPaused ? 'play_arrow' : 'pause',
				action: () =>
					void runProcAction(
						store.setPaused(proc.pid, !proc.isPaused),
						`${proc.isPaused ? 'Resumed' : 'Paused'} ${proc.name}`
					)
			},
			{ id: 'hdr-prio', label: `Priority (nice ${proc.nice})`, section: true },
			{
				id: 'prio-low',
				label: 'Low Priority (+10)',
				icon: 'speed',
				checked: proc.nice >= 10,
				action: () =>
					void runProcAction(store.setPriority(proc.pid, 10), `Set ${proc.name} to low priority`)
			},
			{
				id: 'prio-norm',
				label: 'Normal Priority (0)',
				icon: 'speed',
				checked: proc.nice === 0,
				action: () =>
					void runProcAction(store.setPriority(proc.pid, 0), `Reset ${proc.name} priority`)
			},
			{
				id: 'prio-high',
				label: 'High Priority (-5)',
				icon: 'speed',
				checked: proc.nice <= -5,
				action: () =>
					void runProcAction(store.setPriority(proc.pid, -5), `Boosted ${proc.name} priority`)
			},
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'quit',
				label: 'Quit (SIGTERM)',
				icon: 'close',
				danger: true,
				action: () =>
					void runProcAction(store.killProcess(proc.pid), `Sent SIGTERM to ${proc.name}`)
			},
			{
				id: 'force',
				label: 'Force Quit (SIGKILL)…',
				icon: 'dangerous',
				danger: true,
				action: () => armDanger({ kind: 'sigkill', pid: proc.pid, name: proc.name })
			},
			...(multiCount > 1
				? [
						{
							id: 'quit-all',
							label: `Quit All ${multiCount} Processes…`,
							icon: 'delete_sweep',
							danger: true,
							action: () =>
								armDanger({
									kind: 'group',
									pid: proc.pid,
									pids: groupPids,
									name: proc.name
								})
						}
					]
				: [
						{
							id: 'tree',
							label: 'End Process Tree…',
							icon: 'account_tree',
							danger: true,
							action: () => armDanger({ kind: 'tree', pid: proc.pid, name: proc.name })
						}
					])
		];
	}

	function toggleGroup(key: string) {
		const nextOpen = !openGroups[key];
		openGroups = { ...openGroups, [key]: nextOpen };
		if (!nextOpen && expandedDetail?.groupKey === key) {
			expandedDetail = null;
		}
	}

	function toggleDetail(pid: number, groupKey?: string) {
		const same =
			expandedDetail?.pid === pid && (expandedDetail.groupKey ?? undefined) === groupKey;
		expandedDetail = same ? null : { pid, groupKey };
		if (armedDanger && armedDanger.pid !== expandedDetail?.pid) armedDanger = null;
		void store.inspectProcess(expandedDetail?.pid ?? null);
	}

	$effect(() => {
		const ms = resolvedCtx?.config?.pollIntervalMs;
		if (ms !== undefined) store.configure({ pollIntervalMs: ms });
	});

	$effect(() => {
		if (!active) return;
		const release = untrack(() => store.acquirePanel());
		return () => untrack(() => release());
	});
</script>

{#snippet sortColBtn(col: ProcessSortKey, label: string, width: number, ariaLabel: string, device?: 'cpu' | 'memory')}
	<button
		class="sm-sort-col"
		class:sorted={m.sortBy === col}
		width-request={width}
		focusable
		aria-label={ariaLabel}
		onclick={() => {
			if (device) selectedDevice = device;
			store.setSortBy(col);
		}}
	>
		<box spacing={2} halign="end" valign="center">
			{#if sortArrow(col)}
				<MatIcon name={sortArrow(col)!} size={12} class="shell-primary-icon" />
			{/if}
			<label>{label}</label>
		</box>
	</button>
{/snippet}

{#snippet detailDrawer(proc: ProcessEntry, groupPids: number[], allowGroupQuit: boolean)}
	<box class="sm-detail" orientation="vertical" spacing={8}>
		<button
			class="sm-cmd-box"
			focusable
			aria-label={`Copy full command for ${proc.name}`}
			tooltip="Click to copy full command"
			onclick={() => {
				clipboard.writeText(proc.fullCommand);
				announce(panelWidget, 'Copied process command', 'medium');
			}}
		>
			<box spacing={6} valign="center">
				<label xalign={0} hexpand wrap lines={2} class="sm-proc-cmd">
					{truncate(proc.fullCommand, 165)}
				</label>
				<MatIcon name="content_copy" size={13} class="shell-muted" />
			</box>
		</button>

		<box spacing={6} valign="center">
			<label class="shell-badge">{proc.user}</label>
			{#if proc.uptimeSec >= 0 || proc.isPaused}
				<label class="shell-badge">{describeStat(proc.stat)}</label>
			{/if}
			{#if proc.uptimeSec >= 0 || proc.threads > 1}
				<label class="shell-badge shell-num">{proc.threads} thr</label>
			{/if}
			{#if proc.uptimeSec >= 0 || proc.nice !== 0}
				<label class="shell-badge shell-num">nice {proc.nice}</label>
			{/if}
			{#if proc.uptimeSec >= 0}
				<label class="shell-badge shell-num">up {formatProcessDuration(proc.uptimeSec)}</label>
			{/if}
		</box>

		<box spacing={6} valign="center">
			<button
				class="shell-chip sm"
				focusable
				aria-label={proc.isPaused ? `Resume ${proc.name}` : `Pause ${proc.name}`}
				onclick={() =>
					void runProcAction(
						store.setPaused(proc.pid, !proc.isPaused),
						`${proc.isPaused ? 'Resumed' : 'Paused'} ${proc.name}`
					)}
			>
				<box spacing={4} valign="center">
					<MatIcon name={proc.isPaused ? 'play_arrow' : 'pause'} size={13} />
					<label>{proc.isPaused ? 'Resume' : 'Pause'}</label>
				</box>
			</button>
			<button
				class="shell-chip sm"
				class:on={proc.nice <= -5}
				focusable
				aria-pressed={proc.nice <= -5}
				aria-label={proc.nice <= -5
					? `Reset priority for ${proc.name}`
					: `Boost priority for ${proc.name}`}
				onclick={() =>
					void runProcAction(
						store.setPriority(proc.pid, proc.nice <= -5 ? 0 : -5),
						proc.nice <= -5 ? `Reset ${proc.name} priority` : `Boosted ${proc.name} priority`
					)}
			>
				<box spacing={3} valign="center">
					<MatIcon name="bolt" size={13} />
					<label>{proc.nice <= -5 ? 'Normal' : 'Boost'}</label>
				</box>
			</button>
			<box hexpand />
			{#if allowGroupQuit && groupPids.length > 1}
				<button
					class="shell-btn danger sm-action-btn"
					focusable
					aria-label={`Quit all ${groupPids.length} ${proc.name} processes`}
					onclick={() =>
						armDanger({
							kind: 'group',
							pid: proc.pid,
							pids: groupPids,
							name: proc.name
						})}
				>
					Quit All
				</button>
			{:else}
				<button
					class="shell-btn danger sm-action-btn"
					focusable
					aria-label={`End process tree for ${proc.name}`}
					onclick={() => armDanger({ kind: 'tree', pid: proc.pid, name: proc.name })}
				>
					End Tree
				</button>
			{/if}
			<button
				class="shell-btn danger sm-action-btn"
				focusable
				aria-label={`Force kill ${proc.name} with SIGKILL`}
				onclick={() => armDanger({ kind: 'sigkill', pid: proc.pid, name: proc.name })}
			>
				SIGKILL
			</button>
		</box>
	</box>
{/snippet}

<PanelShell
	title="System Monitor"
	subtitle={`${m.totalProcesses} tasks · Load ${load1m}${m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''}${m.swapTotalGb > 0 ? ` · Swap ${m.swapUsedGb.toFixed(1)}/${m.swapTotalGb.toFixed(0)}G` : ''}${manualFreeze ? ' · Frozen' : ''}`}
	icon="monitoring"
	{presentation}
	{onBack}
	{onback}
	onClose={handleClose ? () => { if (!handlePanelEscape()) handleClose(); } : undefined}
	width={576}
	scrollable={false}
	class="sm-panel"
	ariaLabel="System monitor and processes"
	onbind={(w) => {
		panelWidget = w;
		if (!w && errorDismissTimer !== null) {
			clearTimeout(errorDismissTimer);
			errorDismissTimer = null;
		}
	}}
>
	{#snippet headerActions()}
		<button
			class="shell-icon-btn sm"
			class:on={manualFreeze}
			focusable
			aria-pressed={manualFreeze}
			aria-label={manualFreeze ? 'Resume live process sorting' : 'Freeze process order'}
			tooltip={manualFreeze ? 'Order frozen · Click to resume' : 'Hold process order'}
			onclick={() => (manualFreeze = !manualFreeze)}
		>
			<MatIcon name={manualFreeze ? 'play_arrow' : 'pause'} size={15} />
		</button>
		<button
			class="shell-icon-btn sm"
			class:on={grouped}
			focusable
			aria-pressed={grouped}
			aria-label={grouped ? 'Switch to flat process list' : 'Group processes by app'}
			tooltip={grouped ? 'Grouped by app' : 'Flat process list'}
			onclick={() => {
				grouped = !grouped;
				openGroups = {};
				expandedDetail = null;
			}}
		>
			<MatIcon name="workspaces" size={15} />
		</button>
		<button
			class="shell-icon-btn sm"
			focusable
			aria-label="Refresh system telemetry and processes"
			tooltip="Refresh now"
			onclick={() => void store.refreshNow()}
		>
			<MatIcon name="refresh" size={15} />
		</button>
	{/snippet}

	{#snippet top()}
		<!-- Live Bento Telemetry Sparklines -->
		<box homogeneous spacing={6}>
			{#each deviceTiles as tile (tile.id)}
				{@const isSelected = effectiveDevice === tile.id}
				<button
					class="sm-tile"
					class:selected={isSelected}
					focusable
					aria-pressed={isSelected}
					aria-label={tile.tooltip}
					tooltip={tile.tooltip}
					onclick={() => {
						selectedDevice = tile.id;
						if (tile.sortKey) store.selectSort(tile.sortKey);
					}}
				>
					<box orientation="vertical" spacing={4} hexpand>
						<centerbox>
							<box type="start" spacing={4} valign="center">
								<MatIcon
									name={tile.icon}
									size={13}
									class={isSelected ? 'shell-primary-icon' : 'shell-muted'}
								/>
								<label xalign={0} class="sm-tile-label">{tile.label}</label>
							</box>
							<label
								type="end"
								class="sm-tile-badge shell-num"
								ellipsize="end"
								max-width-chars={7}
							>
								{tile.badge}
							</label>
						</centerbox>
						<label xalign={0} class="sm-tile-val shell-num" ellipsize="end" max-width-chars={11}>
							{tile.value}
						</label>
						<MiniMetricChart
							values={tile.history}
							maximum={tile.maximum}
							color={tile.color}
							height={24}
							label={`${tile.label} history`}
						/>
					</box>
				</button>
			{/each}
		</box>

		<!-- Selected Telemetry Focus Readout -->
		<box class="sm-focus-bar" spacing={8} valign="center">
			<label class="sm-focus-title">{focusInfo.label}</label>
			<label xalign={0} hexpand ellipsize="end" class="shell-pop-sub shell-num">
				{focusInfo.detail}
			</label>
		</box>

		<!-- Inline Action Error Banner -->
		{#if actionError}
			<StatusBanner
				class="sm-error-banner"
				tone="error"
				message={actionError}
				dismissLabel="Dismiss error"
				ondismiss={() => (actionError = null)}
			/>
		{/if}

		<!-- Inline Destructive Confirmation Banner (SIGKILL / End Process Tree / Quit All) -->
		{#if armedDanger}
			<centerbox
				{@attach shortcut('Escape', handlePanelEscape)}
				class="sm-danger-confirm"
				accessible-role="alert"
			>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="warning" size={16} class="shell-danger-icon" />
					<label xalign={0} class="sm-confirm-text" wrap>
						{#if armedDanger.kind === 'sigkill'}
							Force kill {armedDanger.name} (PID {armedDanger.pid}) with SIGKILL?
						{:else if armedDanger.kind === 'tree'}
							End entire process tree for {armedDanger.name} (PID {armedDanger.pid})?
						{:else}
							Quit all {armedDanger.pids?.length ?? 0} {armedDanger.name} processes?
						{/if}
					</label>
				</box>
				<box type="end" spacing={6} valign="center">
					<button
						class="shell-btn ghost"
						focusable
						aria-label="Cancel destructive action"
						onclick={() => (armedDanger = null)}
					>
						Cancel
					</button>
					<button
						class="shell-btn danger"
						focusable
						aria-label={`Confirm action on ${armedDanger.name}`}
						onclick={() => void executeArmedDanger()}
					>
						Confirm
					</button>
				</box>
			</centerbox>
		{/if}

		<!-- Search & Filter Bar -->
		<box {@attach shortcut('Escape', handlePanelEscape)} spacing={8} valign="center">
			<searchentry
				class="shell-entry"
				hexpand
				placeholder-text="Search apps, PID, or command…"
				aria-label="Search processes"
				value={searchQuery}
				oninput={(v: string) => (searchQuery = v ?? '')}
				onstop-search={() => {
					if (searchQuery) searchQuery = '';
				}}
			/>
			<box width-request={192}>
				<SegmentedControl
					options={FILTER_OPTS}
					value={filterMode}
					label="Filter processes by owner"
					onchange={(v: ProcessFilterMode) => (filterMode = v)}
				/>
			</box>
		</box>

		<!-- Single Lazy Shared ContextMenu (ZERO per-row GtkPopover allocations!) -->
		<ContextMenu
			items={activeMenuItems}
			minWidth={236}
			label={activeMenuRow ? `${activeMenuRow.proc.name} process actions` : 'Process actions'}
			onbind={(api) => (sharedRowMenu = api)}
		/>
	{/snippet}

	<!-- Accessible Process Table (100% semantic <button> rows — ZERO <box onclick>!) -->
	<box
		{@attach shortcut('Escape', handlePanelEscape)}
		class="sm-list-shell"
		orientation="vertical"
		spacing={4}
		vexpand={presentation === 'tab' || presentation === 'standalone'}
	>
		<box class="sm-col-header" spacing={8} valign="center" margin-end={4}>
			<box width-request={28} />
			<button
				class="sm-sort-col"
				class:sorted={m.sortBy === 'name'}
				hexpand
				focusable
				aria-label="Sort by process name"
				onclick={() => store.setSortBy('name')}
			>
				<box spacing={3} halign="start" valign="center">
					<label xalign={0}>Process</label>
					{#if sortArrow('name')}
						<MatIcon name={sortArrow('name')!} size={12} class="shell-primary-icon" />
					{/if}
				</box>
			</button>
			{@render sortColBtn('cpu', 'CPU', 60, 'Sort by CPU percentage', 'cpu')}
			{@render sortColBtn('memory', 'Memory', 72, 'Sort by memory usage', 'memory')}
			{@render sortColBtn('pid', 'PID', 52, 'Sort by process ID')}
			<box width-request={76} />
		</box>

		<PanelScroll
			{presentation}
			vexpand={presentation === 'tab' || presentation === 'standalone'}
			maxContentHeight={presentation === 'popover' || presentation === 'subpage' ? 310 : undefined}
			propagateNaturalHeight={presentation === 'popover' || presentation === 'subpage'}
		>
			<box orientation="vertical" spacing={3} margin-end={4}>
				{#if displayRows.length === 0}
					{@const isLoading = !listReady || m.totalProcesses === 0}
					<EmptyState
						icon={isLoading ? 'monitoring' : 'search_off'}
						title={isLoading ? 'Loading processes…' : 'No matching processes'}
						margin={24}
						spacing={8}
					>
						{#snippet action()}
							{#if !isLoading && (searchQuery.trim() !== '' || filterMode !== 'all')}
								<button
									class="shell-chip sm"
									focusable
									aria-label="Clear search and owner filter"
									onclick={() => {
										searchQuery = '';
										filterMode = 'all';
									}}
								>
									Clear filters
								</button>
							{/if}
						{/snippet}
					</EmptyState>
				{:else}
					{#each visibleRows as row (row.groupKey)}
						{@const isGroupOpen = Boolean(openGroups[row.groupKey])}
						{@const isDetailOpen =
							expandedDetail?.pid === row.pid && expandedDetail.groupKey === undefined}
						{@const groupPids = row.children.map((c) => c.pid)}
						<box
							class={['sm-row', { expanded: isDetailOpen, paused: row.isPaused }]}
							orientation="vertical"
							spacing={0}
						>
							<!-- Semantic <button> main row + sibling action buttons (ZERO <box onclick>!) -->
							<box class="sm-row-main" spacing={4} valign="center">
								<button
									class="sm-row-btn"
									hexpand
									focusable
									aria-expanded={isDetailOpen}
									aria-label={`${row.name}, CPU ${row.cpuPct.toFixed(1)}%, Memory ${formatRamMb(row.rssMb)}, PID ${row.pid}${row.childCount > 1 ? `, ${row.childCount} processes` : ''}`}
									tooltip={`${row.fullCommand} · Activate to inspect · Right-click for actions`}
									onclick={() => toggleDetail(row.pid)}
									onrightclick={() => openRowMenu(row, groupPids)}
								>
									<box spacing={8} valign="center" hexpand>
										<box
											class="sm-proc-avatar"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											{#if row.iconName}
												<image
													icon-name={row.iconName}
													pixel-size={16}
													hexpand
													vexpand
													halign="center"
													valign="center"
													accessible-role="presentation"
												/>
											{:else}
												<MatIcon
													name={resolveProcessGlyph(row.name, row.fullCommand)}
													size={14}
													center
													class="shell-muted"
												/>
											{/if}
										</box>

										<box spacing={5} hexpand valign="center">
											{#if row.isPaused}
												<MatIcon name="pause_circle" size={13} class="shell-warn-icon" />
											{/if}
											<label
												class="sm-proc-name"
												xalign={0}
												ellipsize="end"
												width-chars={1}
												max-width-chars={22}
											>
												{row.name}
											</label>
											{#if row.childCount > 1}
												<label class="shell-badge shell-num">×{row.childCount}</label>
											{/if}
										</box>

										<label width-request={60} xalign={1} class="shell-num sm-metric {cpuStatClass(row.cpuPct)}">
											{row.cpuPct.toFixed(1)}%
										</label>
										<label width-request={72} xalign={1} class="shell-num sm-metric-ram {ramStatClass(row.rssMb)}">
											{formatRamMb(row.rssMb)}
										</label>
										<label width-request={52} xalign={1} class="shell-pop-sub shell-num">
											{row.pid}
										</label>
									</box>
								</button>

								<box width-request={76} spacing={2} halign="end" valign="center">
									{#if row.childCount > 1}
										<button
											class="sm-quick-btn"
											class:on={isGroupOpen}
											width-request={24}
											height-request={24}
											focusable
											aria-expanded={isGroupOpen}
											aria-label={isGroupOpen ? `Collapse ${row.name} sub-processes` : `Expand ${row.childCount} ${row.name} sub-processes`}
											tooltip={isGroupOpen ? 'Collapse group' : `Show ${row.childCount} sub-processes`}
											onclick={() => toggleGroup(row.groupKey)}
										>
											<MatIcon
												name={isGroupOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down'}
												size={14}
											/>
										</button>
									{/if}
									<button
										class="sm-quick-btn danger"
										width-request={24}
										height-request={24}
										focusable
										aria-label={`Quit ${row.name} (SIGTERM)`}
										tooltip={`Quit ${row.name} (SIGTERM)`}
										onclick={() =>
											void runProcAction(
												store.killProcess(row.pid),
												`Sent SIGTERM to ${row.name}`
											)}
									>
										<MatIcon name="close" size={13} />
									</button>
									<button
										class="sm-quick-btn"
										width-request={24}
										height-request={24}
										focusable
										aria-haspopup={true}
										aria-label={`More actions for ${row.name}`}
										tooltip="More actions"
										onclick={() => openRowMenu(row, groupPids)}
									>
										<MatIcon name="more_vert" size={14} />
									</button>
								</box>
							</box>

							<!-- Process Inspector Drawer (lazy: 0 widgets mounted until expanded!) -->
							{#if isDetailOpen}
								{@render detailDrawer(row, groupPids, true)}
							{/if}

							<!-- Grouped Sub-Processes (lazy: 0 widgets mounted until group is expanded!) -->
							{#if row.childCount > 1 && isGroupOpen}
								<box class="sm-members-list" orientation="vertical" spacing={2}>
									{#each row.children as sub (sub.pid)}
										{@const isSubDetailOpen =
											expandedDetail?.pid === sub.pid &&
											expandedDetail.groupKey === row.groupKey}
										<box orientation="vertical" spacing={2}>
											<box spacing={6} valign="center" class="sm-member-row">
												<button
													class="sm-row-btn"
													hexpand
													focusable
													aria-expanded={isSubDetailOpen}
													aria-label={`Sub-process ${sub.name} PID ${sub.pid}, CPU ${sub.cpuPct.toFixed(1)}%, Memory ${formatRamMb(sub.rssMb)}`}
													tooltip={`${sub.fullCommand} · Activate to inspect · Right-click for actions`}
													onclick={() => toggleDetail(sub.pid, row.groupKey)}
													onrightclick={() => openRowMenu(sub, groupPids)}
												>
													<box spacing={8} valign="center">
														{#if sub.isPaused}
															<MatIcon name="pause_circle" size={12} class="shell-warn-icon" />
														{/if}
														<label xalign={0} hexpand ellipsize="end" max-width-chars={26} class="shell-pop-sub">
															{truncate(sub.fullCommand, 40)}
														</label>
														<label width-request={52} xalign={1} class="shell-num shell-pop-sub">
															{sub.cpuPct.toFixed(1)}%
														</label>
														<label width-request={64} xalign={1} class="shell-num shell-pop-sub">
															{formatRamMb(sub.rssMb)}
														</label>
														<label width-request={48} xalign={1} class="shell-num shell-pop-sub">
															{sub.pid}
														</label>
													</box>
												</button>
												<button
													class="sm-quick-btn danger"
													width-request={22}
													height-request={22}
													focusable
													aria-label={`Quit PID ${sub.pid}`}
													tooltip={`Quit PID ${sub.pid} (SIGTERM)`}
													onclick={() =>
														void runProcAction(
															store.killProcess(sub.pid),
															`Sent SIGTERM to PID ${sub.pid}`
														)}
												>
													<MatIcon name="close" size={12} />
												</button>
											</box>
											{#if isSubDetailOpen}
												{@render detailDrawer(sub, groupPids, false)}
											{/if}
										</box>
									{/each}
								</box>
							{/if}
						</box>
					{/each}
					{#if remainingRows > 0}
						<button
							class="shell-btn ghost"
							halign="center"
							margin-top={6}
							focusable
							aria-label={`Show more processes (${remainingRows} remaining)`}
							onclick={() => (visibleLimit += 40)}
						>
							Show more ({remainingRows} remaining)
						</button>
					{/if}
				{/if}
			</box>
		</PanelScroll>
	</box>
</PanelShell>
