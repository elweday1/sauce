<script lang="ts">
	import type { AudioContract, AudioPrivacyState, CompositorContract, LocationContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import {
		createWmBusClient,
		getSharedWmBusClient,
		MatIcon,
		StatusPill,
		useCapability,
		type ContextMenuItem,
		type WmBusClient
	} from '#ui';
	import { configRevision, getPrivacyContext, resolveShowAppNamesInTooltip, type PrivacyModuleConfig } from './index.ts';
	import PrivacyPanel from './PrivacyPanel.svelte';

	let {
		ctx,
		config,
		active = false,
		orientation = 'horizontal',
		popoverPosition = 'bottom',
		onOpenPanel,
		onTogglePanel,
		audio: audioProp,
		compositor: compositorProp,
		location: locationProp
	}: {
		ctx?: ModuleContext<PrivacyModuleConfig> | null;
		config?: Partial<PrivacyModuleConfig>;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		popoverPosition?: 'top' | 'bottom' | 'left' | 'right';
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		location?: LocationContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrivacyContext());
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, null, 'audio');
	const compCap = useCapability<CompositorContract>(() => resolvedCtx, null, 'compositor');
	const locCap = useCapability<LocationContract>(() => resolvedCtx, null, 'location');
	const audio = $derived(audioProp ?? audioCap.value ?? null);
	const directCompositor = $derived(compositorProp ?? compCap.value ?? null);
	const location = $derived(locationProp ?? locCap.value ?? null);

	let fallbackWmBus = $state<WmBusClient | null>(null);
	$effect(() => {
		const c = resolvedCtx;
		if (directCompositor || !c) {
			fallbackWmBus = null;
			return;
		}
		if (c.scope) {
			fallbackWmBus = getSharedWmBusClient(c) ?? null;
			return;
		}
		const client = createWmBusClient(c);
		fallbackWmBus = client;
		return () => {
			client.dispose();
			if (fallbackWmBus === client) fallbackWmBus = null;
		};
	});

	const compositor = $derived(directCompositor ?? (fallbackWmBus as unknown as CompositorContract | null));
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const includeApps = $derived.by(() => {
		void configRevision();
		return resolveShowAppNamesInTooltip(config, resolvedCtx?.config);
	});

	const EMPTY_PRIVACY: AudioPrivacyState = {
		micActive: false,
		cameraActive: false,
		cameraBlocked: false,
		cameraCanBlock: false,
		cameraCanKill: false,
		screenShareActive: false,
		screenBlocked: false,
		screenCanBlock: false,
		apps: []
	};
	const privacy = $derived(audio?.privacy ?? EMPTY_PRIVACY);
	const allCasts = $derived(compositor?.screencast?.casts ?? []);
	const dynamicCasts = $derived(allCasts.filter((c) => c.isDynamicTarget));
	const activeCasts = $derived(allCasts.filter((c) => c.isActive || c.isDynamicTarget));
	const hasDynamicCast = $derived(dynamicCasts.length > 0);
	const isDynamicBlank = $derived(hasDynamicCast && dynamicCasts.every((c) => c.kind === 'nothing'));

	const micActive = $derived(privacy.micActive);
	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraActive = $derived(privacy.cameraActive || cameraBlocked);
	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenActive = $derived(privacy.screenShareActive || screenBlocked || activeCasts.length > 0);
	const locationBlocked = $derived(Boolean(location?.blocked));
	const locationActive = $derived(Boolean(location?.inUse) || locationBlocked);
	const activeCount = $derived(
		Number(micActive) + Number(cameraActive) + Number(screenActive) + Number(locationActive)
	);
	const anyActive = $derived(activeCount > 0);

	let pillWidget: any = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if (!anyActive && popoverOpen) popoverOpen = false;
	});

	function formatSensorApps(kind: 'mic' | 'camera' | 'screen'): string {
		if (!includeApps) return '';
		const names = [...new Set(privacy.apps.filter((a) => a.kind === kind).map((a) => a.name).filter(Boolean))];
		return names.length > 0 ? ` (${names.join(', ')})` : '';
	}

	const statusSummary = $derived(
		[
			micActive ? `${audio?.micMuted ? 'Microphone muted' : 'Microphone in use'}${formatSensorApps('mic')}` : '',
			cameraActive ? `${cameraBlocked ? 'Camera paused' : 'Camera in use'}${formatSensorApps('camera')}` : '',
			screenActive
				? `${screenBlocked || isDynamicBlank ? 'Screen share paused' : 'Screen sharing active'}${formatSensorApps('screen')}`
				: '',
			locationActive ? (locationBlocked ? 'Location paused' : 'Location in use') : ''
		]
			.filter(Boolean)
			.join(', ')
	);

	async function runMenuAction(
		action: (() => Promise<unknown> | unknown) | undefined,
		announcement: string | (() => string)
	): Promise<void> {
		if (!action) return;
		try {
			await action();
			announce(pillWidget, typeof announcement === 'function' ? announcement() : announcement, 'medium');
		} catch {
			// Ignore transient backend failures so pill quick actions never throw unhandled rejections
		}
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [{ id: 'hdr', label: 'Privacy Controls', section: true }];
		if (audio) {
			items.push({
				id: 'mic-mute',
				label: audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
				icon: audio.micMuted ? 'mic' : 'mic_off',
				checked: Boolean(audio.micMuted),
				action: () => {
					const nextMuted = !audio.micMuted;
					void runMenuAction(
						() => audio.toggleMicMute(),
						() => ((audio.micMuted ?? nextMuted) ? 'Microphone muted' : 'Microphone unmuted')
					);
				}
			});
		}
		if (audio?.toggleCameraBlock && (privacy.cameraCanBlock || cameraBlocked)) {
			items.push({
				id: 'cam-pause',
				label: cameraBlocked ? 'Resume Camera' : 'Pause Camera',
				icon: cameraBlocked ? 'videocam' : 'videocam_off',
				checked: cameraBlocked,
				action: () => void runMenuAction(() => audio.toggleCameraBlock?.(), !cameraBlocked ? 'Camera paused' : 'Camera resumed')
			});
		}
		if (audio?.killCameraShare && (privacy.cameraCanKill || privacy.cameraCanBlock || cameraBlocked)) {
			items.push({
				id: 'cam-kill',
				label: 'Stop Camera',
				icon: 'videocam_off',
				danger: true,
				action: () => void runMenuAction(() => audio.killCameraShare?.(), 'Camera stopped')
			});
		}
		if (locationBlocked && location?.resumeShare) {
			items.push({
				id: 'loc-resume',
				label: 'Resume Location',
				icon: 'location_on',
				action: () => void runMenuAction(() => location.resumeShare?.(), 'Location resumed')
			});
		} else if (location?.inUse && location?.killShare) {
			items.push({
				id: 'loc-kill',
				label: 'Stop Location',
				icon: 'location_off',
				danger: true,
				action: () => void runMenuAction(() => location.killShare?.(), 'Location stopped')
			});
		}
		if (!hasDynamicCast && audio?.toggleScreenBlock && (privacy.screenCanBlock || screenBlocked)) {
			items.push({
				id: 'scr-pause',
				label: screenBlocked ? 'Resume Screen Share' : 'Pause Screen Share',
				icon: screenBlocked ? 'screen_share' : 'stop_screen_share',
				checked: screenBlocked,
				action: () =>
					void runMenuAction(() => audio.toggleScreenBlock?.(), !screenBlocked ? 'Screen share paused' : 'Screen share resumed')
			});
		}
		const sc = compositor?.screencast;
		if (sc && hasDynamicCast) {
			const castActions: ContextMenuItem[] = [];
			if (typeof sc.setDynamicCastWindow === 'function') {
				castActions.push({
					id: 'cast-win',
					label: 'Cast Focused Window',
					icon: 'cast_connected',
					action: () => void runMenuAction(() => sc.setDynamicCastWindow?.(), 'Dynamic cast bound to focused window')
				});
			}
			if (typeof sc.setDynamicCastOutput === 'function') {
				castActions.push({
					id: 'cast-out',
					label: 'Cast Active Display',
					icon: 'desktop_windows',
					action: () => void runMenuAction(() => sc.setDynamicCastOutput?.(), 'Dynamic cast bound to active display')
				});
			}
			if (!isDynamicBlank && typeof sc.clearDynamicCast === 'function') {
				castActions.push({
					id: 'cast-clear',
					label: 'Pause Screen Share',
					icon: 'visibility_off',
					action: () => void runMenuAction(() => sc.clearDynamicCast(), 'Screen share paused')
				});
			}
			if (castActions.length > 0) {
				items.push(
					{ id: 'sep-cast', label: '', separator: true },
					{ id: 'hdr-cast', label: 'Dynamic Cast Target', section: true },
					...castActions
				);
			}
		}
		const stoppableIds = [...new Set(allCasts.map((c) => c.sessionId).filter((id): id is number => typeof id === 'number'))];
		if (sc?.stopCast && stoppableIds.length > 0) {
			items.push(
				{ id: 'sep-stop', label: '', separator: true },
				{
					id: 'cast-stop',
					label: stoppableIds.length > 1 ? 'Stop All Screen Shares' : 'Stop Screen Share',
					icon: 'stop_screen_share',
					danger: true,
					action: () => void runMenuAction(() => Promise.all(stoppableIds.map((id) => sc.stopCast?.(id))), 'Screen share stopped')
				}
			);
		}
		return items.length > 1 ? items : [];
	});
</script>

{#snippet dot(cls: string, icon: string, filled: boolean, iconCls: string)}
	<box class={`priv-dot ${cls}`} valign="center">
		<MatIcon name={icon} size={15} {filled} class={iconCls} />
	</box>
{/snippet}

{#if anyActive}
	<StatusPill
		bind:open={popoverOpen}
		class={['priv-pill', { 'icon-only': activeCount === 1 }]}
		{active}
		{popoverPosition}
		ariaLabel={`Privacy indicators: ${statusSummary}`}
		tooltip={active || popoverOpen ? '' : `${statusSummary} (Click: Details · Right-click or long-press: Quick Actions)`}
		onOpenPanel={delegateOpen}
		menuItems={ctxItems}
		menuLabel="Privacy quick actions"
		onbind={(w) => (pillWidget = w)}
	>
		{#snippet popover()}
			<PrivacyPanel presentation="popover" active ctx={resolvedCtx ?? undefined} {audio} {compositor} {location} />
		{/snippet}

		<box {orientation} spacing={5} valign="center" halign="center">
			{#if micActive}
				{@render dot('priv-mic', audio?.micMuted ? 'mic_off' : 'mic', true, audio?.micMuted ? 'shell-muted' : 'priv-mic-icon')}
			{/if}
			{#if cameraActive}
				{@render dot('priv-cam', cameraBlocked ? 'videocam_off' : 'videocam', !cameraBlocked, cameraBlocked ? 'shell-muted' : 'priv-cam-icon')}
			{/if}
			{#if screenActive}
				{@render dot('priv-screen', screenBlocked || isDynamicBlank ? 'stop_screen_share' : 'screen_share', !screenBlocked && !isDynamicBlank, screenBlocked || isDynamicBlank ? 'shell-muted' : 'priv-screen-icon')}
			{/if}
			{#if locationActive}
				{@render dot('priv-loc', locationBlocked ? 'location_off' : 'location_on', !locationBlocked, locationBlocked ? 'shell-muted' : 'shell-primary-icon')}
			{/if}
		</box>
	</StatusPill>
{/if}
