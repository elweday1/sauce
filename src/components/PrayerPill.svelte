<script lang="ts">
	import { animatePopover, copyToClipboard, setup } from 'svelte-gjs';
	import {
		ActionRow,
		ContextMenu,
		MatIcon,
		PopoverHeader,
		shouldAutoOpen,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import { prayer, type PrayerEntry } from '../services/prayer.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';

	let pillCtx: ContextMenuApi | null = null;
	const p = $derived(prayer.current);
	const elapsedPct = $derived(Math.round(Math.max(0, Math.min(1, p.progressFraction)) * 100));

	function copyFullSchedule() {
		const lines = p.entries.map((e) => `${e.label}: ${e.timeFormatted}`);
		copyToClipboard(`${p.dateHijri || p.dateGreg}\n${lines.join('\n')}`);
	}

	const pillCtxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Prayer Times', section: true },
		{
			id: 'fmt',
			label: p.use12H ? 'Switch to 24-Hour Format' : 'Switch to 12-Hour Format',
			icon: 'schedule',
			action: () => prayer.toggle12H()
		},
		{
			id: 'icon-only',
			label: 'Compact Icon-Only Pill',
			icon: 'visibility',
			checked: p.iconOnly,
			action: () => prayer.toggleIconOnly()
		},
		{
			id: 'refresh',
			label: 'Refresh Schedule',
			icon: 'refresh',
			disabled: prayer.refreshing,
			action: () => prayer.refresh()
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'copy-next',
			label: p.available ? `Copy Next (${p.nextName} ${p.nextTimeFormatted})` : 'Copy Next Prayer',
			icon: 'content_copy',
			disabled: !p.available,
			action: () => copyToClipboard(`${p.nextName} at ${p.nextTimeFormatted} (in ${p.countdownText})`)
		},
		{
			id: 'copy-all',
			label: "Copy Today's Schedule",
			icon: 'list_alt',
			disabled: !p.available,
			action: copyFullSchedule
		}
	]);

	function entryMenuItems(entry: PrayerEntry): ContextMenuItem[] {
		return [
			{
				id: 'copy',
				label: `Copy ${entry.label} (${entry.timeFormatted})`,
				icon: 'content_copy',
				action: () => copyToClipboard(`${entry.label}: ${entry.timeFormatted}`)
			},
			{
				id: 'copy-all',
				label: "Copy Today's Schedule",
				icon: 'list_alt',
				action: copyFullSchedule
			}
		];
	}

	const autoOpen = shouldAutoOpen('prayer');
	const attachAuto = setup((w: any) => {
		const unregister = popouts.register('prayer', {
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
	class:accent={p.isUrgent}
	tooltip={p.available
		? `${p.nextName} at ${p.nextTimeFormatted} (${p.barName} ${p.barDeltaText}) · Right-click: Options`
		: 'Prayer Times (Right-click: Options)'}
	onrightclick={() => pillCtx?.open()}
>
	<ContextMenu items={pillCtxItems} onbind={(api) => (pillCtx = api)} />
	<box spacing={5} valign="center">
		<MatIcon name={p.currIconName} size={15} class="dms-primary-icon" />
		{#if !p.iconOnly}
			{#if p.available}
				<label class="dms-num" class:dms-accent-text={p.isUrgent}>{p.barName} {p.barDeltaText}</label>
			{:else}
				<label class="dms-muted">Loading…</label>
			{/if}
		{/if}
	</box>

	<popover
		{@attach animatePopover()}
		{@attach attachAuto}
		autohide={!autoOpen}
		class="dms-popover"
		position="bottom" has-arrow={false}
		onmap={() => prayer.setPopoverOpen(true)}
		onclosed={() => prayer.setPopoverOpen(false)}
	>
		<box orientation="vertical" spacing={10} width-request={316}>
			<PopoverHeader title={p.dateHijri || 'Prayer Times'} subtitle={p.dateGreg}>
				{#snippet actions()}
					<button
						class="dms-chip sm"
						tooltip="Toggle 12H / 24H format"
						onclick={() => prayer.toggle12H()}
					>
						{p.use12H ? '12H' : '24H'}
					</button>
					<button
						class="dms-icon-btn sm"
						disabled={prayer.refreshing}
						tooltip="Refresh schedule from Aladhan API"
						onclick={() => prayer.refresh()}
					>
						<MatIcon name="refresh" size={16} class={prayer.refreshing ? 'dms-spin' : ''} />
					</button>
				{/snippet}
			</PopoverHeader>

			{#if p.available}
				<box class="dms-card accent" orientation="vertical" spacing={6} halign="fill">
					<centerbox>
						<label type="start" class="dms-pop-sub">{p.nextName} in</label>
						<label type="end" class="dms-badge accent dms-num">at {p.nextTimeFormatted}</label>
					</centerbox>
					<centerbox>
						<label type="start" xalign={0} class="dms-big-countdown dms-num">{p.countdownText}</label>
						<label type="end" valign="end" class="dms-pop-sub dms-num">{elapsedPct}%</label>
					</centerbox>
					<progressbar class="dms-progress" fraction={p.progressFraction} />
				</box>

				<box class="dms-card compact" orientation="vertical" spacing={2}>
					{#each p.entries as entry (entry.label)}
						<ActionRow
							showMenuButton={false}
							selected={entry.isNext}
							rowClass={entry.isNext ? 'next' : entry.isCurrent ? 'current' : ''}
							tooltip="Click to copy · Right-click for options"
							menuItems={entryMenuItems(entry)}
							onclick={() => copyToClipboard(`${entry.label}: ${entry.timeFormatted}`)}
						>
							<centerbox>
								<box type="start" spacing={9} valign="center">
									<MatIcon
										name={entry.iconName}
										size={16}
										filled={entry.isNext}
										class={entry.isNext ? 'dms-primary-icon' : entry.isCurrent ? '' : 'dms-muted'}
									/>
									<label>{entry.label}</label>
								</box>
								<box type="end" spacing={6} valign="center">
									{#if entry.isNext}
										<label class="dms-badge accent">Next</label>
									{/if}
									<label class="dms-num" class:dms-muted={!entry.isNext && !entry.isCurrent}>{entry.timeFormatted}</label>
								</box>
							</centerbox>
						</ActionRow>
					{/each}
				</box>
			{:else}
				<box class="dms-card" orientation="vertical" spacing={6} halign="center" margin={16}>
					<MatIcon name="schedule" size={24} class="dms-muted" />
					<label class="dms-muted">No cached prayer schedule · Click refresh</label>
				</box>
			{/if}
		</box>
	</popover>
</menubutton>
