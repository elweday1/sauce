<script lang="ts">
	import type { AudioContract, CompositorContract, LocationContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		createWmBusClient,
		getSharedWmBusClient,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem,
		type WmBusClient
	} from '#ui';
	import { configRevision } from './config-rev.svelte.ts';
	import {
		getPrivacyContext,
		resolveShowAppNamesInTooltip,
		type PrivacyModuleConfig
	} from './index.ts';
	import PrivacyPanel from './PrivacyPanel.svelte';

	let {
		ctx,
		config,
		active = false,
		orientation = 'horizontal',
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
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		location?: LocationContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrivacyContext());
	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const directCompositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);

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

	const compositor = $derived(
		directCompositor ?? (fallbackWmBus as unknown as CompositorContract | null)
	);
	const location = $derived(
		locationProp ?? resolvedCtx?.useOptional<LocationContract>('location') ?? null
	);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const includeApps = $derived.by(() => {
		void configRevision();
		return resolveShowAppNamesInTooltip(config, resolvedCtx?.config);
	});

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
	const dynamicCasts = $derived(allCasts.filter((c) => c.isDynamicTarget));
	const activeCasts = $derived(allCasts.filter((c) => c.isActive || c.isDynamicTarget));
	const hasDynamicCast = $derived(dynamicCasts.length > 0);
	const isDynamicBlank = $derived(
		hasDynamicCast && dynamicCasts.every((c) => c.kind === 'nothing')
	);
	const micActive = $derived(privacy.micActive);
	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraActive = $derived(privacy.cameraActive || cameraBlocked);
	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenActive = $derived(
		privacy.screenShareActive || screenBlocked || activeCasts.length > 0
	);
	const locationBlocked = $derived(Boolean(location?.blocked));
	const locationActive = $derived(Boolean(location?.inUse) || locationBlocked);
	const anyActive = $derived(micActive || cameraActive || screenActive || locationActive);
	const activeCount = $derived(
		(micActive ? 1 : 0) +
			(cameraActive ? 1 : 0) +
			(screenActive ? 1 : 0) +
			(locationActive ? 1 : 0)
	);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if (!anyActive && popoverOpen) {
			popoverWidget?.popdown?.();
			popoverOpen = false;
		}
	});

	function formatSensorApps(kind: 'mic' | 'camera' | 'screen'): string {
		if (!includeApps) return '';
		const names = [...new Set(privacy.apps.filter((a) => a.kind === kind).map((a) => a.name).filter(Boolean))];
		return names.length > 0 ? ` (${names.join(', ')})` : '';
	}

	const statusSummary = $derived.by(() => {
		const parts: string[] = [];
		if (micActive) {
			parts.push(`${audio?.micMuted ? 'Microphone muted' : 'Microphone in use'}${formatSensorApps('mic')}`);
		}
		if (cameraActive) {
			parts.push(`${cameraBlocked ? 'Camera paused' : 'Camera in use'}${formatSensorApps('camera')}`);
		}
		if (screenActive) {
			parts.push(
				`${screenBlocked || isDynamicBlank ? 'Screen share paused' : 'Screen sharing active'}${formatSensorApps('screen')}`
			);
		}
		if (locationActive) {
			parts.push(locationBlocked ? 'Location paused' : 'Location in use');
		}
		return parts.join(', ');
	});

	async function runMenuAction(
		action: (() => Promise<unknown> | unknown) | undefined,
		announcement: string | (() => string)
	): Promise<void> {
		if (!action) return;
		try {
			await action();
			const msg = typeof announcement === 'function' ? announcement() : announcement;
			announce(pillWidget, msg, 'medium');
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
				action: () => {
					const next = !cameraBlocked;
					void runMenuAction(
						() => audio.toggleCameraBlock?.(),
						next ? 'Camera paused' : 'Camera resumed'
					);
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
					void runMenuAction(() => audio.killCameraShare?.(), 'Camera stopped');
				}
			});
		}

		if (locationBlocked && location?.resumeShare) {
			items.push({
				id: 'loc-resume',
				label: 'Resume Location',
				icon: 'location_on',
				action: () => {
					void runMenuAction(() => location.resumeShare?.(), 'Location resumed');
				}
			});
		} else if (location?.inUse && location?.killShare) {
			items.push({
				id: 'loc-kill',
				label: 'Stop Location',
				icon: 'location_off',
				danger: true,
				action: () => {
					void runMenuAction(() => location.killShare?.(), 'Location stopped');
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
					void runMenuAction(
						() => audio.toggleScreenBlock?.(),
						next ? 'Screen share paused' : 'Screen share resumed'
					);
				}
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
					action: () => {
						void runMenuAction(
							() => sc.setDynamicCastWindow?.(),
							'Dynamic cast bound to focused window'
						);
					}
				});
			}
			if (typeof sc.setDynamicCastOutput === 'function') {
				castActions.push({
					id: 'cast-out',
					label: 'Cast Active Display',
					icon: 'desktop_windows',
					action: () => {
						void runMenuAction(
							() => sc.setDynamicCastOutput?.(),
							'Dynamic cast bound to active display'
						);
					}
				});
			}
			if (!isDynamicBlank && typeof sc.clearDynamicCast === 'function') {
				castActions.push({
					id: 'cast-clear',
					label: 'Pause Screen Share',
					icon: 'visibility_off',
					action: () => {
						void runMenuAction(() => sc.clearDynamicCast(), 'Screen share paused');
					}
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

		const stoppableIds = [
			...new Set(
				allCasts
					.map((c) => c.sessionId)
					.filter((id): id is number => typeof id === 'number')
			)
		];
		if (sc?.stopCast && stoppableIds.length > 0) {
			items.push(
				{ id: 'sep-stop', label: '', separator: true },
				{
					id: 'cast-stop',
					label: stoppableIds.length > 1 ? 'Stop All Screen Shares' : 'Stop Screen Share',
					icon: 'stop_screen_share',
					danger: true,
					action: () => {
						void runMenuAction(
							() => Promise.all(stoppableIds.map((id) => sc.stopCast?.(id))),
							'Screen share stopped'
						);
					}
				}
			);
		}

		return items.length > 1 ? items : [];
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
		tooltip={active || popoverOpen
			? undefined
			: `${statusSummary} (Click: Details · Right-click or long-press: Quick Actions)`}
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
					active={popoverOpen}
					ctx={resolvedCtx ?? undefined}
					{audio}
					{compositor}
					{location}
				/>
			</popover>
		{/if}

		<box {orientation} spacing={5} valign="center" halign="center">
			{#if micActive}
				<box class="priv-dot priv-mic" valign="center">
					<MatIcon
						name={audio?.micMuted ? 'mic_off' : 'mic'}
						size={15}
						filled
						class={audio?.micMuted ? 'shell-muted' : 'priv-mic-icon'}
					/>
				</box>
			{/if}
			{#if cameraActive}
				<box class="priv-dot priv-cam" valign="center">
					<MatIcon
						name={cameraBlocked ? 'videocam_off' : 'videocam'}
						size={15}
						filled={!cameraBlocked}
						class={cameraBlocked ? 'shell-muted' : 'priv-cam-icon'}
					/>
				</box>
			{/if}
			{#if screenActive}
				<box class="priv-dot priv-screen" valign="center">
					<MatIcon
						name={screenBlocked || isDynamicBlank ? 'stop_screen_share' : 'screen_share'}
						size={15}
						filled={!screenBlocked && !isDynamicBlank}
						class={screenBlocked || isDynamicBlank ? 'shell-muted' : 'priv-screen-icon'}
					/>
				</box>
			{/if}
			{#if locationActive}
				<box class="priv-dot priv-loc" valign="center">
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
