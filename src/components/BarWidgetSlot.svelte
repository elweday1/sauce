<script lang="ts">
	import {
		barLayout,
		type BarSection,
		type BarWidgetId
	} from '../services/bar-layout.svelte.ts';
	import { shellConfig } from '../services/config.svelte.ts';
	import { ContextMenu, MatIcon, ShellBoundary, type ContextMenuApi, type ContextMenuItem } from '../shell/index.js';

	import LauncherButton from './LauncherButton.svelte';
	import WorkspaceDock from './WorkspaceDock.svelte';
	import MediaPill from './MediaPill.svelte';
	import ClockPill from './ClockPill.svelte';
	import PrayerPill from './PrayerPill.svelte';
	import WeatherPill from './WeatherPill.svelte';
	import SystemTrayPill from './SystemTrayPill.svelte';
	import KeyboardLayoutPill from './KeyboardLayoutPill.svelte';
	import MemUsagePill from './MemUsagePill.svelte';
	import NotificationPill from './NotificationPill.svelte';
	import BatteryPill from './BatteryPill.svelte';
	import ControlCenterPill from './ControlCenterPill.svelte';
	import PrivacyIndicator from './PrivacyIndicator.svelte';
	import RecordingPill from './RecordingPill.svelte';

	let {
		id,
		section,
		index,
		sectionLength,
		monitorConnector = null,
		multiMonitor = false,
		autoOpenCc = false
	}: {
		id: BarWidgetId;
		section: BarSection;
		index: number;
		sectionLength: number;
		monitorConnector?: string | null;
		multiMonitor?: boolean;
		autoOpenCc?: boolean;
	} = $props();

	const meta = $derived(barLayout.getMeta(id));
	let editMenu: ContextMenuApi | null = null;

	const editMenuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: meta.label, section: true },
		{
			id: 'left',
			label: 'Move Left',
			icon: 'arrow_back',
			disabled: index <= 0,
			action: () => barLayout.moveStep(id, -1)
		},
		{
			id: 'right',
			label: 'Move Right',
			icon: 'arrow_forward',
			disabled: index >= sectionLength - 1,
			action: () => barLayout.moveStep(id, 1)
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'sec-start',
			label: 'Move to Left Section',
			icon: 'align_horizontal_left',
			checked: section === 'start',
			action: () => barLayout.moveToSection(id, 'start')
		},
		{
			id: 'sec-center',
			label: 'Move to Center Section',
			icon: 'align_horizontal_center',
			checked: section === 'center',
			action: () => barLayout.moveToSection(id, 'center')
		},
		{
			id: 'sec-end',
			label: 'Move to Right Section',
			icon: 'align_horizontal_right',
			checked: section === 'end',
			action: () => barLayout.moveToSection(id, 'end')
		},
		{ id: 'sep2', label: '', separator: true },
		{
			id: 'hide',
			label: 'Hide Pill',
			icon: 'visibility_off',
			danger: true,
			action: () => barLayout.hideWidget(id)
		}
	]);
</script>

{#snippet renderWidget()}
	<ShellBoundary name={meta.label}>
		{#if id === 'launcher'}
			<LauncherButton />
		{:else if id === 'workspaces'}
			<WorkspaceDock output={multiMonitor ? monitorConnector : null} />
		{:else if id === 'media'}
			<MediaPill />
		{:else if id === 'clock'}
			<ClockPill />
		{:else if id === 'recording'}
			<RecordingPill />
		{:else if id === 'prayer'}
			<PrayerPill />
		{:else if id === 'weather'}
			<WeatherPill />
		{:else if id === 'tray'}
			<SystemTrayPill />
		{:else if id === 'keyboardLayout'}
			<KeyboardLayoutPill />
		{:else if id === 'memory'}
			<MemUsagePill
				showInGb={shellConfig.current.memory.mode === 'bytes'}
				showSwap={shellConfig.current.memory.showSwap}
			/>
		{:else if id === 'notifications'}
			<NotificationPill />
		{:else if id === 'battery'}
			<BatteryPill />
		{:else if id === 'controlCenter'}
			<ControlCenterPill autoOpen={autoOpenCc} />
		{:else if id === 'privacy'}
			<PrivacyIndicator />
		{/if}
	</ShellBoundary>
{/snippet}

{#if barLayout.editMode}
	<box
		class="bar-edit-slot"
		spacing={2}
		valign="center"
		onrightclick={() => editMenu?.open()}
	>
		<ContextMenu items={editMenuItems} onbind={(api) => (editMenu = api)} />
		<button
			class="bar-edit-nudge"
			disabled={index <= 0}
			tooltip="Move {meta.label} left"
			onclick={() => barLayout.moveStep(id, -1)}
		>
			<MatIcon name="chevron_left" size={13} />
		</button>
		<box can-target={false} valign="center">
			{@render renderWidget()}
		</box>
		<button
			class="bar-edit-nudge"
			disabled={index >= sectionLength - 1}
			tooltip="Move {meta.label} right"
			onclick={() => barLayout.moveStep(id, 1)}
		>
			<MatIcon name="chevron_right" size={13} />
		</button>
		<button
			class="bar-edit-nudge"
			tooltip="{meta.label} options (move section / hide)"
			onclick={() => editMenu?.open()}
		>
			<MatIcon name="more_vert" size={13} />
		</button>
	</box>
{:else}
	{@render renderWidget()}
{/if}
