/**
 * Uniform Audio Applet Module (`src/modules/audio/index.ts`).
 *
 * - Requires `'audio'`.
 * - Full IPC control (`volume`, `increment`, `decrement`, `mute`, `mic-mute`, `mono`, `status`, `streams`)
 *   plus `'mic'` IPC target (`mute`, `toggle`, `volume`, `status`).
 * - ZERO import-time side effects.
 */

import type { AudioContract, AudioEndpoint } from './deps.types.ts';
import { apps, icons, type DesktopAppInfo } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import {
	defineSettings,
	owned,
	type IpcActionMetaMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { pipewireModule } from './pipewire-provider.svelte.ts';
import { getStreamMediaBinding, startStreamMediaTracker } from './stream-media-tracker.svelte.ts';
import { audioInputModule } from './input/index.ts';
import { classifyDevice } from '#ui';

export interface ResolvedAppIcon {
	readonly kind: 'file' | 'theme' | 'mat';
	readonly value: string;
}

const STREAM_ICON_CACHE_MAX = 128;
const APP_INDEX_TTL_MS = 30_000;
const streamIconCache = new Map<string, ResolvedAppIcon>();
let appIndexCache: { at: number; byKey: Map<string, DesktopAppInfo> } | null = null;

function normIconToken(raw: string | null | undefined): string {
	const clean = String(raw ?? '').trim().replace(/\.desktop$/i, '').toLowerCase();
	if (!clean) return '';
	const last = clean.split('.').pop() ?? clean;
	return last.replace(/[-_](?:desktop|bin|wrapper)$/g, '');
}

function getAppLookupIndex(): Map<string, DesktopAppInfo> {
	const now = Date.now();
	if (appIndexCache && now - appIndexCache.at < APP_INDEX_TTL_MS) {
		return appIndexCache.byKey;
	}
	const byKey = new Map<string, DesktopAppInfo>();
	try {
		const list = apps.listAll?.() ?? apps.list();
		for (const app of list) {
			const keys: string[] = [
				app.id,
				app.id.replace(/\.desktop$/i, ''),
				app.startupWmClass ?? '',
				app.name,
				app.executable ? app.executable.split('/').pop() ?? '' : ''
			];
			for (const raw of keys) {
				const trimmed = raw.trim().toLowerCase();
				if (trimmed && !byKey.has(trimmed)) byKey.set(trimmed, app);
				const norm = normIconToken(raw);
				if (norm && !byKey.has(norm)) byKey.set(norm, app);
			}
		}
	} catch {
		// ignore in headless/test contexts
	}
	appIndexCache = { at: now, byKey };
	return byKey;
}

function asFileOrThemeIcon(raw: string | null | undefined): ResolvedAppIcon | null {
	const trimmed = String(raw ?? '').trim();
	if (!trimmed) return null;
	if (trimmed.startsWith('/') || trimmed.startsWith('file://')) {
		const filePath = trimmed.startsWith('file://') ? trimmed.slice(7) : trimmed;
		if (filePath && existsSync(filePath)) {
			return { kind: 'file', value: filePath };
		}
		return null;
	}
	const lower = trimmed.toLowerCase();
	const last = lower.split('.').pop() ?? lower;
	const base = normIconToken(trimmed);
	for (const cand of [trimmed, lower, last, base]) {
		if (cand && icons.exists(cand)) {
			return { kind: 'theme', value: cand };
		}
	}
	return null;
}

function findStreamDesktopApp(appId?: string, name?: string): DesktopAppInfo | null {
	const cleanId = String(appId ?? '').trim();
	if (cleanId) {
		for (const cand of [cleanId, cleanId.toLowerCase(), `${cleanId}.desktop`, `${cleanId.toLowerCase()}.desktop`]) {
			const hit = apps.find(cand);
			if (hit) return hit;
		}
	}
	const idx = getAppLookupIndex();
	for (const raw of [cleanId, name ?? '']) {
		const trimmed = raw.trim().toLowerCase();
		if (trimmed && idx.has(trimmed)) return idx.get(trimmed)!;
		const norm = normIconToken(raw);
		if (norm && idx.has(norm)) return idx.get(norm)!;
	}
	return null;
}

function fallbackMaterialForApp(hintBlob: string, role: 'playback' | 'capture'): string {
	if (role === 'capture') {
		if (/obs|screen|record|video|zoom|teams|meet|discord|vesktop/i.test(hintBlob)) return 'videocam';
		return 'mic';
	}
	if (/podcast|pocket casts/i.test(hintBlob)) {
		return 'podcasts';
	}
	if (
		/youtube music|apple music|soundcloud|bandcamp|qobuz|pandora|audiomack|mixcloud|last\.fm|iheart|tunein|radio|spotify|amberol|rhythmbox|clementine|elisa|audacious|mpd|music|tidal|deezer/i.test(
			hintBlob
		)
	) {
		return 'music_note';
	}
	if (
		/youtube|twitch|kick|netflix|disney|prime video|crunchyroll|vimeo|bilibili|niconico|dailymotion|plex|vlc|mpv|celluloid|totem|kodi|obs|kdenlive|blender/i.test(
			hintBlob
		)
	) {
		return 'smart_display';
	}
	if (/firefox|chrome|chromium|brave|vivaldi|zen|librewolf|epiphany|edge|opera|browser/i.test(hintBlob)) {
		return 'language';
	}
	if (/kitty|alacritty|foot|ghostty|wezterm|konsole|terminal|bash|zsh|fish/i.test(hintBlob)) {
		return 'terminal';
	}
	if (/discord|vesktop|teams|zoom|slack|telegram|signal|element|skype|mumble/i.test(hintBlob)) {
		return 'call';
	}
	if (/steam|lutris|heroic|wine|proton|retroarch|minecraft|godot|gamescope/i.test(hintBlob)) {
		return 'sports_esports';
	}
	return 'graphic_eq';
}

/**
 * Resolves a crisp application icon (file path, GTK icon theme name, or semantic Material fallback)
 * for an audio playback or recording stream.
 */
export function resolveStreamAppIcon(
	stream: { iconName?: string | null; appId?: string; name?: string },
	role: 'playback' | 'capture' = 'playback'
): ResolvedAppIcon {
	const key = `${role}|${stream.iconName ?? ''}|${stream.appId ?? ''}|${stream.name ?? ''}`;
	const cached = streamIconCache.get(key);
	if (cached) return cached;

	let resolved: ResolvedAppIcon | null = asFileOrThemeIcon(stream.iconName);

	if (!resolved) {
		const desktopApp = findStreamDesktopApp(stream.appId, stream.name);
		if (desktopApp) {
			resolved =
				asFileOrThemeIcon(desktopApp.iconPath) ??
				asFileOrThemeIcon(desktopApp.icon) ??
				(() => {
					for (const cand of desktopApp.iconNames ?? []) {
						const hit = asFileOrThemeIcon(cand);
						if (hit) return hit;
					}
					return null;
				})();
		}
	}

	if (!resolved) {
		const rawHints = [stream.appId, stream.name];
		for (const raw of rawHints) {
			const clean = String(raw ?? '').trim();
			if (!clean) continue;
			const slug = clean.toLowerCase().replace(/\s+/g, '-');
			const hit = asFileOrThemeIcon(clean) ?? asFileOrThemeIcon(slug);
			if (hit) {
				resolved = hit;
				break;
			}
		}
	}

	if (!resolved) {
		const hintBlob = `${stream.appId ?? ''} ${stream.name ?? ''} ${stream.iconName ?? ''}`;
		resolved = { kind: 'mat', value: fallbackMaterialForApp(hintBlob, role) };
	}

	if (streamIconCache.size >= STREAM_ICON_CACHE_MAX) streamIconCache.clear();
	streamIconCache.set(key, resolved);
	return resolved;
}

export interface AudioConfig {
	/** Volume step (%) for keyboard shortcuts, `shell audio increment|decrement`, and scroll wheel. */
	stepPercent?: number;
	/** Show the numeric volume percentage next to the bar pill icon. */
	showPercent?: boolean;
	/** Camera & screen-share privacy indicators (native PipeWire video-node watcher). Default on. */
	videoPrivacy?: boolean;
	/** Fall back to a `pw-mon` parser for video privacy when the native helper is absent. */
	pwMonVideoPrivacy?: boolean;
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

const AUDIO_IPC_META: IpcActionMetaMap = {
	volume: {
		label: 'Set Output Volume',
		description: 'Set default audio output volume percentage (0..150)',
		argsHint: '<0..150>',
		bindable: true,
		phrases: ['set volume', 'audio volume']
	},
	increment: {
		label: 'Volume Up',
		description: 'Increase output volume by step percent',
		argsHint: '[percent]',
		bindable: true,
		phrases: ['volume up', 'louder', 'increase volume']
	},
	decrement: {
		label: 'Volume Down',
		description: 'Decrease output volume by step percent',
		argsHint: '[percent]',
		bindable: true,
		phrases: ['volume down', 'quieter', 'decrease volume']
	},
	mute: {
		label: 'Output Mute',
		description: 'Mute, unmute, or toggle default audio output',
		argsHint: '[on|off|toggle]',
		bindable: true,
		phrases: ['mute audio', 'unmute audio', 'toggle mute']
	},
	'mic-mute': {
		label: 'Microphone Mute',
		description: 'Mute, unmute, or toggle default microphone input',
		argsHint: '[on|off|toggle]',
		bindable: true,
		phrases: ['mute mic', 'unmute mic', 'toggle mic mute']
	},
	mono: {
		label: 'Mono Audio',
		description: 'Enable, disable, or toggle mono audio downmix',
		argsHint: '[on|off|toggle]',
		bindable: true,
		phrases: ['toggle mono audio', 'mono audio']
	},
	status: {
		label: 'Audio Status',
		description: 'Report output/input volume, mute, active sinks, and privacy state',
		bindable: false
	},
	streams: {
		label: 'List Audio Streams',
		description: 'List active playback streams and their correlated media bindings',
		bindable: false
	}
};

const MIC_IPC_META: IpcActionMetaMap = {
	mute: {
		label: 'Microphone Mute',
		description: 'Mute, unmute, or toggle default microphone input',
		argsHint: '[on|off|toggle]',
		bindable: true,
		phrases: ['mute microphone', 'unmute microphone']
	},
	toggle: {
		label: 'Toggle Microphone Mute',
		description: 'Toggle default microphone mute state',
		bindable: true,
		phrases: ['toggle microphone']
	},
	volume: {
		label: 'Set Microphone Volume',
		description: 'Set default microphone input volume percentage (0..100)',
		argsHint: '<0..100>',
		bindable: true
	},
	status: {
		label: 'Microphone Status',
		description: 'Report current audio and microphone status',
		bindable: false
	}
};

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
				description: 'Output/input devices, per-app volume, card profiles, volume step, and microphone',
				icon: 'volume_up',
				order: 20,
				keywords: [
					'sound',
					'audio',
					'volume',
					'speaker',
					'speakers',
					'headphone',
					'microphone',
					'mic',
					'pipewire',
					'wireplumber',
					'overdrive',
					'mono',
					'privacy'
				],
				relatedPages: ['security-privacy/privacy', 'connectivity/bluetooth', 'accessibility/vision']
			}
		],
		groups: [
			{
				id: 'audio-volume-controls',
				page: 'hardware/sound',
				title: 'Volume Controls',
				description: 'How volume keys, the scroll wheel, and the bar indicator behave',
				order: 20,
				fields: [
					owned.slider('stepPercent', 5, {
						label: 'Volume Step',
						description: 'Percentage changed per volume key press, scroll-wheel notch, or `audio increment`',
						icon: 'tune',
						min: 1,
						max: 25,
						step: 1,
						unit: '%',
						keywords: ['volume', 'step', 'increment', 'scroll', 'keys', 'media keys', 'wheel', 'granularity']
					}),
					owned.toggle('showPercent', true, {
						label: 'Show Volume Percentage in Bar',
						description: 'Display the numeric volume level next to the speaker icon in the bar',
						icon: 'percent',
						keywords: ['volume', 'percent', 'bar', 'pill', 'label', 'indicator', 'number']
					})
				]
			},
			{
				id: 'audio-privacy-indicators',
				page: 'hardware/sound',
				title: 'Camera & Screen-Share Indicators',
				description: 'Detect apps using the camera or sharing your screen through PipeWire',
				order: 30,
				fields: [
					owned.toggle('videoPrivacy', true, {
						label: 'Camera & Screen-Share Indicators',
						description: 'Watch PipeWire video nodes and show a privacy indicator while an app uses the camera or shares the screen',
						icon: 'videocam',
						alsoIn: ['security-privacy/privacy'],
						keywords: ['privacy', 'camera', 'webcam', 'screen share', 'screencast', 'indicator', 'recording', 'pipewire']
					}),
					owned.toggle('pwMonVideoPrivacy', false, {
						label: 'Use pw-mon Fallback',
						description: 'Parse `pw-mon` output when the native privacy helper is not installed (slightly higher CPU use)',
						icon: 'memory',
						advanced: true,
						keywords: ['pw-mon', 'fallback', 'camera', 'privacy', 'pipewire', 'helper'],
						disabled: (values) => values.videoPrivacy === false
					})
				]
			}
		],
		panes: [
			{
				id: 'audio-output-panel',
				page: 'hardware/sound',
				title: 'Audio Output',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'output-device',
						title: 'Output Device',
						description: 'Select default speakers, headphones, or HDMI audio sink',
						keywords: ['audio', 'sound', 'output', 'sink', 'speakers', 'headphones']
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
			},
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
						keywords: ['microphone', 'mic', 'input', 'source', 'recording', 'sound', 'gain']
					},
					{
						id: 'microphone-mute',
						title: 'Mute Microphone',
						description: 'Mute or unmute the default capture device system-wide',
						keywords: ['microphone', 'mic', 'mute', 'privacy', 'input']
					},
					{
						id: 'recording-apps',
						title: 'Recording Apps',
						description: 'See which apps are capturing audio and route each stream to a microphone',
						keywords: ['microphone', 'recording', 'apps', 'streams', 'capture', 'route']
					},
					{
						id: 'noise-suppression',
						title: 'Noise Suppression',
						description: 'Filter background noise from microphone capture streams',
						keywords: ['microphone', 'noise', 'suppression', 'rnnoise', 'filter']
					}
				],
				load: () => import('./input/AudioInputPanel.svelte').then((m) => m.default)
			}
		]
	}),
	async start(ctx) {
		activeCtx = ctx;
		const stopPipewire = await pipewireModule.start?.(ctx as unknown as ModuleContext);
		const stopStreamMedia = startStreamMediaTracker(ctx as unknown as ModuleContext);
		const stopAudioInput = audioInputModule.start?.(ctx as any);
		ctx.scope.add(() => {
			if (typeof stopAudioInput === 'function') void stopAudioInput();
			stopStreamMedia();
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
			},
			streams() {
				const audio = getAudio();
				return audio.streams.map((st) => ({
					id: st.id,
					name: st.name,
					appId: st.appId,
					active: st.active,
					audible: st.audible,
					muted: st.muted,
					volume: st.volume,
					pid: st.pid,
					binding: getStreamMediaBinding(st.id)
				}));
			}
		};

		const micHandlers = {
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
		};

		if (typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(handlers, ctx?.id || 'audio', AUDIO_IPC_META);
			ctx.registerIpc(micHandlers, 'mic', MIC_IPC_META);
			const inputIpc =
				typeof audioInputModule.ipc === 'function'
					? (audioInputModule.ipc(ctx as any) as Record<string, any>)
					: null;
			if (inputIpc) {
				ctx.registerIpc(inputIpc, 'audio-input');
			}
			return {};
		}

		return handlers;
	}
};

export default audioModule;
