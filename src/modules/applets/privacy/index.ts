import type { AudioContract } from '#modules/pipewire/types';
import type { CompositorContract } from '#modules/niri/types';
import type { LocationContract } from '#modules/geoclue/types';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';

export interface PrivacyModuleConfig {
	showAppNamesInTooltip?: boolean;
}

let activeCtx: ModuleContext<PrivacyModuleConfig> | null = null;

/** Returns the active module context while the privacy module is started. */
export function getPrivacyContext(): ModuleContext<PrivacyModuleConfig> | null {
	return activeCtx;
}

export const privacyModule: ModuleBehavior<PrivacyModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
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
						description: 'Inspect apps accessing the camera and monitor active webcam indicators',
						keywords: ['privacy', 'camera', 'webcam', 'video', 'indicator']
					},
					{
						id: 'microphone-privacy',
						title: 'Microphone Privacy',
						description: 'Inspect apps recording audio and quickly mute microphone input',
						keywords: ['privacy', 'microphone', 'mic', 'audio', 'mute']
					},
					{
						id: 'location-privacy',
						title: 'Location Privacy',
						description: 'Monitor active location services and geolocation requests',
						keywords: ['privacy', 'location', 'gps', 'geoclue', 'tracking']
					},
					{
						id: 'screen-share',
						title: 'Screen Share',
						description: 'Manage active Wayland screencast sessions and dynamic window casting',
						keywords: ['privacy', 'screen', 'share', 'screencast', 'cast', 'portal']
					}
				],
				load: () => import('./PrivacyPanel.svelte').then((m) => m.default)
			}
		]
	}),
	ipc(ctx) {
		const audio = ctx.use<AudioContract>('audio');
		const compositor = ctx.useOptional<CompositorContract>('compositor');
		const location = ctx.useOptional<LocationContract>('location');
		return {
			status: () => ({
				micActive: audio.privacy.micActive,
				cameraActive: audio.privacy.cameraActive,
				cameraBlocked: Boolean(audio.privacy.cameraBlocked),
				screenShareActive: audio.privacy.screenShareActive,
				screenBlocked: Boolean(audio.privacy.screenBlocked),
				locationActive: Boolean(location?.inUse),
				locationBlocked: Boolean(location?.blocked),
				micMuted: audio.micMuted,
				apps: audio.privacy.apps,
				casts: compositor?.screencast?.casts ?? []
			}),
			toggleMicMute: async () => {
				await audio.toggleMicMute();
				return { micMuted: audio.micMuted };
			},
			toggleCameraBlock: async () => {
				await audio.toggleCameraBlock?.();
				return { cameraBlocked: Boolean(audio.privacy.cameraBlocked) };
			},
			killCameraShare: async () => {
				await audio.killCameraShare?.();
				return { ok: Boolean(audio.killCameraShare) };
			},
			killLocationShare: async () => {
				await location?.killShare?.();
				return { locationBlocked: Boolean(location?.blocked) };
			},
			resumeLocationShare: async () => {
				await location?.resumeShare?.();
				return { locationBlocked: Boolean(location?.blocked) };
			},
			toggleScreenBlock: async () => {
				await audio.toggleScreenBlock?.();
				return { screenBlocked: Boolean(audio.privacy.screenBlocked) };
			},
			stopCast: async (sessionId?: number | string) => {
				const parsed = sessionId !== undefined ? Number(sessionId) : NaN;
				const targetId = Number.isFinite(parsed)
					? parsed
					: compositor?.screencast?.casts.find((c) => typeof c.sessionId === 'number')?.sessionId;
				if (targetId === undefined || !compositor?.screencast?.stopCast) {
					return { ok: false };
				}
				await compositor.screencast.stopCast(targetId);
				return { ok: true, sessionId: targetId };
			},
			castFocusedWindow: async () => {
				await compositor?.screencast?.setDynamicCastWindow();
				return { ok: Boolean(compositor?.screencast) };
			},
			clearDynamicCast: async () => {
				await compositor?.screencast?.clearDynamicCast();
				return { ok: Boolean(compositor?.screencast) };
			}
		};
	}
};

export default privacyModule;
