/**
 * Uniform Audio Applet Module (`src/modules/applets/audio/index.ts`).
 *
 * - Requires `'audio'`.
 * - Full IPC control (`volume`, `increment`, `decrement`, `mute`, `mic-mute`, `mono`, `status`)
 *   plus convenience `'mic'` IPC alias (`mute`, `toggle`, `volume`, `status`).
 * - ZERO import-time side effects.
 */

import type { AudioContract, AudioEndpoint } from './deps.types.ts';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import { pipewireModule } from './pipewire-provider.svelte.ts';
import { classifyDevice } from '#ui';

export interface AudioConfig {
	stepPercent?: number;
	showPercent?: boolean;
}

let activeCtx: ModuleContext<AudioConfig> | null = null;

export function getAudioContext(): ModuleContext<AudioConfig> | null {
	return activeCtx;
}

export function audioVolumeIcon(volume: number, muted: boolean): string {
	if (muted || volume <= 0) return 'volume_off';
	if (volume < 35) return 'volume_mute';
	if (volume < 70) return 'volume_down';
	return 'volume_up';
}

export function resolveEndpointIcon(ep: AudioEndpoint, role: 'sink' | 'source'): string {
	if (ep.icon && !ep.icon.includes('-')) return ep.icon;
	return classifyDevice({
		name: ep.name,
		nodeName: ep.nodeName,
		iconHint: ep.icon,
		formFactor: ep.formFactor,
		mediaRole: role,
		isBluetooth: ep.isBluetooth
	}).icon;
}

export function resolveEndpointCategory(ep: AudioEndpoint, role: 'sink' | 'source'): string {
	if (ep.categoryLabel) return ep.categoryLabel;
	return classifyDevice({
		name: ep.name,
		nodeName: ep.nodeName,
		iconHint: ep.icon,
		formFactor: ep.formFactor,
		mediaRole: role,
		isBluetooth: ep.isBluetooth
	}).label;
}

function parseToggleMode(arg: string | undefined, current: boolean): boolean {
	const clean = (arg ?? 'toggle').trim().toLowerCase();
	if (clean === 'on' || clean === 'true' || clean === '1') return true;
	if (clean === 'off' || clean === 'false' || clean === '0') return false;
	return !current;
}

function parseStep(arg: string | undefined, fallback: number): number {
	if (arg === undefined || arg === '') return fallback;
	const n = Number(arg);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function buildStatus(audio: AudioContract) {
	return {
		volume: audio.volume,
		muted: audio.muted,
		micVolume: audio.micVolume,
		micMuted: audio.micMuted,
		monoAudio: audio.monoAudio,
		overdriveEnabled: audio.overdriveEnabled,
		defaultSink: audio.defaultSink
			? { id: audio.defaultSink.id, name: audio.defaultSink.name }
			: null,
		defaultSource: audio.defaultSource
			? { id: audio.defaultSource.id, name: audio.defaultSource.name }
			: null,
		sinksCount: audio.sinks.length,
		sourcesCount: audio.sources.length,
		streamsCount: audio.streams.length,
		recordersCount: audio.recorders.length,
		privacy: audio.privacy
	};
}

export const audioModule: ModuleBehavior<AudioConfig> = {
	surfaces: {
		pill: () => import('./AudioPill.svelte').then((m) => m.default),
		tile: () => import('./AudioTile.svelte').then((m) => m.default),
		panel: () => import('./AudioPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'audio',
		page: 'hardware/sound',
		pages: [
			{
				id: 'hardware/sound',
				category: 'hardware',
				label: 'Sound',
				description: 'Output/input devices, card profiles, codecs, and microphone',
				icon: 'volume_up',
				order: 20
			}
		],
		panes: [
			{
				id: 'audio-output-panel',
				page: 'hardware/sound',
				title: 'Output & Sound',
				order: 10,
				searchEntries: [
					{
						id: 'output-device',
						title: 'Output Device',
						description: 'Select default speakers, headphones, or HDMI audio sink',
						keywords: ['audio', 'sound', 'output', 'sink', 'speakers', 'headphones']
					},
					{
						id: 'a2dp-codec',
						title: 'A2DP Codec',
						description: 'Choose Bluetooth audio codec such as LDAC, aptX, AAC, or SBC',
						keywords: ['audio', 'bluetooth', 'a2dp', 'codec', 'ldac', 'aptx', 'aac']
					},
					{
						id: 'card-profile',
						title: 'Card Profile',
						description: 'Switch PipeWire / WirePlumber audio card profiles',
						keywords: ['audio', 'card', 'profile', 'pipewire', 'wireplumber']
					},
					{
						id: 'headphone-port',
						title: 'Headphone Port',
						description: 'Switch active output jack or device port',
						keywords: ['audio', 'port', 'headphone', 'jack', 'line-out']
					},
					{
						id: 'audio-overdrive',
						title: 'Overdrive',
						description: 'Allow output volume amplification above 100% up to 150%',
						keywords: ['audio', 'overdrive', 'boost', 'volume', '150%']
					},
					{
						id: 'mono-audio',
						title: 'Mono Audio',
						description: 'Combine left and right stereo channels into mono output',
						keywords: ['audio', 'mono', 'stereo', 'accessibility', 'hearing']
					}
				],
				load: () => import('./AudioPanel.svelte').then((m) => m.default)
			}
		]
	}),
	async start(ctx) {
		activeCtx = ctx;
		const stopPipewire = await pipewireModule.start?.(ctx as unknown as ModuleContext);
		ctx.scope.add(() => {
			if (typeof stopPipewire === 'function') void stopPipewire();
			if (activeCtx === ctx) activeCtx = null;
		});
	},
	ipc(ctx) {
		const getAudio = () => ctx.use<AudioContract>('audio');
		const resolveDefaultStep = (): number => {
			const ownCfg = ctx.config as Record<string, unknown>;
			const own = Number(ownCfg.stepPercent ?? ownCfg['step-percent'] ?? ownCfg.volumeStep ?? ownCfg['volume-step']);
			if (Number.isFinite(own) && own > 0) return Math.round(own);
			const osdMod = ctx.getActiveModules().find((m) => m.id === 'osd');
			const osdCfg = osdMod?.config as Record<string, unknown> | undefined;
			const fromOsd = Number(osdCfg?.volumeStep ?? osdCfg?.['volume-step']);
			if (Number.isFinite(fromOsd) && fromOsd > 0) return Math.round(fromOsd);
			return 5;
		};
		const emitVolumeOsd = (audio: AudioContract) => {
			const muted = audio.muted;
			const vol = Math.max(0, Math.min(150, Math.round(audio.volume)));
			ctx.emit('toast', {
				id: 'audio-volume',
				kind: 'meter',
				icon: audioVolumeIcon(vol, muted),
				label: muted ? 'Audio muted' : 'Volume',
				value: muted ? 0 : vol,
				maxValue: vol > 100 ? 150 : 100,
				displayText: muted ? 'Mute' : `${vol}%`,
				muted,
				danger: muted || vol > 100
			});
		};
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
		const handlers = {
			async volume(raw?: string) {
				const audio = getAudio();
				const n = Number(raw);
				if (!Number.isFinite(n)) {
					throw new Error('Usage: audio volume <0..150>');
				}
				const target = Math.max(0, Math.min(150, Math.round(n)));
				if (target > 100 && !audio.overdriveEnabled) {
					await audio.setOverdrive(true);
				} else if (target <= 100 && audio.overdriveEnabled) {
					await audio.setOverdrive(false);
				}
				await audio.setVolume(target);
				emitVolumeOsd(audio);
				return buildStatus(audio);
			},
			async increment(delta?: string) {
				const audio = getAudio();
				await audio.adjustVolume(parseStep(delta, resolveDefaultStep()));
				emitVolumeOsd(audio);
				return buildStatus(audio);
			},
			async decrement(delta?: string) {
				const audio = getAudio();
				await audio.adjustVolume(-parseStep(delta, resolveDefaultStep()));
				emitVolumeOsd(audio);
				return buildStatus(audio);
			},
			async mute(mode?: string) {
				const audio = getAudio();
				const want = parseToggleMode(mode, audio.muted);
				if (want !== audio.muted) {
					await audio.toggleMute();
				}
				emitVolumeOsd(audio);
				return buildStatus(audio);
			},
			async 'mic-mute'(mode?: string) {
				const audio = getAudio();
				const want = parseToggleMode(mode, audio.micMuted);
				if (want !== audio.micMuted) {
					await audio.toggleMicMute();
				}
				emitMicOsd(audio);
				return buildStatus(audio);
			},
			async mono(mode?: string) {
				const audio = getAudio();
				const want = parseToggleMode(mode, audio.monoAudio);
				await audio.setMonoAudio(want);
				return buildStatus(audio);
			},
			status() {
				return buildStatus(getAudio());
			}
		};

		ctx.registerIpc?.(
			{
				mute: (mode?: string) => handlers['mic-mute'](mode),
				toggle: () => handlers['mic-mute']('toggle'),
				async volume(raw?: string) {
					const audio = getAudio();
					const n = Number(raw);
					if (!Number.isFinite(n)) {
						throw new Error('Usage: mic volume <0..100>');
					}
					await audio.setMicVolume(Math.max(0, Math.min(100, Math.round(n))));
					emitMicOsd(audio);
					return buildStatus(audio);
				},
				status: () => handlers.status()
			},
			'mic'
		);

		return handlers;
	}
};

export default audioModule;
