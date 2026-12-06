<script lang="ts">
	/**
	 * Uniform Prayer Times Bar Pill (`src/modules/applets/prayer/PrayerPill.svelte`).
	 *
	 * - Semantic `<button>` pill with prayer icon, countdown/post-adhan text,
	 *   non-color-only urgency indicator, and lazy `ContextMenu` + touch `longPress`.
	 */
	import { untrack } from 'svelte';
	import type { LocationContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup, type UiElementLike } from '#ui/surface';
	import type { ModuleContext, ServiceKey } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getPrayerContext, type PrayerConfig } from './index.ts';
	import { getPrayerStore } from './prayer-store.svelte.ts';
	import PrayerPanel from './PrayerPanel.svelte';

	let {
		ctx,
		host,
		config,
		active = false,
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<PrayerConfig> | null;
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<PrayerConfig>;
		active?: boolean;
		onOpenPanel?: () => boolean | void;
		onTogglePanel?: () => boolean | void;
	} = $props();

	let cfgRev = $state(0);
	const resolvedCtx = $derived(ctx ?? getPrayerContext());
	const location = $derived<LocationContract | undefined>(
		resolvedCtx?.useOptional<LocationContract>('location') ??
			host?.registry?.useOptional<LocationContract>('location')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ??
			host?.registry?.useOptional<SessionContract>('session')
	);
	const prayer = getPrayerStore();

	type PopoverWidgetLike = UiElementLike & { popup?: () => void; popdown?: () => void };

	let popOpen = $state(false);
	let pillWidget: UiElementLike | null = null;
	let popoverWidget: PopoverWidgetLike | null = null;
	let ctxMenu: ContextMenuApi | null = null;

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('host:setting-changed', (ev: { moduleId?: string }) => {
			if (ev?.moduleId === 'prayer' || ev?.moduleId === 'applets/prayer' || ev?.moduleId === c.id) {
				cfgRev += 1;
			}
		});
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('surface:close-all', () => {
			closePopover();
			ctxMenu?.close();
		});
	});

	$effect(() => {
		void cfgRev;
		const merged = { ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
		const c = resolvedCtx;
		const h = host;
		untrack(() => {
			prayer.start({
				config: merged,
				getLocation: () =>
					c?.useOptional<LocationContract>('location') ?? h?.registry?.useOptional<LocationContract>('location'),
				getSession: () =>
					c?.useOptional<SessionContract>('session') ?? h?.registry?.useOptional<SessionContract>('session')
			});
		});
	});

	$effect(() => {
		if (location?.lat != null && location?.lon != null) {
			untrack(() => prayer.syncLocation());
		}
	});

	$effect(() => {
		const paused = Boolean(session?.locked || session?.dpmsOff);
		untrack(() => {
			prayer.setPaused(paused);
		});
	});

	const p = $derived(prayer.current);
	const isExpanded = $derived(Boolean(active || popOpen));

	function copyTodaySchedule() {
		const lines = p.entries.map((e) => `${e.label}: ${e.timeFormatted}`);
		clipboard.writeText(`${p.dateHijri || p.dateGreg}\n${lines.join('\n')}`);
		if (pillWidget) announce(pillWidget, "Copied today's prayer schedule", 'medium');
	}

	const fallbackLabel = $derived.by(() => {
		if (prayer.status === 'loading') return '…';
		if (prayer.status === 'unconfigured') return 'Set loc';
		if (prayer.status === 'error') return 'Retry';
		return 'Prayer';
	});

	const ariaLabel = $derived.by(() => {
		if (!p.available) {
			return `Prayer times unavailable${prayer.errorMessage ? `: ${prayer.errorMessage}` : ''}`;
		}
		const timingSummary = p.isElapsed
			? `${p.currName} (${p.barDeltaText} since adhan), next ${p.nextName} at ${p.nextTimeFormatted}`
			: `${p.nextName} at ${p.nextTimeFormatted} (in ${p.countdownText})`;
		return `Prayer times: ${timingSummary}${p.isUrgent ? ', approaching soon' : ''}`;
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
		{ id: 'hdr', label: p.dateHijri || 'Prayer Times', section: true },
		{
			id: 'fmt',
			label: p.use12H ? 'Switch to 24-Hour Format' : 'Switch to 12-Hour Format',
			icon: 'schedule',
			action: () => {
				prayer.toggle12H();
				if (pillWidget) {
					announce(
						pillWidget,
						prayer.use12H ? 'Switched prayer times to 12-hour format' : 'Switched prayer times to 24-hour format',
						'low'
					);
				}
			}
		},
		{
			id: 'icon-only',
			label: 'Compact Icon-Only Pill',
			icon: 'visibility',
			checked: p.iconOnly,
			action: () => {
				prayer.toggleIconOnly();
				if (pillWidget) {
					announce(
						pillWidget,
						prayer.iconOnly ? 'Compact icon-only prayer pill enabled' : 'Compact icon-only prayer pill disabled',
						'low'
					);
				}
			}
		},
		{
			id: 'refresh',
			label: prayer.refreshing ? 'Refreshing…' : 'Refresh 7-Day Schedule',
			icon: 'refresh',
			disabled: prayer.refreshing,
			action: () => void prayer.refresh(true)
		},
		...(p.available
			? [
					{ id: 'sep1', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'copy-next',
						label: `Copy Next (${p.nextName} ${p.nextTimeFormatted})`,
						icon: 'content_copy',
						action: () => {
							const text = `${p.nextName} at ${p.nextTimeFormatted} (in ${p.countdownText})`;
							clipboard.writeText(text);
							if (pillWidget) announce(pillWidget, `Copied ${text}`, 'medium');
						}
					} satisfies ContextMenuItem,
					{
						id: 'copy-all',
						label: "Copy Today's Schedule",
						icon: 'list_alt',
						action: copyTodaySchedule
					} satisfies ContextMenuItem
				]
			: [])
	]);

	function handleClick() {
		const delegateToggle = onTogglePanel ?? onOpenPanel;
		if (delegateToggle) {
			const handled = delegateToggle();
			if (handled !== false) return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup<PopoverWidgetLike>((widget) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

<button
	class="shell-pill prayer-pill"
	class:icon-only={p.iconOnly}
	class:accent={p.isUrgent}
	class:warn={!p.available && (prayer.status === 'error' || prayer.status === 'unconfigured')}
	class:active={isExpanded}
	valign="center"
	focusable
	aria-label={ariaLabel}
	aria-expanded={isExpanded}
	aria-haspopup={true}
	tooltip={isExpanded ? undefined : ariaLabel}
	{@attach setup((w) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	})}
	{@attach contextMenuTrigger(() => ctxMenu)}
	onclick={handleClick}
>
	<ContextMenu label="Prayer times options" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

	{#if popOpen}
		<popover
			{@attach animatePopover()}
			{@attach attachPopover}
			autohide={true}
			class="shell-popover"
			position="bottom"
			has-arrow={false}
			onclosed={() => (popOpen = false)}
		>
			<PrayerPanel
				ctx={resolvedCtx}
				{host}
				{config}
				presentation="popover"
				onClose={closePopover}
			/>
		</popover>
	{/if}

	<box spacing={5} valign="center">
		<MatIcon
			name={p.currIconName}
			size={15}
			class={!p.available && prayer.status !== 'loading' ? 'shell-warn-icon' : 'shell-primary-icon'}
		/>
		{#if !p.iconOnly}
			{#if p.available}
				<label class="shell-num prayer-pill-lbl" class:shell-accent-text={p.isUrgent}>
					{p.barName} {p.barDeltaText}
				</label>
			{:else}
				<label class="shell-muted prayer-pill-lbl">{fallbackLabel}</label>
			{/if}
		{/if}
		{#if p.isUrgent}
			<MatIcon name="notifications_active" size={12} class="shell-primary-icon" />
		{/if}
	</box>
</button>
