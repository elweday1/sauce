<script lang="ts">
	import type { FocusModeId, NotificationsContract } from '#modules/notifications-daemon/types';
	import { announce, rovingTabIndex, setup } from '#gtk';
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
	const remainingText = $derived(formatFocusRemaining(notifications?.dndUntilMs));

	let selectedDuration = $state<FocusDurationPresetId>('indefinite');
	let busy = $state(false);
	let panelWidget: any = null;

	async function selectMode(mode: FocusModeId) {
		if (!notifications || busy) return;
		busy = true;
		try {
			await applyFocusMode(notifications, mode, selectedDuration, resolvedCtx);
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
		} finally {
			busy = false;
		}
	}

	async function selectDuration(presetId: FocusDurationPresetId) {
		selectedDuration = presetId;
		if (notifications && isActive) {
			await applyFocusMode(notifications, effectiveMode, presetId, resolvedCtx);
			const preset = FOCUS_DURATION_PRESETS.find((p) => p.id === presetId);
			announce(
				panelWidget,
				`${activeDef.label} duration set to ${preset?.label ?? presetId}`,
				'medium'
			);
		}
	}

	async function togglePrivacyMask() {
		if (!notifications?.setPrivacyMask) return;
		const next = !notifications.privacyMask;
		await notifications.setPrivacyMask(next);
		announce(
			panelWidget,
			`Notification content masking ${next ? 'enabled' : 'disabled'}`,
			'medium'
		);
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
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 332 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Focus Modes and timed Do Not Disturb presets"
>
	<PopoverHeader
		title="Focus Modes"
		subtitle={isActive
			? `${activeDef.label}${remainingText ? ` · ${remainingText}` : ' · Active'}`
			: 'Choose a focus profile'}
		icon={activeDef.icon}
		{showBack}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if isActive}
				<button
					class="shell-chip sm on"
					disabled={busy}
					focusable
					aria-label="Turn off Focus Mode"
					onclick={() => void selectMode('none')}
				>
					Turn Off
				</button>
			{/if}
		{/snippet}
	</PopoverHeader>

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
				{@const selected = selectedDuration === preset.id}
				<button
					class="shell-chip sm fm-dur-btn"
					class:on={selected}
					hexpand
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
		vexpand={presentation === 'tab'}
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

			{#if notifications?.setPrivacyMask}
				<separator margin-y={4} />
				<button
					class="shell-list-btn fm-mode-row"
					class:selected={notifications.privacyMask}
					focusable
					aria-pressed={notifications.privacyMask}
					aria-label={`Mask notification content, currently ${notifications.privacyMask ? 'on' : 'off'}`}
					onclick={() => void togglePrivacyMask()}
				>
					<box hexpand spacing={10} valign="center">
						<MatIcon
							name="visibility_off"
							size={16}
							class={notifications.privacyMask ? 'shell-primary-icon' : 'shell-muted'}
						/>
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="fm-mode-title">Hide Notification Bodies</label>
							<label xalign={0} class="shell-pop-sub">Mask sensitive previews while presenting</label>
						</box>
						<label class="shell-badge" class:accent={notifications.privacyMask}>
							{notifications.privacyMask ? 'ON' : 'OFF'}
						</label>
					</box>
				</button>
			{/if}
		</box>
	</scrolledwindow>
</box>
