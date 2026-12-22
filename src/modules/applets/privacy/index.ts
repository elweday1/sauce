import type { AudioContract, CompositorContract, LocationContract } from './deps.types.ts';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { createConfigRevision, getSharedWmBusClient } from '#ui';

export const { configRevision, watchModuleConfig } = createConfigRevision();

export interface PrivacyModuleConfig {
	showAppNamesInTooltip?: boolean;
	'show-app-names-in-tooltip'?: boolean;
}

let activeCtx: ModuleContext<PrivacyModuleConfig> | null = null;

/** Returns the active module context while the privacy module is started. */
export function getPrivacyContext(): ModuleContext<PrivacyModuleConfig> | null {
	return activeCtx;
}

/** Resolves whether active app names should be included in the bar pill tooltip. */
export function resolveShowAppNamesInTooltip(
	config?: Partial<PrivacyModuleConfig> | null,
	ctxConfig?: Partial<PrivacyModuleConfig> | null
): boolean {
	const raw =
		config?.showAppNamesInTooltip ??
		config?.['show-app-names-in-tooltip'] ??
		ctxConfig?.showAppNamesInTooltip ??
		ctxConfig?.['show-app-names-in-tooltip'];
	if (typeof raw === 'boolean') return raw;
	if (raw === 'true' || raw === 'on') return true;
	if (raw === 'false' || raw === 'off') return false;
	return false;
}

export const privacyModule: ModuleBehavior<PrivacyModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		// `showAppNamesInTooltip` is read reactively by the pill through the shared config revision.
		watchModuleConfig(ctx);
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./PrivacyPill.svelte').then((m) => m.default),
		panel: () => import('./PrivacyPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'privacy',
		page: 'security-privacy/privacy',
		pageSummary: (ctx) => {
			try {
				const audio = ctx.useOptional<AudioContract>('audio');
				const location = ctx.useOptional<LocationContract>('location');
				const active: string[] = [];
				if (audio?.privacy.cameraActive) active.push('Camera');
				if (audio?.privacy.micActive) active.push('Microphone');
				if (audio?.privacy.screenShareActive) active.push('Screen share');
				if (location?.inUse) active.push('Location');
				return active.length > 0 ? `${active.join(' · ')} in use` : null;
			} catch {
				return null;
			}
		},
		pages: [
			{
				id: 'security-privacy/privacy',
				category: 'security-privacy',
				label: 'Privacy & Sensors',
				description:
					'Camera, microphone, screen-share, and location indicators with live kill-switches and tooltip detail',
				icon: 'verified_user',
				order: 20
			}
		],
		groups: [
			{
				id: 'privacy-indicator',
				page: 'security-privacy/privacy',
				title: 'Bar Indicator',
				description: 'What the privacy pill reveals while a sensor is in use',
				order: 20,
				fields: [
					owned.toggle('showAppNamesInTooltip', false, {
						label: 'Show App Names in Tooltip',
						description:
							'List the apps using the camera, microphone, or screen when hovering the privacy pill. Off keeps the tooltip generic.',
						icon: 'apps',
						keywords: ['privacy', 'tooltip', 'apps', 'names', 'indicator', 'camera', 'microphone', 'hover']
					})
				]
			}
		],
		panes: [
			{
				id: 'privacy-panel',
				page: 'security-privacy/privacy',
				title: 'Privacy & Sensor Access',
				order: 10,
				searchEntries: [
					{
						id: 'camera-privacy',
						title: 'Camera Privacy',
						description: 'Inspect apps accessing the camera, block the webcam, and monitor active indicators',
						keywords: ['privacy', 'camera', 'webcam', 'video', 'indicator', 'block', 'kill']
					},
					{
						id: 'microphone-privacy',
						title: 'Microphone Privacy',
						description: 'Inspect apps recording audio and quickly mute microphone input',
						keywords: ['privacy', 'microphone', 'mic', 'audio', 'mute', 'recording']
					},
					{
						id: 'location-privacy',
						title: 'Location Privacy',
						description: 'Monitor active location services, stop sharing, or resume geolocation requests',
						keywords: ['privacy', 'location', 'gps', 'geoclue', 'tracking', 'geolocation']
					},
					{
						id: 'screen-share',
						title: 'Screen Share',
						description: 'Manage active Wayland screencast sessions and dynamic window casting',
						keywords: ['privacy', 'screen', 'share', 'screencast', 'cast', 'portal', 'recording', 'pipewire']
					}
				],
				load: () => import('./PrivacyPanel.svelte').then((m) => m.default)
			}
		]
	}),
	ipc(ctx) {
		const getAudio = () => ctx.useOptional<AudioContract>('audio');
		const getCompositor = () =>
			ctx.useOptional<CompositorContract>('compositor') ??
			(getSharedWmBusClient(ctx) as unknown as CompositorContract | undefined);
		const getLocation = () => ctx.useOptional<LocationContract>('location');
		return {
			status: () => {
				const audio = getAudio();
				const compositor = getCompositor();
				const location = getLocation();
				return {
					micActive: Boolean(audio?.privacy.micActive),
					cameraActive: Boolean(audio?.privacy.cameraActive),
					cameraBlocked: Boolean(audio?.privacy.cameraBlocked),
					screenShareActive: Boolean(audio?.privacy.screenShareActive),
					screenBlocked: Boolean(audio?.privacy.screenBlocked),
					locationActive: Boolean(location?.inUse),
					locationBlocked: Boolean(location?.blocked),
					micMuted: Boolean(audio?.micMuted),
					apps: audio?.privacy.apps ?? [],
					casts: compositor?.screencast?.casts ?? []
				};
			},
			toggleMicMute: async () => {
				const audio = getAudio();
				if (!audio) return { ok: false, micMuted: false };
				await audio.toggleMicMute();
				return { ok: true, micMuted: audio.micMuted };
			},
			toggleCameraBlock: async () => {
				const audio = getAudio();
				if (!audio?.toggleCameraBlock) {
					return { ok: false, cameraBlocked: Boolean(audio?.privacy.cameraBlocked) };
				}
				await audio.toggleCameraBlock();
				return { ok: true, cameraBlocked: Boolean(audio.privacy.cameraBlocked) };
			},
			killCameraShare: async () => {
				const audio = getAudio();
				if (!audio?.killCameraShare) return { ok: false };
				await audio.killCameraShare();
				return { ok: true };
			},
			killLocationShare: async () => {
				const location = getLocation();
				if (!location?.killShare) {
					return { ok: false, locationBlocked: Boolean(location?.blocked) };
				}
				await location.killShare();
				return { ok: true, locationBlocked: Boolean(location.blocked) };
			},
			resumeLocationShare: async () => {
				const location = getLocation();
				if (!location?.resumeShare) {
					return { ok: false, locationBlocked: Boolean(location?.blocked) };
				}
				await location.resumeShare();
				return { ok: true, locationBlocked: Boolean(location.blocked) };
			},
			toggleScreenBlock: async () => {
				const audio = getAudio();
				if (!audio?.toggleScreenBlock) {
					return { ok: false, screenBlocked: Boolean(audio?.privacy.screenBlocked) };
				}
				await audio.toggleScreenBlock();
				return { ok: true, screenBlocked: Boolean(audio.privacy.screenBlocked) };
			},
			stopCast: async (sessionId?: number | string) => {
				const sc = getCompositor()?.screencast;
				const hasExplicit =
					sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '';
				const parsed = hasExplicit ? Number(sessionId) : NaN;
				const targetId = Number.isFinite(parsed)
					? parsed
					: sc?.casts.find((c) => typeof c.sessionId === 'number')?.sessionId;
				if (targetId === undefined || !sc?.stopCast) {
					return { ok: false };
				}
				await sc.stopCast(targetId);
				return { ok: true, sessionId: targetId };
			},
			castFocusedWindow: async () => {
				const sc = getCompositor()?.screencast;
				if (!sc?.setDynamicCastWindow) return { ok: false };
				await sc.setDynamicCastWindow();
				return { ok: true };
			},
			clearDynamicCast: async () => {
				const sc = getCompositor()?.screencast;
				if (!sc?.clearDynamicCast) return { ok: false };
				await sc.clearDynamicCast();
				return { ok: true };
			}
		};
	}
};

export default privacyModule;
