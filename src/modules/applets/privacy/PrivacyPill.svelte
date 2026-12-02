<script lang="ts">
	import type { AudioContract } from '#modules/pipewire/types';
	import type { CompositorContract } from '#modules/niri/types';
	import type { LocationContract } from '#modules/geoclue/types';
	import { animatePopover, announce, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getPrivacyContext, type PrivacyModuleConfig } from './index.ts';
	import PrivacyPanel from './PrivacyPanel.svelte';

	let {
		ctx,
		active = false,
		onOpenPanel,
		onTogglePanel,
		audio: audioProp,
		compositor: compositorProp,
		location: locationProp
	}: {
		ctx?: ModuleContext<PrivacyModuleConfig> | null;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		location?: LocationContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrivacyContext());
	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const compositor = $derived(compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null);
	const location = $derived(locationProp ?? resolvedCtx?.useOptional<LocationContract>('location') ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

	const privacy = $derived(
		audio?.privacy ?? {
			micActive: false,
			cameraActive: false,
			cameraBlocked: false,
			cameraCanBlock: false,
			cameraCanKill: false,
			screenShareActive: false,
			screenBlocked: false,
			screenCanBlock: false,
			apps: []
		}
	);
	const allCasts = $derived(compositor?.screencast?.casts ?? []);
	const activeCasts = $derived(
		allCasts.filter((c) => c.isActive || c.isDynamicTarget)
	);
	const hasDynamicCast = $derived(allCasts.some((c) => c.isDynamicTarget));
	const micActive = $derived(privacy.micActive);
	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraActive = $derived(privacy.cameraActive || cameraBlocked);
	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenActive = $derived(privacy.screenShareActive || screenBlocked || activeCasts.length > 0);
	const locationBlocked = $derived(Boolean(location?.blocked));
	const locationActive = $derived(Boolean(location?.inUse) || locationBlocked);
	const anyActive = $derived(micActive || cameraActive || screenActive || locationActive);
	const activeCount = $derived(
		(micActive ? 1 : 0) + (cameraActive ? 1 : 0) + (screenActive ? 1 : 0) + (locationActive ? 1 : 0)
	);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	const statusSummary = $derived.by(() => {
		const parts: string[] = [];
		if (micActive) parts.push(audio?.micMuted ? 'Microphone muted' : 'Microphone in use');
		if (cameraActive) parts.push(cameraBlocked ? 'Camera paused' : 'Camera in use');
		if (screenActive) parts.push(screenBlocked ? 'Screen share paused' : 'Screen sharing active');
		if (locationActive) parts.push(locationBlocked ? 'Location paused' : 'Location in use');
		return parts.join(', ');
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [
			{ id: 'hdr', label: 'Privacy Controls', section: true },
			{
				id: 'mic-mute',
				label: audio?.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
				icon: audio?.micMuted ? 'mic' : 'mic_off',
				checked: Boolean(audio?.micMuted),
				action: () => {
					if (!audio) return;
					void audio.toggleMicMute().then(() => {
						announce(pillWidget, audio.micMuted ? 'Microphone muted' : 'Microphone unmuted', 'medium');
					});
				}
			}
		];

		if (audio?.toggleCameraBlock && (privacy.cameraCanBlock || cameraBlocked)) {
			items.push({
				id: 'cam-pause',
				label: cameraBlocked ? 'Resume Camera' : 'Pause Camera',
				icon: cameraBlocked ? 'videocam' : 'videocam_off',
				checked: cameraBlocked,
				action: () => {
					const next = !cameraBlocked;
					void audio.toggleCameraBlock?.().then(() => {
						announce(pillWidget, next ? 'Camera paused' : 'Camera resumed', 'medium');
					});
				}
			});
		}

		if (audio?.killCameraShare && (privacy.cameraCanKill || privacy.cameraCanBlock || cameraBlocked)) {
			items.push({
				id: 'cam-kill',
				label: 'Stop Camera',
				icon: 'videocam_off',
				danger: true,
				action: () => {
					void audio.killCameraShare?.().then(() => {
						announce(pillWidget, 'Camera stopped', 'medium');
					});
				}
			});
		}

		if (locationBlocked && location?.resumeShare) {
			items.push({
				id: 'loc-resume',
				label: 'Resume Location',
				icon: 'location_on',
				action: () => {
					void location.resumeShare?.().then(() => {
						announce(pillWidget, 'Location resumed', 'medium');
					});
				}
			});
		} else if (location?.inUse && location?.killShare) {
			items.push({
				id: 'loc-kill',
				label: 'Stop Location',
				icon: 'location_off',
				danger: true,
				action: () => {
					void location.killShare?.().then(() => {
						announce(pillWidget, 'Location stopped', 'medium');
					});
				}
			});
		}

		if (!hasDynamicCast && audio?.toggleScreenBlock && (privacy.screenCanBlock || screenBlocked)) {
			items.push({
				id: 'scr-pause',
				label: screenBlocked ? 'Resume Screen Share' : 'Pause Screen Share',
				icon: screenBlocked ? 'screen_share' : 'stop_screen_share',
				checked: screenBlocked,
				action: () => {
					const next = !screenBlocked;
					void audio.toggleScreenBlock?.().then(() => {
						announce(pillWidget, next ? 'Screen share paused' : 'Screen share resumed', 'medium');
					});
				}
			});
		}

		if (compositor?.screencast && hasDynamicCast) {
			items.push(
				{ id: 'sep-cast', label: '', separator: true },
				{ id: 'hdr-cast', label: 'Dynamic Cast Target', section: true },
				{
					id: 'cast-win',
					label: 'Cast Focused Window',
					icon: 'cast_connected',
					action: () => {
						void compositor.screencast?.setDynamicCastWindow().then(() => {
							announce(pillWidget, 'Dynamic cast bound to focused window', 'medium');
						});
					}
				},
				{
					id: 'cast-out',
					label: 'Cast Active Display',
					icon: 'desktop_windows',
					action: () => {
						void compositor.screencast?.setDynamicCastOutput().then(() => {
							announce(pillWidget, 'Dynamic cast bound to active display', 'medium');
						});
					}
				},
				{
					id: 'cast-clear',
					label: 'Pause Screen Share',
					icon: 'visibility_off',
					action: () => {
						void compositor.screencast?.clearDynamicCast().then(() => {
							announce(pillWidget, 'Screen share paused', 'medium');
						});
					}
				}
			);
		}

		const stoppableIds = [
			...new Set(
				allCasts
					.map((c) => c.sessionId)
					.filter((id): id is number => typeof id === 'number')
			)
		];
		if (compositor?.screencast?.stopCast && stoppableIds.length > 0) {
			items.push(
				{ id: 'sep-stop', label: '', separator: true },
				{
					id: 'cast-stop',
					label: stoppableIds.length > 1 ? 'Stop All Screen Shares' : 'Stop Screen Share',
					icon: 'stop_screen_share',
					danger: true,
					action: () => {
						void Promise.all(
							stoppableIds.map((id) => compositor.screencast?.stopCast?.(id))
						).then(() => {
							announce(pillWidget, 'Screen share stopped', 'medium');
						});
					}
				}
			);
		}

		return items;
	});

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

{#if anyActive}
	<button
		{@attach attachPill}
		class="shell-pill priv-pill"
		class:icon-only={activeCount === 1}
		class:active={active || popoverOpen}
		valign="center"
		focusable
		aria-label={`Privacy indicators: ${statusSummary}`}
		aria-expanded={active || popoverOpen}
		aria-haspopup={true}
		tooltip={`${statusSummary} (Click: Details · Right-click or long-press: Quick Actions)`}
		onclick={handleClick}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={ctxItems} label="Privacy quick actions" onbind={(api) => (ctxMenu = api)} />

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
				<PrivacyPanel
					presentation="popover"
					ctx={resolvedCtx ?? undefined}
					{audio}
					{compositor}
					{location}
				/>
			</popover>
		{/if}

		<box spacing={5} valign="center" halign="center">
			{#if micActive}
				<box class="priv-dot priv-mic" spacing={3} valign="center">
					<MatIcon
						name={audio?.micMuted ? 'mic_off' : 'mic'}
						size={15}
						filled
						class={audio?.micMuted ? 'shell-muted' : 'priv-mic-icon'}
					/>
				</box>
			{/if}
			{#if cameraActive}
				<box class="priv-dot priv-cam" spacing={3} valign="center">
					<MatIcon
						name={cameraBlocked ? 'videocam_off' : 'videocam'}
						size={15}
						filled={!cameraBlocked}
						class={cameraBlocked ? 'shell-muted' : 'priv-cam-icon'}
					/>
				</box>
			{/if}
			{#if screenActive}
				<box class="priv-dot priv-screen" spacing={3} valign="center">
					<MatIcon
						name={screenBlocked ? 'stop_screen_share' : 'screen_share'}
						size={15}
						filled={!screenBlocked}
						class={screenBlocked ? 'shell-muted' : 'priv-screen-icon'}
					/>
				</box>
			{/if}
			{#if locationActive}
				<box class="priv-dot priv-loc" spacing={3} valign="center">
					<MatIcon
						name={locationBlocked ? 'location_off' : 'location_on'}
						size={15}
						filled={!locationBlocked}
						class={locationBlocked ? 'shell-muted' : 'shell-primary-icon'}
					/>
				</box>
			{/if}
		</box>
	</button>
{/if}
