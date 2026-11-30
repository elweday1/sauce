<script lang="ts">
	import { animatePopover, copyToClipboard, getGI, setup } from 'svelte-gjs';
	import {
		ContextMenu,
		MatIcon,
		MiniMetricChart,
		SegmentedControl,
		shouldAutoOpen,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '../shell/index.js';
	import {
		buildDisplayRows,
		describeStat,
		formatProcessDuration,
		formatRamMb,
		formatRateMb,
		memory,
		resolveProcessGlyph,
		type ProcessEntry,
		type ProcessFilterMode,
		type ProcessSortKey
	} from '../services/memory.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';

	let { showInGb = true, showSwap = false }: { showInGb?: boolean; showSwap?: boolean } = $props();

	let pillCtx: ContextMenuApi | null = null;
	let rowMenus: Record<string, ContextMenuApi | null> = {};

	let searchQuery = $state('');
	let filterMode = $state<ProcessFilterMode>('all');
	let grouped = $state(true);
	let manualFreeze = $state(false);
	let selectedDevice = $state<'cpu' | 'memory' | 'gpu' | 'disk' | 'net'>('memory');
	let expandedPid = $state<number | null>(null);
	let openGroups = $state<Record<string, boolean>>({});

	const m = $derived(memory.current);
	const load1m = $derived(m.loadAvg.split(' ')[0] || '0.00');
	const barText = $derived.by(() => {
		const base = showInGb ? `${m.usedGb.toFixed(1)} GB` : `${m.percent}%`;
		return showSwap && m.swapTotalGb > 0 ? `${base} · ${m.swapPercent}%` : base;
	});

	const displayRows = $derived(
		buildDisplayRows(m.allProcesses, {
			search: searchQuery,
			filter: filterMode,
			grouped,
			sortBy: m.sortBy,
			ascending: m.sortAscending,
			currentUser: m.currentUser
		})
	);

	const totalRamMb = $derived(Math.max(1024, m.totalGb * 1024));
	const diskPeak = $derived(Math.max(0, ...m.diskHistory));
	const netPeak = $derived(Math.max(0, ...m.netHistory));

	$effect(() => {
		const hasOpen =
			manualFreeze || expandedPid !== null || Object.values(openGroups).some(Boolean);
		memory.setHoldOrder(hasOpen);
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

	function isInsideInteractiveChild(container: any, x: number, y: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || typeof container?.pick !== 'function') return false;
		try {
			let cur = container.pick(x, y, Gtk.PickFlags?.DEFAULT ?? 0);
			while (cur && cur !== container) {
				if (Gtk.Button && cur instanceof Gtk.Button) return true;
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
	}

	function ramStatClass(rssMb: number): string {
		const pct = (rssMb / totalRamMb) * 100;
		if (pct >= 18) return 'dms-danger-icon';
		if (pct >= 9) return 'dms-warn-icon';
		return '';
	}

	function cpuStatClass(cpuPct: number): string {
		if (cpuPct >= 65) return 'dms-danger-icon';
		if (cpuPct >= 25) return 'dms-warn-icon';
		return 'dms-muted';
	}

	const pillCtxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Processes', section: true },
		{
			id: 'procs',
			label: 'Open Processes',
			icon: 'monitoring',
			action: () => memory.openProcessList()
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'sort-ram',
			label: 'Sort by Memory',
			icon: 'developer_board',
			checked: m.sortBy === 'memory',
			action: () => {
				selectedDevice = 'memory';
				memory.selectSort('memory');
			}
		},
		{
			id: 'sort-cpu',
			label: 'Sort by CPU',
			icon: 'memory',
			checked: m.sortBy === 'cpu',
			action: () => {
				selectedDevice = 'cpu';
				memory.selectSort('cpu');
			}
		},
		{ id: 'sep2', label: '', separator: true },
		{
			id: 'copy',
			label: 'Copy System Summary',
			icon: 'content_copy',
			action: () =>
				copyToClipboard(
					`RAM ${m.usedGb.toFixed(1)}/${m.totalGb.toFixed(1)} GB (${m.percent}%) · CPU ${m.cpuPercent}%${m.cpuTempC !== null ? ` (${m.cpuTempC}°C)` : ''} · Load ${m.loadAvg}`
				)
		}
	]);

	function procMenuItems(proc: ProcessEntry, groupPids?: number[]): ContextMenuItem[] {
		const isMulti = Boolean(groupPids && groupPids.length > 1);
		return [
			{ id: 'hdr', label: `${truncate(proc.name, 20)} · PID ${proc.pid}`, section: true },
			{
				id: 'copy-pid',
				label: 'Copy PID',
				icon: 'tag',
				subtitle: String(proc.pid),
				action: () => copyToClipboard(String(proc.pid))
			},
			{
				id: 'copy-name',
				label: 'Copy Name',
				icon: 'content_copy',
				action: () => copyToClipboard(proc.name)
			},
			{
				id: 'copy-cmd',
				label: 'Copy Full Command',
				icon: 'code',
				action: () => copyToClipboard(proc.fullCommand)
			},
			{ id: 'sep1', label: '', separator: true },
			{
				id: 'pause',
				label: proc.isPaused ? 'Resume (SIGCONT)' : 'Pause (SIGSTOP)',
				icon: proc.isPaused ? 'play_arrow' : 'pause',
				action: () => memory.setPaused(proc.pid, !proc.isPaused)
			},
			{ id: 'hdr-prio', label: `Priority (nice ${proc.nice})`, section: true },
			{
				id: 'prio-low',
				label: 'Low Priority (+10)',
				icon: 'speed',
				checked: proc.nice >= 10,
				action: () => memory.setPriority(proc.pid, 10)
			},
			{
				id: 'prio-norm',
				label: 'Normal Priority (0)',
				icon: 'speed',
				checked: proc.nice === 0,
				action: () => memory.setPriority(proc.pid, 0)
			},
			{
				id: 'prio-high',
				label: 'High Priority (-5)',
				icon: 'speed',
				checked: proc.nice <= -5,
				action: () => memory.setPriority(proc.pid, -5)
			},
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'quit',
				label: 'Quit (SIGTERM)',
				icon: 'close',
				danger: true,
				action: () => memory.killProcess(proc.pid)
			},
			{
				id: 'force',
				label: 'Force Quit (SIGKILL)',
				icon: 'dangerous',
				danger: true,
				action: () => memory.forceKillProcess(proc.pid)
			},
			...(isMulti
				? [
						{
							id: 'quit-all',
							label: `Quit All ${groupPids!.length} Processes`,
							icon: 'delete_sweep',
							danger: true,
							action: () => memory.killGroup(groupPids!, false)
						}
					]
				: [
						{
							id: 'tree',
							label: 'End Process Tree',
							icon: 'account_tree',
							danger: true,
							action: () => memory.endProcessTree(proc.pid)
						}
					])
		];
	}

	function toggleGroup(key: string) {
		openGroups = { ...openGroups, [key]: !openGroups[key] };
	}

	function toggleDetail(pid: number) {
		expandedPid = expandedPid === pid ? null : pid;
	}

	function sortArrow(col: ProcessSortKey): string | null {
		if (m.sortBy !== col) return null;
		const isAsc = col === 'name' || col === 'pid' ? !m.sortAscending : m.sortAscending;
		return isAsc ? 'arrow_upward' : 'arrow_downward';
	}

	const autoOpen = shouldAutoOpen('memory');
	const attachAuto = setup((w: any) => {
		const unregister = popouts.register('processlist', {
			open: () => { if (!w.get_visible?.()) w.popup?.(); },
			close: () => w.popdown?.(),
			isOpen: () => Boolean(w.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => w.popup?.(), 550) : null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});
</script>

<menubutton
	class="dms-pill"
	class:warn={m.level === 'warn'}
	class:danger={m.level === 'danger'}
	tooltip="RAM: {m.usedGb} / {m.totalGb} GB ({m.percent}%) · CPU: {m.cpuPercent}%{m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''} (Right-click: Menu)"
	onrightclick={() => pillCtx?.open()}
>
	<ContextMenu items={pillCtxItems} onbind={(api) => (pillCtx = api)} />
	<box spacing={6} valign="center">
		<MatIcon
			name="developer_board"
			size={16}
			class={m.level === 'danger' ? 'dms-danger-icon' : m.level === 'warn' ? 'dms-warn-icon' : ''}
		/>
		<label class="dms-num" width-chars={showSwap ? 13 : 7} xalign={1}>{barText}</label>
	</box>

	<popover
		{@attach animatePopover()}
		{@attach attachAuto}
		autohide={!autoOpen}
		class="dms-popover"
		position="bottom" has-arrow={false}
		onmap={() => memory.setPopoverOpen(true)}
		onclosed={() => {
			memory.setPopoverOpen(false);
			expandedPid = null;
			openGroups = {};
			manualFreeze = false;
		}}
	>
		<box orientation="vertical" spacing={10} width-request={572}>
			<!-- Clean Processes Header -->
			<centerbox>
				<box type="start" orientation="vertical" spacing={1} valign="center">
					<label xalign={0} class="dms-pop-title">Processes</label>
					<label xalign={0} class="dms-pop-sub dms-num">
						{m.totalProcesses} tasks · Load {load1m}{m.cpuTempC !== null ? ` · ${m.cpuTempC}°C` : ''}{m.swapTotalGb > 0 ? ` · Swap ${m.swapUsedGb.toFixed(1)}/${m.swapTotalGb.toFixed(0)}G` : ''}{manualFreeze ? ' · Frozen' : ''}
					</label>
				</box>

				<box type="end" spacing={5} valign="center">
					<button
						class="dms-icon-btn sm"
						class:on={manualFreeze}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						valign="center"
						tooltip={manualFreeze ? 'Order frozen · Click to resume live sorting' : 'Freeze process order while inspecting'}
						onclick={() => (manualFreeze = !manualFreeze)}
					>
						<MatIcon name={manualFreeze ? 'play_arrow' : 'pause'} size={15} />
					</button>
					<button
						class="dms-icon-btn sm"
						class:on={grouped}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						valign="center"
						tooltip={grouped ? 'Grouped by app · Click for flat list' : 'Flat list · Click to group by app'}
						onclick={() => {
							grouped = !grouped;
							openGroups = {};
							expandedPid = null;
						}}
					>
						<MatIcon name="workspaces" size={15} />
					</button>
					<button
						class="dms-icon-btn sm"
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						valign="center"
						tooltip="Refresh telemetry now"
						onclick={() => memory.refreshNow()}
					>
						<MatIcon name="refresh" size={15} />
					</button>
				</box>
			</centerbox>

			<!-- Live Bento Telemetry Tiles -->
			<grid column-homogeneous column-spacing={6}>
				{#each deviceTiles as tile, idx (tile.id)}
					<button
						col={idx}
						row={0}
						class="sp-tile"
						class:selected={selectedDevice === tile.id}
						tooltip={tile.tooltip}
						onclick={() => {
							selectedDevice = tile.id;
							if (tile.sortKey) memory.selectSort(tile.sortKey);
						}}
					>
						<box orientation="vertical" spacing={4} hexpand>
							<centerbox>
								<box type="start" spacing={4} valign="center">
									<MatIcon
										name={tile.icon}
										size={13}
										class={selectedDevice === tile.id ? 'dms-primary-icon' : 'dms-muted'}
									/>
									<label xalign={0} class="sp-tile-label">{tile.label}</label>
								</box>
								<label type="end" class="sp-tile-badge dms-num">{tile.badge}</label>
							</centerbox>
							<label xalign={0} class="sp-tile-val dms-num" ellipsize="end" max-width-chars={11}>
								{tile.value}
							</label>
							<MiniMetricChart
								values={tile.history}
								maximum={tile.maximum}
								color={tile.color}
								height={24}
							/>
						</box>
					</button>
				{/each}
			</grid>

			<!-- Search & Audience Filter Bar -->
			<box spacing={8} valign="center">
				<searchentry
					class="sp-search"
					hexpand
					placeholder-text="Search apps, PID, or command…"
					value={searchQuery}
					oninput={(v: string) => (searchQuery = v)}
				/>
				<box width-request={192}>
					<SegmentedControl
						options={FILTER_OPTS}
						value={filterMode}
						onchange={(v: ProcessFilterMode) => (filterMode = v)}
					/>
				</box>
			</box>

			<!-- Clean Pixel-Aligned Process Table -->
			<box class="sp-list-shell" orientation="vertical" spacing={4}>
				<!-- Header row uses IDENTICAL padding, spacing, and column widths as every process row! -->
				<box class="sp-col-header" spacing={8} valign="center" margin-end={4}>
					<box width-request={28} />
					<button
						class="dms-sort-col"
						class:sorted={m.sortBy === 'name'}
						hexpand
						onclick={() => memory.setSortBy('name')}
					>
						<box spacing={3} halign="start" valign="center">
							<label xalign={0}>Process</label>
							{#if sortArrow('name')}
								<MatIcon name={sortArrow('name')!} size={12} class="dms-primary-icon" />
							{/if}
						</box>
					</button>
					<button
						class="dms-sort-col"
						class:sorted={m.sortBy === 'cpu'}
						width-request={64}
						onclick={() => {
							selectedDevice = 'cpu';
							memory.setSortBy('cpu');
						}}
					>
						<box spacing={2} halign="end" valign="center">
							{#if sortArrow('cpu')}
								<MatIcon name={sortArrow('cpu')!} size={12} class="dms-primary-icon" />
							{/if}
							<label>CPU</label>
						</box>
					</button>
					<button
						class="dms-sort-col"
						class:sorted={m.sortBy === 'memory'}
						width-request={74}
						onclick={() => {
							selectedDevice = 'memory';
							memory.setSortBy('memory');
						}}
					>
						<box spacing={2} halign="end" valign="center">
							{#if sortArrow('memory')}
								<MatIcon name={sortArrow('memory')!} size={12} class="dms-primary-icon" />
							{/if}
							<label>Memory</label>
						</box>
					</button>
					<button
						class="dms-sort-col"
						class:sorted={m.sortBy === 'pid'}
						width-request={54}
						onclick={() => memory.setSortBy('pid')}
					>
						<box spacing={2} halign="end" valign="center">
							{#if sortArrow('pid')}
								<MatIcon name={sortArrow('pid')!} size={12} class="dms-primary-icon" />
							{/if}
							<label>PID</label>
						</box>
					</button>
					<box width-request={50} />
				</box>

				<scrolledwindow height-request={336} vscrollbar-policy="automatic" hscrollbar-policy="never">
					<box orientation="vertical" spacing={3} margin-end={4}>
						{#each displayRows as row (row.groupKey)}
							{@const isGroupOpen = Boolean(openGroups[row.groupKey])}
							{@const isDetailOpen = expandedPid === row.pid}
							{@const groupPids = row.children.map((c) => c.pid)}
							<box
								class={['sp-row', { expanded: isDetailOpen, paused: row.isPaused }]}
								orientation="vertical"
								spacing={0}
								onrightclick={() => rowMenus[row.groupKey]?.open()}
							>
								<ContextMenu
									items={procMenuItems(row, groupPids)}
									minWidth={236}
									onbind={(api) => (rowMenus[row.groupKey] = api)}
								/>

								<!-- Full-Row Clickable Process Row (exact column parity with header!) -->
								<box
									class="sp-row-main"
									spacing={8}
									valign="center"
									tooltip="{row.fullCommand} · Click to inspect · Right-click for actions"
									onclick={(ev: { widget?: any; x?: number; y?: number }) => {
										if (
											ev?.widget &&
											ev.x !== undefined &&
											ev.y !== undefined &&
											isInsideInteractiveChild(ev.widget, ev.x, ev.y)
										) {
											return;
										}
										toggleDetail(row.pid);
									}}
								>
									<!-- Neutral Circular Process Avatar (no colored bg!) -->
									<box
										class="sp-proc-avatar"
										width-request={28}
										height-request={28}
										hexpand={false}
										vexpand={false}
										halign="start"
										valign="center"
									>
										<box hexpand vexpand halign="center" valign="center">
											{#if row.iconName}
												<image icon-name={row.iconName} pixel-size={16} />
											{:else}
												<MatIcon
													name={resolveProcessGlyph(row.name, row.fullCommand)}
													size={14}
													class="dms-muted"
												/>
											{/if}
										</box>
									</box>

									<!-- Clean Process Name (+ subtle expand chevron only when grouped) -->
									<box spacing={4} hexpand valign="center">
										{#if row.isPaused}
											<MatIcon name="pause_circle" size={13} class="dms-warn-icon" />
										{/if}
										<label
											class="sp-proc-name"
											xalign={0}
											ellipsize="end"
											width-chars={1}
											max-width-chars={24}
										>
											{row.name}
										</label>
										{#if row.childCount > 1}
											<button
												class="sp-expand-btn"
												class:open={isGroupOpen}
												width-request={20}
												height-request={20}
												hexpand={false}
												vexpand={false}
												valign="center"
												tooltip={isGroupOpen ? 'Collapse sub-processes' : `Show ${row.childCount} sub-processes`}
												onclick={() => toggleGroup(row.groupKey)}
											>
												<MatIcon
													name="keyboard_arrow_down"
													size={14}
													class={isGroupOpen ? 'sp-chevron open' : 'sp-chevron'}
												/>
											</button>
										{/if}
									</box>

									<!-- Color-Coded Stats Only (pixel-aligned with header!) -->
									<label
										width-request={64}
										xalign={1}
										class="dms-num sp-metric {cpuStatClass(row.cpuPct)}"
									>
										{row.cpuPct.toFixed(1)}%
									</label>

									<label
										width-request={74}
										xalign={1}
										class="dms-num sp-metric-ram {ramStatClass(row.rssMb)}"
									>
										{formatRamMb(row.rssMb)}
									</label>

									<label width-request={54} xalign={1} class="dms-pop-sub dms-num">
										{row.pid}
									</label>

									<!-- Hover-Illuminated Quick Actions (exact 50px width) -->
									<box width-request={50} spacing={2} halign="end" valign="center">
										<button
											class="sp-quick-btn danger"
											width-request={24}
											height-request={24}
											hexpand={false}
											vexpand={false}
											valign="center"
											tooltip="Quit {row.name} (SIGTERM)"
											onclick={() => memory.killProcess(row.pid)}
										>
											<MatIcon name="close" size={13} />
										</button>
										<button
											class="sp-quick-btn"
											width-request={24}
											height-request={24}
											hexpand={false}
											vexpand={false}
											valign="center"
											tooltip="More actions"
											onclick={() => rowMenus[row.groupKey]?.open()}
										>
											<MatIcon name="more_vert" size={14} />
										</button>
									</box>
								</box>

								<!-- Smooth Animated Process Inspector Drawer -->
								<revealer
									reveal-child={isDetailOpen}
									transition-type="slide-down"
									transition-duration={200}
								>
									<box class="sp-detail" orientation="vertical" spacing={8}>
										<button
											class="sp-cmd-box"
											tooltip="Click to copy full command"
											onclick={() => copyToClipboard(row.fullCommand)}
										>
											<box spacing={6} valign="center">
												<label xalign={0} hexpand wrap lines={2} class="dms-proc-cmd">
													{truncate(row.fullCommand, 165)}
												</label>
												<MatIcon name="content_copy" size={13} class="dms-muted" />
											</box>
										</button>

										<box spacing={6} valign="center">
											<label class="sp-stat-pill">{row.user}</label>
											<label class="sp-stat-pill">{describeStat(row.stat)}</label>
											<label class="sp-stat-pill dms-num">{row.threads} threads</label>
											<label class="sp-stat-pill dms-num">nice {row.nice}</label>
											<label class="sp-stat-pill dms-num">up {formatProcessDuration(row.uptimeSec)}</label>
										</box>

										<box spacing={6} valign="center">
											<button
												class="dms-chip sm"
												onclick={() => memory.setPaused(row.pid, !row.isPaused)}
											>
												<box spacing={4} valign="center">
													<MatIcon name={row.isPaused ? 'play_arrow' : 'pause'} size={13} />
													<label>{row.isPaused ? 'Resume' : 'Pause'}</label>
												</box>
											</button>
											<button
												class="dms-chip sm"
												class:on={row.nice <= -5}
												tooltip="Boost CPU priority (nice -5)"
												onclick={() => memory.setPriority(row.pid, row.nice <= -5 ? 0 : -5)}
											>
												<box spacing={3} valign="center">
													<MatIcon name="bolt" size={13} />
													<label>{row.nice <= -5 ? 'Normal' : 'Boost'}</label>
												</box>
											</button>
											<box hexpand />
											{#if row.childCount > 1}
												<button
													class="dms-chip sm sp-danger-chip"
													onclick={() => memory.killGroup(groupPids, false)}
												>
													<box spacing={4} valign="center">
														<MatIcon name="delete_sweep" size={13} class="dms-danger-icon" />
														<label class="dms-danger-icon">Quit All</label>
													</box>
												</button>
											{/if}
											<button
												class="dms-chip sm sp-danger-chip"
												onclick={() => memory.killProcess(row.pid)}
											>
												<box spacing={4} valign="center">
													<MatIcon name="close" size={13} class="dms-danger-icon" />
													<label class="dms-danger-icon">Quit</label>
												</box>
											</button>
											<button
												class="dms-chip sm sp-danger-chip"
												onclick={() => memory.forceKillProcess(row.pid)}
											>
												<box spacing={4} valign="center">
													<MatIcon name="dangerous" size={13} class="dms-danger-icon" />
													<label class="dms-danger-icon">Kill</label>
												</box>
											</button>
										</box>
									</box>
								</revealer>

								<!-- Smooth Animated Group Member Sub-Processes -->
								{#if row.childCount > 1}
									<revealer
										reveal-child={isGroupOpen}
										transition-type="slide-down"
										transition-duration={200}
									>
										<box class="sp-members-list" orientation="vertical" spacing={2}>
											{#each row.children.slice(0, 10) as child (child.pid)}
												{@const childKey = `child:${child.pid}`}
												<box
													class="sp-member-row"
													class:paused={child.isPaused}
													spacing={8}
													valign="center"
													onrightclick={() => rowMenus[childKey]?.open()}
												>
													<ContextMenu
														items={procMenuItems(child)}
														minWidth={232}
														onbind={(api) => (rowMenus[childKey] = api)}
													/>
													<label
														hexpand
														xalign={0}
														ellipsize="end"
														width-chars={1}
														max-width-chars={28}
														class="dms-pop-sub"
														tooltip={child.fullCommand}
													>
														{truncate(child.fullCommand, 48)}
													</label>
													<label
														width-request={64}
														xalign={1}
														class="dms-pop-sub dms-num {cpuStatClass(child.cpuPct)}"
													>
														{child.cpuPct.toFixed(1)}%
													</label>
													<label
														width-request={74}
														xalign={1}
														class="dms-pop-sub dms-num {ramStatClass(child.rssMb)}"
													>
														{formatRamMb(child.rssMb)}
													</label>
													<label width-request={54} xalign={1} class="dms-pop-sub dms-num">
														{child.pid}
													</label>
													<box width-request={50} halign="end" valign="center">
														<button
															class="sp-quick-btn danger"
															width-request={24}
															height-request={24}
															hexpand={false}
															vexpand={false}
															valign="center"
															tooltip="Quit PID {child.pid}"
															onclick={() => memory.killProcess(child.pid)}
														>
															<MatIcon name="close" size={12} />
														</button>
													</box>
												</box>
											{/each}
										</box>
									</revealer>
								{/if}
							</box>
						{/each}

						{#if displayRows.length === 0}
							<box orientation="vertical" spacing={6} halign="center" valign="center" margin={36}>
								<MatIcon
									name={searchQuery ? 'search_off' : 'hourglass_top'}
									size={22}
									class="dms-muted"
								/>
								<label class="dms-pop-sub">
									{searchQuery ? `No processes match "${searchQuery}"` : 'Sampling processes…'}
								</label>
							</box>
						{/if}
					</box>
				</scrolledwindow>
			</box>
		</box>
	</popover>
</menubutton>
