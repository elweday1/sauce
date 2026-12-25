/**
 * Uniform Microphone / Audio Input Applet Module (`src/modules/applets/audio-input/index.ts`).
 *
 * - Requires `'audio'`.
 * - Provides a Control Center slider tile + dedicated input device & recording apps subpage.
 * - ZERO import-time side effects.
 */

import type { AudioContract, AudioEndpoint } from './deps.types.ts';
import {
	createModuleSlot,
	defineSettings,
	owned,
	parseToggleArg,
	type ModuleBehavior
} from '#host';
import { classifyDevice, createConfigRevision, useModuleConfig } from '#ui';

export const { configRevision, bumpConfigRevision } = createConfigRevision();

export interface AudioInputConfig {
	stepPercent?: number;
}

/** Resolves the mic scroll/arrow-key volume step (1–25 %, default 5) from pill/tile props or module config. */
export function resolveMicStepPercent(
	config?: Partial<AudioInputConfig> | null,
	ctxConfig?: Partial<AudioInputConfig> | null
): number {
	const raw = Number(config?.stepPercent ?? ctxConfig?.stepPercent);
	return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
}

const slot = createModuleSlot<AudioInputConfig>();
export const getAudioInputContext = slot.get;

function classifySource(ep: AudioEndpoint) {
	return classifyDevice({
		name: ep.name,
		nodeName: ep.nodeName,
		iconHint: ep.icon,
		formFactor: ep.formFactor,
		mediaRole: 'source',
		isBluetooth: ep.isBluetooth
	});
}

export function resolveSourceIcon(ep: AudioEndpoint): string {
	return ep.icon && !ep.icon.includes('-') ? ep.icon : classifySource(ep).icon;
}

export function resolveSourceCategory(ep: AudioEndpoint): string {
	return ep.categoryLabel || classifySource(ep).label;
}

function buildStatus(audio: AudioContract) {
	return {
		micVolume: audio.micVolume,
		micMuted: audio.micMuted,
		defaultSource: audio.defaultSource
			? { id: audio.defaultSource.id, name: audio.defaultSource.name }
			: null,
		sourcesCount: audio.sources.length,
		recordersCount: audio.recorders.length
	};
}

export const audioInputModule: ModuleBehavior<AudioInputConfig> = {
	surfaces: {
		tile: () => import('./AudioInputTile.svelte').then((m) => m.default),
		panel: () => import('./AudioInputPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'audio-input',
		page: 'hardware/sound',
		groups: [
			{
				id: 'audio-input-prefs',
				page: 'hardware/sound',
				title: 'Microphone Controls',
				description: 'Fine-tune how the microphone slider responds in Control Center',
				order: 30,
				fields: [
					owned.slider('stepPercent', 5, {
						label: 'Microphone Volume Step',
						description: 'Percent each scroll tick or arrow key press changes the microphone gain',
						icon: 'mic',
						min: 1,
						max: 25,
						step: 1,
						unit: '%',
						keywords: ['mic', 'wheel']
					})
				]
			}
		],
		panes: [
			{
				id: 'audio-input-panel',
				page: 'hardware/sound',
				title: 'Audio Input',
				order: 15,
				seamless: true,
				searchEntries: [
					{
						id: 'microphone-device',
						title: 'Microphone',
						description: 'Select default input microphone and adjust capture gain',
						keywords: ['mic', 'source', 'recording']
					},
					{
						id: 'microphone-mute',
						title: 'Mute Microphone',
						description: 'Mute or unmute the default capture device system-wide',
						keywords: ['mic', 'privacy']
					},
					{
						id: 'recording-apps',
						title: 'Recording Apps',
						description: 'See which apps are capturing audio and route each stream to a microphone'
					},
					{
						id: 'noise-suppression',
						title: 'Noise Suppression',
						description: 'Filter background noise from microphone capture streams',
						keywords: ['rnnoise']
					}
				],
				load: () => import('./AudioInputPanel.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		const unbind = slot.bind(ctx);
		// `stepPercent` is read reactively by the tile/panel through the shared config revision.
		useModuleConfig(ctx, { stepPercent: 5 }, bumpConfigRevision);
		return unbind;
	},
	ipc(ctx) {
		const getAudio = () => ctx.use<AudioContract>('audio');
		const emitMicOsd = (audio: AudioContract) => {
			const muted = audio.micMuted;
			const vol = Math.max(0, Math.min(100, Math.round(audio.micVolume)));
			ctx.emit('toast', {
				id: 'audio-mic',
				kind: 'meter',
				icon: muted ? 'mic_off' : 'mic',
				label: muted ? 'Microphone muted' : 'Microphone',
				value: muted ? 0 : vol,
				maxValue: 100,
				displayText: muted ? 'Mute' : `${vol}%`,
				muted,
				danger: muted
			});
		};
		return {
			async volume(raw?: string) {
				const audio = getAudio();
				const n = Number(raw);
				if (raw === undefined || raw.trim() === '' || !Number.isFinite(n)) {
					throw new Error('Usage: audio-input volume <0..100>');
				}
				await audio.setMicVolume(Math.max(0, Math.min(100, Math.round(n))));
				emitMicOsd(audio);
				return buildStatus(audio);
			},
			async mute(mode?: string) {
				const audio = getAudio();
				const want = parseToggleArg(mode, audio.micMuted);
				if (want !== audio.micMuted) {
					await audio.toggleMicMute();
				}
				emitMicOsd(audio);
				return buildStatus(audio);
			},
			async source(rawId?: string) {
				const audio = getAudio();
				const cleanId = rawId?.trim();
				if (!cleanId) {
					throw new Error('Usage: audio-input source <id>');
				}
				const match = audio.sources.find((s) => String(s.id) === cleanId);
				await audio.setDefaultSource(match ? match.id : cleanId);
				return buildStatus(audio);
			},
			status() {
				return buildStatus(getAudio());
			}
		};
	}
};

export default audioInputModule;
