<script lang="ts">
	import type { FocusModeId, NotificationsContract } from './deps.types.ts';
	import { announce, rovingTabIndex } from '#ui/a11y';
	import { poll, setup } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import { MatIcon, PopoverHeader } from '#ui';
	import {
		applyFocusMode,
		FOCUS_DURATION_PRESETS,
		FOCUS_MODES,
		formatFocusRemaining,
		getFocusModeContext,
		getFocusModeDef,
		type FocusDurationPresetId,
		type FocusModeModuleConfig
	} from './index.ts';

	let {
		presentation = 'subpage',
		onBack,
		onback,
		ctx,
		notifications: notificationsProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<FocusModeModuleConfig>;
		notifications?: NotificationsContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getFocusModeContext());
	const notifications = $derived(
		notificationsProp ?? resolvedCtx?.useOptional<NotificationsContract>('notifications') ?? null
	);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const effectiveMode = $derived<FocusModeId>(
		notifications
			? notifications.focusMode !== 'none'
				? notifications.focusMode
				: notifications.dnd
					? 'dnd'
					: 'none'
			: 'none'
	);
	const isActive = $derived(effectiveMode !== 'none');
	const activeDef = $derived(getFocusModeDef(effectiveMode));

	const clockTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => !isActive || !notifications?.dndUntilMs || notifications.dndUntilMs <= Date.now()
	});
	const remainingText = $derived(
		isActive && notifications?.dndUntilMs
			? formatFocusRemaining(notifications.dndUntilMs, clockTick.current)
			: ''
	);

	let selectedDuration = $state<FocusDurationPresetId>('indefinite');
	let durationTouched = $state(false);
	let busy = $state(false);
	let panelWidget: any = null;

	const displayedDuration = $derived<FocusDurationPresetId | null>(
		isActive && notifications?.dndUntilMs && !durationTouched ? null : selectedDuration
	);

	async function selectMode(mode: FocusModeId) {
		if (!notifications || busy) return;
		busy = true;
		try {
			await applyFocusMode(notifications, mode, selectedDuration, resolvedCtx);
			if (mode === 'none') {
				durationTouched = false;
			}
			const def = getFocusModeDef(mode);
			const durLabel =
				mode !== 'none' && selectedDuration !== 'indefinite'
					? ` (${FOCUS_DURATION_PRESETS.find((p) => p.id === selectedDuration)?.label ?? selectedDuration})`
					: '';
			announce(
				panelWidget,
				mode === 'none' ? 'Focus mode turned off' : `Focus mode set to ${def.label}${durLabel}`,
				'medium'
			);
		} catch {
			announce(panelWidget, 'Could not update focus mode', 'high');
		} finally {
			busy = false;
		}
	}

	async function selectDuration(presetId: FocusDurationPresetId) {
		if (busy) return;
		selectedDuration = presetId;
		durationTouched = true;
		if (!notifications || !isActive) return;
		busy = true;
		try {
			await applyFocusMode(notifications, effectiveMode, presetId, resolvedCtx);
			const preset = FOCUS_DURATION_PRESETS.find((p) => p.id === presetId);
			announce(
				panelWidget,
				`${activeDef.label} duration set to ${preset?.label ?? presetId}`,
				'medium'
			);
		} catch {
			announce(panelWidget, 'Could not update focus duration', 'high');
		} finally {
			busy = false;
		}
	}

	async function togglePrivacyMask() {
		if (!notifications?.setPrivacyMask || busy) return;
		busy = true;
		const next = !notifications.privacyMask;
		try {
			await notifications.setPrivacyMask(next);
			const actual = notifications.privacyMask;
			if (!next && actual && activeDef.masksContent) {
				announce(
					panelWidget,
					`Notification content masking stays on during ${activeDef.label} mode`,
					'medium'
				);
			} else {
				announce(
					panelWidget,
					`Notification content masking ${actual ? 'enabled' : 'disabled'}`,
					'medium'
				);
			}
		} catch {
			announce(panelWidget, 'Could not update notification privacy masking', 'high');
		} finally {
			busy = false;
		}
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="fm-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 332 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage' || presentation === 'standalone'}
	accessible-role="region"
	aria-label="Focus Modes and timed Do Not Disturb presets"
>
	<PopoverHeader
		title="Focus Modes"
		subtitle={!notifications
			? 'Notifications service unavailable'
			: isActive
				? `${activeDef.label}${remainingText ? ` · ${remainingText}` : ' · Active'}`
				: 'Choose a focus profile'}
		icon={notifications ? activeDef.icon : 'notifications_off'}
		{showBack}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if notifications && isActive}
				<button
					class="shell-chip sm on"
					disabled={busy}
					focusable
					aria-label="Turn off Focus Mode"
					tooltip="Turn off Focus Mode"
					onclick={() => void selectMode('none')}
				>
					Turn Off
				</button>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if !notifications}
		<box
			class="shell-card compact fm-empty"
			orientation="vertical"
			spacing={6}
			halign="center"
			valign="center"
		>
			<MatIcon name="notifications_off" size={24} class="shell-muted" />
			<label class="fm-empty-title" xalign={0.5}>Notifications Unavailable</label>
			<label class="shell-pop-sub" xalign={0.5} wrap max-width-chars={32}>
				Enable the notifications service to manage Focus Modes and Do Not Disturb timers.
			</label>
		</box>
	{:else}
		<!-- Timed Duration Presets -->
		<box class="shell-card compact" orientation="vertical" spacing={6}>
			<label xalign={0} class="shell-section-label">DURATION</label>
			<box
				spacing={4}
				accessible-role="radio-group"
				aria-label="Focus mode duration presets"
				{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
			>
				{#each FOCUS_DURATION_PRESETS as preset (preset.id)}
					{@const selected = displayedDuration === preset.id}
					<button
						class="shell-chip sm fm-dur-btn"
						class:on={selected}
						hexpand
						disabled={busy}
						focusable
						role="radio"
						aria-checked={selected}
						aria-label={preset.label}
						tooltip={preset.label}
						onclick={() => void selectDuration(preset.id)}
					>
						{preset.shortLabel}
					</button>
				{/each}
			</box>
		</box>

		<!-- Named Focus Modes List -->
		<scrolledwindow
			vexpand={presentation === 'tab' || presentation === 'standalone'}
			max-content-height={presentation === 'popover' || presentation === 'subpage' ? 276 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box class="shell-card compact" orientation="vertical" spacing={4} valign="start">
				{#each FOCUS_MODES as mode (mode.id)}
					{@const selected = effectiveMode === mode.id}
					<button
						class="shell-list-btn fm-mode-row"
						class:selected
						disabled={busy}
						focusable
						aria-pressed={selected}
						aria-label={`${mode.label}, ${mode.description}${selected ? ', currently active' : ''}`}
						onclick={() => void selectMode(mode.id)}
					>
						<box hexpand spacing={10} valign="center">
							<box
								class="fm-mode-icon"
								class:on={selected}
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon
									name={mode.icon}
									size={16}
									filled={selected}
									center
									class={selected ? 'shell-primary-icon' : 'shell-muted'}
								/>
							</box>
							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label xalign={0} class="fm-mode-title">{mode.label}</label>
								<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={30}>
									{mode.description}
								</label>
							</box>
							{#if selected}
								<label class="shell-badge accent">Active</label>
							{/if}
						</box>
					</button>
				{/each}

				{#if notifications.setPrivacyMask}
					<separator margin-y={4} />
					<button
						class="shell-list-btn fm-mode-row"
						class:selected={notifications.privacyMask}
						disabled={busy}
						focusable
						aria-pressed={notifications.privacyMask}
						aria-label={`Hide notification bodies, currently ${notifications.privacyMask ? 'on' : 'off'}`}
						tooltip={activeDef.masksContent
							? `Automatically enabled during ${activeDef.label} mode`
							: 'Mask sensitive notification previews'}
						onclick={() => void togglePrivacyMask()}
					>
						<box hexpand spacing={10} valign="center">
							<box
								class="fm-mode-icon"
								class:on={notifications.privacyMask}
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon
									name="visibility_off"
									size={16}
									filled={notifications.privacyMask}
									center
									class={notifications.privacyMask ? 'shell-primary-icon' : 'shell-muted'}
								/>
							</box>
							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label xalign={0} class="fm-mode-title">Hide Notification Bodies</label>
								<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={30}>
									Mask sensitive previews while presenting
								</label>
							</box>
							<label class="shell-badge" class:accent={notifications.privacyMask}>
								{notifications.privacyMask ? 'ON' : 'OFF'}
							</label>
						</box>
					</button>
				{/if}
			</box>
		</scrolledwindow>
	{/if}
</box>
