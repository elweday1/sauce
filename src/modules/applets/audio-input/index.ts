/**
 * Uniform Microphone / Audio Input Applet Module (`src/modules/applets/audio-input/index.ts`).
 *
 * - Requires `'audio'`.
 * - Provides a Control Center slider tile + dedicated input device & recording apps subpage.
 * - ZERO import-time side effects.
 */

import type { AudioContract, AudioEndpoint } from '#modules/pipewire/types';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import { classifyDevice } from '#ui';

export interface AudioInputConfig {
	stepPercent?: number;
}

let activeCtx: ModuleContext<AudioInputConfig> | null = null;

export function getAudioInputContext(): ModuleContext<AudioInputConfig> | null {
	return activeCtx;
}

export function resolveSourceIcon(ep: AudioEndpoint): string {
	if (ep.icon && !ep.icon.includes('-')) return ep.icon;
	return classifyDevice({
		name: ep.name,
		nodeName: ep.nodeName,
		iconHint: ep.icon,
		formFactor: ep.formFactor,
		mediaRole: 'source',
		isBluetooth: ep.isBluetooth
	}).icon;
}

export function resolveSourceCategory(ep: AudioEndpoint): string {
	if (ep.categoryLabel) return ep.categoryLabel;
	return classifyDevice({
		name: ep.name,
		nodeName: ep.nodeName,
		iconHint: ep.icon,
		formFactor: ep.formFactor,
		mediaRole: 'source',
		isBluetooth: ep.isBluetooth
	}).label;
}

function parseToggleMode(arg: string | undefined, current: boolean): boolean {
	const clean = (arg ?? 'toggle').trim().toLowerCase();
	if (clean === 'on' || clean === 'true' || clean === '1') return true;
	if (clean === 'off' || clean === 'false' || clean === '0') return false;
	return !current;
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
		panes: [
			{
				id: 'audio-input-panel',
				page: 'hardware/sound',
				title: 'Microphone & Input',
				order: 20,
				searchEntries: [
					{
						id: 'microphone-device',
						title: 'Microphone',
						description: 'Select default input microphone and adjust capture gain',
						keywords: ['microphone', 'mic', 'input', 'source', 'recording', 'sound']
					},
					{
						id: 'input-level-meter',
						title: 'Input Level Meter',
						description: 'Monitor live microphone input peak levels',
						keywords: ['microphone', 'level', 'meter', 'vu', 'peak', 'gain']
					},
					{
						id: 'noise-suppression',
						title: 'Noise Suppression',
						description: 'Filter background noise from microphone capture streams',
						keywords: ['microphone', 'noise', 'suppression', 'rnnoise', 'filter']
					}
				],
				load: () => import('./AudioInputPanel.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	ipc(ctx) {
		const getAudio = () => ctx.use<AudioContract>('audio');
		const emitMicOsd = (audio: AudioContract) => {
			const muted = audio.micMuted;
			const vol = Math.max(0, Math.min(100, Math.round(audio.micVolume)));
			ctx.emit('osd:show', {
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
				if (!Number.isFinite(n)) {
					throw new Error('Usage: audio-input volume <0..100>');
				}
				await audio.setMicVolume(Math.max(0, Math.min(100, Math.round(n))));
				emitMicOsd(audio);
				return buildStatus(audio);
			},
			async mute(mode?: string) {
				const audio = getAudio();
				const want = parseToggleMode(mode, audio.micMuted);
				if (want !== audio.micMuted) {
					await audio.toggleMicMute();
				}
				emitMicOsd(audio);
				return buildStatus(audio);
			},
			async source(rawId?: string) {
				const audio = getAudio();
				if (!rawId) {
					throw new Error('Usage: audio-input source <id>');
				}
				const match = audio.sources.find((s) => String(s.id) === rawId);
				await audio.setDefaultSource(match ? match.id : rawId);
				return buildStatus(audio);
			},
			status() {
				return buildStatus(getAudio());
			}
		};
	}
};

export default audioInputModule;
