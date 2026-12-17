<script lang="ts">
	import type { ModuleContext } from '#host';
	import { MatIcon, MiniMetricChart } from '#ui';
	import { onFrame } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { getDevHudProfiler } from './index.ts';
	import type { DevHudProfiler } from './profiler.svelte.ts';

	let {
		profiler: profilerProp
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		profiler?: DevHudProfiler | null;
	} = $props();

	const profiler = $derived<DevHudProfiler | null>(profilerProp ?? getDevHudProfiler());

	let winWidget = $state<any>(null);

	const isOpen = $derived(Boolean(profiler?.open));
	const isPaused = $derived(Boolean(profiler?.paused));
	const stats = $derived(
		profiler?.frameStats ?? { fps: 0, avgMs: 0, p95Ms: 0, maxMs: 0, jankCount: 0 }
	);
	const chartValues = $derived([...(profiler?.frameTimesMs ?? [])]);
	const topTopics = $derived(profiler?.topTopics ?? []);

	const idleBadgeLabel = $derived.by(() => {
		if (isPaused) return 'Paused';
		if (profiler?.idleHealthy) return '0 Hz Idle';
		if (stats.jankCount > 0 || stats.p95Ms > 20) return 'Frame Jank';
		return 'Active';
	});

	const idleBadgeClass = $derived.by(() => {
		if (isPaused) return 'warn';
		if (profiler?.idleHealthy) return 'good';
		if (stats.jankCount > 0 || stats.p95Ms > 20) return 'danger';
		return 'warn';
	});

	const attachWindow = setup((widget: any) => {
		winWidget = widget;
		return () => {
			if (winWidget === widget) winWidget = null;
		};
	});

	$effect(() => {
		const w = winWidget;
		const p = profiler;
		if (!w || !p || !p.open || p.paused) return;

		let prevElapsedSec: number | null = null;
		const stop = onFrame(w, (dtSec, elapsedSec) => {
			if (!p.open || p.paused) return false;
			const rawDtMs =
				prevElapsedSec === null ? dtSec * 1000 : (elapsedSec - prevElapsedSec) * 1000;
			prevElapsedSec = elapsedSec;
			p.recordFrame(rawDtMs);
			return true;
		});

		return () => {
			stop();
		};
	});
</script>

{#if isOpen && profiler}
	<window
		{@attach attachWindow}
		class="devhud-window"
		namespace="shell-dev-hud"
		layer="overlay"
		anchor="top right"
		exclusivity="ignore"
		keymode="none"
		decorated={false}
		visible={true}
		margin-top={48}
		margin-right={14}
		accessible-role="region"
		aria-label="Live Frame-Budget and Idle Profiler HUD"
	>
		<box class="devhud-panel" orientation="vertical" spacing={8} width-request={320}>
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="speed" size={16} />
					<label class="shell-card-title" xalign={0}>Dev Profiler</label>
					<label class={`devhud-badge ${idleBadgeClass}`}>{idleBadgeLabel}</label>
				</box>

				<box type="end" spacing={4} valign="center">
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label={isPaused ? 'Resume profiling' : 'Pause profiling'}
						tooltip={isPaused ? 'Resume profiling' : 'Pause profiling'}
						onclick={() => profiler.setPaused(!isPaused)}
					>
						<MatIcon name={isPaused ? 'play_arrow' : 'pause'} size={14} />
					</button>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Reset profiler counters"
						tooltip="Reset counters"
						onclick={() => profiler.reset()}
					>
						<MatIcon name="refresh" size={14} />
					</button>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Close Dev Profiler HUD"
						tooltip="Close HUD"
						onclick={() => profiler.hide()}
					>
						<MatIcon name="close" size={14} />
					</button>
				</box>
			</centerbox>

			<box spacing={6} homogeneous hexpand>
				<box class="devhud-metric-card" orientation="vertical" spacing={1}>
					<label class="devhud-metric-val shell-num" xalign={0}>{stats.fps}</label>
					<label class="devhud-metric-lbl" xalign={0}>FPS</label>
				</box>
				<box class="devhud-metric-card" orientation="vertical" spacing={1}>
					<label class="devhud-metric-val shell-num" xalign={0}>{stats.p95Ms}ms</label>
					<label class="devhud-metric-lbl" xalign={0}>P95 ({stats.jankCount} jank)</label>
				</box>
				<box class="devhud-metric-card" orientation="vertical" spacing={1}>
					<label class="devhud-metric-val shell-num" xalign={0}>{profiler.rssMb}M</label>
					<label class="devhud-metric-lbl" xalign={0}>CPU {profiler.cpuPct}%</label>
				</box>
			</box>

			<box class="devhud-chart-wrap" orientation="vertical" spacing={4} hexpand>
				<label class="shell-pop-sub shell-num" xalign={0}>
					Frame Budget · avg {stats.avgMs}ms · max {stats.maxMs}ms
				</label>
				<MiniMetricChart
					values={chartValues}
					maximum={40}
					height={34}
					label="Live GTK4 frame interval in milliseconds"
				/>
			</box>

			<box orientation="vertical" spacing={4} hexpand>
				<centerbox hexpand>
					<label type="start" class="shell-section-label" xalign={0}>EVENT BUS</label>
					<label type="end" class="shell-pop-sub shell-num">{profiler.eventsPerSec}/s</label>
				</centerbox>

				{#if topTopics.length === 0}
					<label class="shell-pop-sub" xalign={0}>0 events/s · idle</label>
				{:else}
					{#each topTopics.slice(0, 4) as row (row.topic)}
						<centerbox class="devhud-topic-row" hexpand>
							<label
								type="start"
								class="shell-pop-sub"
								xalign={0}
								ellipsize="end"
								max-width-chars={24}
							>
								{row.topic}
							</label>
							<label type="end" class="shell-pop-sub shell-num">
								{row.perSec}/s ({row.count})
							</label>
						</centerbox>
					{/each}
				{/if}
			</box>
		</box>
	</window>
{/if}
