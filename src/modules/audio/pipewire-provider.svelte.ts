/**
/**
 * Zero-Fork PipeWire Audio & Privacy Capability Provider (`src/modules/audio/pipewire-provider.svelte.ts`).
 *
 * Architecture:
 * - Single unified native `dist/native/pw-privacy` daemon (`libpipewire-0.3`): ZERO `libpulse`, ZERO
 *   `pactl` / `wpctl` shell-outs. One persistent NDJSON process provides:
 *   - audio state (`audio-snapshot`: sinks, sources, streams, recorders, cards/profiles/routes),
 *   - every audio mutation over stdin (`audio-set-volume`, `audio-set-mute`, `audio-set-default-*`,
 *     `audio-move-*`, `audio-set-card-profile`, `audio-set-port`),
 *   - mic level metering (`audio-mic-level`) and mono / RNNoise filter-chains (`audio-filter-state`),
 *   - camera & screen-share privacy (`privacy`).
 * - Microphone activity computed with ZERO forks directly from live `recorders`.
 * - Optional `pw-mon -N` camera/screen-share fallback when the native daemon is absent.
 * - ZERO import-time or constructor side effects; clean teardown in `stop()`.
 */

import { untrack } from 'svelte';
import type { BrowserContract } from './deps.types.ts';
import type {
	AudioBluetoothCodec,
	AudioCardInfo,
	AudioCardProfile,
	AudioContract,
	AudioEndpoint,
	AudioPortInfo,
	AudioPrivacyApp,
	AudioPrivacyState,
	AudioStreamInfo
} from './types.ts';
import { fileExistsSync, findProgramInPathSync, getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { classifyDevice } from '#ui';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';


const MONO_SINK_NAME = 'effect_input.sauce_mono';
const RNNOISE_SOURCE_NAME = 'effect_output.sauce_rnnoise';
const CHROMIUM_PRIVACY_RE =
	/(?:^|[\s._:/-])(helium|chromium|google[- ]chrome|chrome|brave|vivaldi|msedge|edge|opera|thorium|ungoogled-chromium|webrtc\s*voiceengine)(?:$|[\s._:/-])/i;

function isGenericBrowserPrivacyApp(
	app: Pick<AudioPrivacyApp, 'name' | 'appId' | 'iconName'>
): boolean {
	return [app.name, app.appId, app.iconName].some((val) =>
		Boolean(val && CHROMIUM_PRIVACY_RE.test(val))
	);
}

function isGenericFallbackPrivacyName(name: string, kind: 'mic' | 'camera' | 'screen'): boolean {
	const norm = name.trim().toLowerCase();
	if (kind === 'camera') return norm === 'video app' || norm === 'camera';
	if (kind === 'screen') return norm === 'video app' || norm === 'screen share';
	return false;
}

function findRnnoisePluginPath(): string | null {
	const dirs: string[] = [];
	const ladspaEnv = getEnv('LADSPA_PATH');
	if (ladspaEnv) {
		for (const part of ladspaEnv.split(':')) {
			const clean = part.trim();
			if (clean) dirs.push(clean);
		}
	}
	dirs.push(
		'/usr/lib/ladspa',
		'/usr/lib64/ladspa',
		'/usr/local/lib/ladspa',
		'/usr/lib/x86_64-linux-gnu/ladspa',
		'/usr/lib/aarch64-linux-gnu/ladspa'
	);
	for (const dir of dirs) {
		const candidate = `${dir.replace(/\/+$/, '')}/librnnoise_ladspa.so`;
		if (fileExistsSync(candidate)) return candidate;
	}
	return null;
}

interface PwAudioRouteMsg {
	index?: number;
	name?: string;
	description?: string;
	direction?: string;
	device?: number;
	available?: string | boolean;
	active?: boolean;
}

interface PwAudioProfileMsg {
	index?: number;
	name?: string;
	description?: string;
	available?: string | boolean;
}

interface PwAudioCardMsg {
	id: number;
	name?: string;
	description?: string;
	api?: string | null;
	isBluetooth?: boolean;
	activeProfileIndex?: number;
	activeProfileName?: string | null;
	profiles?: PwAudioProfileMsg[];
	routes?: PwAudioRouteMsg[];
}

interface PwAudioNodeMsg {
	id: number;
	name?: string;
	description?: string;
	volume?: number;
	muted?: boolean;
	channels?: number;
	corked?: boolean;
	cardIndex?: number;
	appName?: string;
	appId?: string | null;
	iconName?: string | null;
	mediaName?: string;
	audible?: boolean;
	pid?: number;
	formFactor?: string | null;
	endpointId?: number;
	isMonitor?: boolean;
}

interface PwAudioSnapshotMsg {
	event?: string;
	connected?: boolean;
	defaultSink?: string | null;
	defaultSource?: string | null;
	cards?: PwAudioCardMsg[];
	sinks?: PwAudioNodeMsg[];
	sources?: PwAudioNodeMsg[];
	streams?: PwAudioNodeMsg[];
	recorders?: PwAudioNodeMsg[];
}

interface ShellPwPrivacyAppMsg {
	name?: string;
	appId?: string | null;
	iconName?: string | null;
}

interface ShellPwPrivacyMsg {
	event?: string;
	cameraActive?: boolean;
	cameraBlocked?: boolean;
	cameraCanBlock?: boolean;
	cameraCanKill?: boolean;
	cameraApps?: ShellPwPrivacyAppMsg[];
	screenShareActive?: boolean;
	screenBlocked?: boolean;
	screenCanBlock?: boolean;
	screenShareApps?: ShellPwPrivacyAppMsg[];
}

interface PwNodeRecord {
	id: number;
	type: string;
	state: string;
	props: Record<string, string>;
}

interface PwLinkRecord {
	id: number;
	state: string;
	outputNodeId: number | null;
	inputNodeId: number | null;
}

function isCameraVideoSource(props: Record<string, string>): boolean {
	if (props['media.class'] !== 'Video/Source') return false;
	const role = (props['media.role'] ?? '').toLowerCase();
	const name = (props['node.name'] ?? '').toLowerCase();
	return (
		role === 'camera' ||
		name.startsWith('v4l2_input.') ||
		name.startsWith('libcamera_input.') ||
		Boolean(props['api.v4l2.path']) ||
		Boolean(props['api.libcamera.path'])
	);
}

function isScreenShareVideoSource(props: Record<string, string>): boolean {
	const mc = props['media.class'] ?? '';
	if (mc === 'Video/Source') {
		return !isCameraVideoSource(props);
	}
	if (mc === 'Stream/Output/Video') {
		const combined = `${props['node.name'] ?? ''} ${props['application.name'] ?? ''} ${props['media.name'] ?? ''} ${props['node.description'] ?? ''}`;
		return /xdg-desktop-portal|screencast|xdpw/i.test(combined);
	}
	return false;
}

function pickPwAppName(props: Record<string, string>): string {
	for (const key of ['application.name', 'node.description', 'media.name', 'node.name']) {
		const raw = (props[key] ?? '').trim();
		if (!raw) continue;
		const low = raw.toLowerCase();
		if (low === 'pipewire' || low === 'wireplumber') continue;
		return raw;
	}
	return '';
}

function isUserMicRecorder(rec: AudioStreamInfo): boolean {
	if (!rec.active) return false;
	/* Never bypass mic privacy using spoofable application.name / appId strings;
	 * only streams targeting a sink monitor source (isMonitor) are non-microphone captures. */
	if (rec.isMonitor) return false;
	return true;
}

function unquotePwValue(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function isAvailable(v: string | boolean | undefined): boolean {
	return v !== false && v !== 'no';
}

function mapCardMsg(card: PwAudioCardMsg): AudioCardInfo {
	const name = String(card.name ?? `card-${card.id}`).trim();
	const description = String(card.description || name).trim();
	const profiles: AudioCardProfile[] = Array.isArray(card.profiles)
		? card.profiles
				.filter((p) => p && typeof p.name === 'string' && p.name.trim().length > 0)
				.map((p) => ({
					name: String(p.name).trim(),
					description: String(p.description || p.name).trim(),
					available: isAvailable(p.available)
				}))
		: [];
	const activeName = card.activeProfileName ? String(card.activeProfileName).trim() : '';
	return {
		index: Number(card.id),
		name,
		description,
		activeProfile: activeName || null,
		isBluetooth: Boolean(card.isBluetooth),
		profiles
	};
}

function mapNodeToEndpoint(
	dev: PwAudioNodeMsg,
	role: 'sink' | 'source',
	defaultName: string | null,
	cardsById: Map<number, PwAudioCardMsg>
): AudioEndpoint {
	const nodeName = String(dev.name ?? '').trim();
	const friendly = String(dev.description || nodeName || `${role} ${dev.id}`).trim();
	const cardIndex =
		typeof dev.cardIndex === 'number' && Number.isFinite(dev.cardIndex) ? dev.cardIndex : undefined;
	const card = cardIndex !== undefined ? cardsById.get(cardIndex) : undefined;
	const isBluetooth = Boolean(card?.isBluetooth) || /^bluez_/i.test(nodeName);
	const classified = classifyDevice({
		name: friendly,
		nodeName,
		formFactor: typeof dev.formFactor === 'string' && dev.formFactor.trim() ? dev.formFactor.trim() : undefined,
		mediaRole: role,
		isBluetooth
	});
	const wantDir = role === 'sink' ? 'output' : 'input';
	const routes = (card?.routes ?? []).filter(
		(r) => r && typeof r.name === 'string' && r.name.trim().length > 0 && r.direction === wantDir
	);
	const ports: AudioPortInfo[] = routes.map((r) => ({
		name: String(r.name).trim(),
		description: String(r.description || r.name).trim(),
		available: isAvailable(r.available)
	}));
	const activeRoute = routes.find((r) => r.active);

	return {
		id: dev.id,
		name: friendly,
		nodeName,
		cardIndex,
		activePort: activeRoute?.name ? String(activeRoute.name).trim() : null,
		ports: ports.length > 0 ? ports : undefined,
		isDefault: Boolean(defaultName) && nodeName === defaultName,
		volume: typeof dev.volume === 'number' ? Math.max(0, Math.min(150, Math.round(dev.volume))) : 100,
		muted: Boolean(dev.muted),
		isBluetooth,
		icon: classified.icon,
		categoryLabel: classified.label,
		...(typeof dev.formFactor === 'string' && dev.formFactor.trim()
			? { formFactor: dev.formFactor.trim() }
			: {})
	};
}

function mapStreamMsg(msg: PwAudioNodeMsg): AudioStreamInfo {
	const appName = String(msg.appName || msg.mediaName || msg.description || msg.name || `Stream ${msg.id}`).trim();
	const mediaRaw = String(msg.mediaName ?? '').trim();
	const appId = typeof msg.appId === 'string' && msg.appId.trim() ? msg.appId.trim() : undefined;
	const iconName =
		typeof msg.iconName === 'string' && msg.iconName.trim() ? msg.iconName.trim() : null;
	const active = !msg.corked;
	const audible = typeof msg.audible === 'boolean' ? msg.audible : active;
	return {
		id: msg.id,
		name: appName,
		mediaName: mediaRaw && mediaRaw.toLowerCase() !== appName.toLowerCase() ? mediaRaw : undefined,
		...(appId ? { appId } : {}),
		iconName,
		...(typeof msg.pid === 'number' && Number.isInteger(msg.pid) && msg.pid > 0 ? { pid: msg.pid } : {}),
		volume:
			typeof msg.volume === 'number' && Number.isFinite(msg.volume)
				? Math.max(0, Math.min(150, Math.round(msg.volume)))
				: 100,
		muted: Boolean(msg.muted),
		active,
		audible,
		...(typeof msg.endpointId === 'number' && Number.isFinite(msg.endpointId)
			? { endpointId: msg.endpointId }
			: {}),
		...(typeof msg.isMonitor === 'boolean' ? { isMonitor: msg.isMonitor } : {})
	};
}

class PipeWireAudioProvider implements AudioContract {
	readonly id = 'pipewire';
	readonly apiVersion = HOST_API_VERSION;

	cards = $state.raw<AudioCardInfo[]>([]);
	sinks = $state.raw<AudioEndpoint[]>([]);
	sources = $state.raw<AudioEndpoint[]>([]);
	streams = $state.raw<AudioStreamInfo[]>([]);
	recorders = $state.raw<AudioStreamInfo[]>([]);
	volume = $state<number>(50);
	muted = $state<boolean>(false);
	micVolume = $state<number>(100);
	micMuted = $state<boolean>(false);
	monoAudio = $state<boolean>(false);
	overdriveEnabled = $state<boolean>(false);
	nativeHelperAvailable = $state<boolean>(false);
	btCodecs = $state.raw<Record<string, AudioBluetoothCodec[]>>({});
	btActiveCodec = $state.raw<Record<string, string | null>>({});
	micLevel = $state<number>(0);
	noiseSuppressionAvailable = $state<boolean>(false);
	noiseSuppression = $state<boolean>(false);
	privacy = $state.raw<AudioPrivacyState>({
		micActive: false,
		cameraActive: false,
		cameraBlocked: false,
		cameraCanBlock: false,
		cameraCanKill: false,
		screenShareActive: false,
		screenBlocked: false,
		screenCanBlock: false,
		apps: []
	});

	#ctx: ModuleContext;
	#privacyFlushTimer: ReturnType<typeof setTimeout> | null = null;
	#started = false;
	#browserRev = $state(0);
	#browserUnsubs: Array<() => void> = [];
	#stopBrowserEffect: (() => void) | null = null;
	#pwPrivacyDaemon: NdjsonDaemonHandle | null = null;
	#pwMonDaemon: NdjsonDaemonHandle | null = null;
	#usingNativeVideoPrivacy = false;
	#nativeVideoPrivacy: {
		cameraActive: boolean;
		cameraBlocked: boolean;
		cameraCanBlock: boolean;
		cameraCanKill: boolean;
		cameraApps: ShellPwPrivacyAppMsg[];
		screenShareActive: boolean;
		screenBlocked: boolean;
		screenCanBlock: boolean;
		screenShareApps: ShellPwPrivacyAppMsg[];
	} = {
		cameraActive: false,
		cameraBlocked: false,
		cameraCanBlock: false,
		cameraCanKill: false,
		cameraApps: [],
		screenShareActive: false,
		screenBlocked: false,
		screenCanBlock: false,
		screenShareApps: []
	};

	// Mono / noise-suppression filter-chain state (reported by `audio-filter-state`)
	#monoRestoreSink: string | null = null;
	#rnnoiseRestoreSource: string | null = null;
	#pendingMonoDefault = false;
	#pendingRnnoiseDefault = false;
	#rnnoisePluginPath: string | null = null;

	// Mic peak-detect meter state
	#micMeterActive = false;
	#micMeterSource: string | null = null;


	// Incremental `pw-mon -N` graph state for camera & screen-share privacy
	#pwNodes = new Map<number, PwNodeRecord>();
	#pwLinks = new Map<number, PwLinkRecord>();
	#pwCurrentOp: 'added' | 'changed' | 'removed' | null = null;
	#pwCurrentId: number | null = null;
	#pwCurrentType = '';
	#pwInProps = false;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	#getBrowser(): BrowserContract | undefined {
		void this.#browserRev;
		return this.#ctx.useOptional<BrowserContract>('browser');
	}

	get defaultSink(): AudioEndpoint | null {
		return this.sinks.find((s) => s.isDefault) ?? this.sinks[0] ?? null;
	}

	get defaultSource(): AudioEndpoint | null {
		return this.sources.find((s) => s.isDefault) ?? this.sources[0] ?? null;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		const rnnoisePath = findRnnoisePluginPath();
		this.#rnnoisePluginPath = rnnoisePath;
		this.noiseSuppressionAvailable = rnnoisePath !== null;

		const pwPrivacyBin = findNativeBinary('pw-privacy');
		if (pwPrivacyBin) {
			this.nativeHelperAvailable = true;
			this.#startNativeDaemon(pwPrivacyBin);
		} else {
			this.nativeHelperAvailable = false;
		}


		this.#syncVideoPrivacyWatcher();

		if (this.#ctx.on) {
			const bumpBrowser = () => {
				this.#browserRev += 1;
			};
			this.#browserUnsubs.push(this.#ctx.on('host:module-enabled', bumpBrowser));
			this.#browserUnsubs.push(this.#ctx.on('host:module-disabled', bumpBrowser));
			this.#browserUnsubs.push(this.#ctx.on('host:module-reloaded', bumpBrowser));
			this.#browserUnsubs.push(this.#ctx.on('host:started', bumpBrowser));
		}

		this.#stopBrowserEffect = $effect.root(() => {
			$effect(() => {
				const b = this.#getBrowser();
				void b?.connected;
				void b?.privacyEntries;
				untrack(() => {
					if (this.#started) this.#recomputePrivacy();
				});
			});
		});
	}

	/**
	 * Re-reads live `videoPrivacy` / `pwMonVideoPrivacy` config and (re)starts or stops the camera &
	 * screen-share privacy watcher without restarting the module. Called on `host:setting-changed`.
	 */
	applyConfig(): void {
		if (!this.#started) return;
		this.#syncVideoPrivacyWatcher();
	}

	#videoPrivacyWanted(): { enabled: boolean; pwMonFallback: boolean } {
		const cfg = this.#ctx.config as Record<string, unknown>;
		const off = cfg.videoPrivacy === false || cfg['video-privacy'] === false;
		const pwMon = cfg.pwMonVideoPrivacy === true || cfg['pw-mon-video-privacy'] === true;
		return { enabled: !off, pwMonFallback: pwMon };
	}

	#stopVideoPrivacyWatchers(): void {
		if (this.#pwMonDaemon) {
			this.#pwMonDaemon.stop();
			this.#pwMonDaemon = null;
		}
		this.#usingNativeVideoPrivacy = false;
	}

	#resetNativeVideoPrivacy(): void {
		this.#nativeVideoPrivacy = {
			cameraActive: false,
			cameraBlocked: false,
			cameraCanBlock: false,
			cameraCanKill: false,
			cameraApps: [],
			screenShareActive: false,
			screenBlocked: false,
			screenCanBlock: false,
			screenShareApps: []
		};
	}

	#syncVideoPrivacyWatcher(): void {
		// Camera & screen-share privacy is ENABLED BY DEFAULT via the unified native `pw-privacy` daemon
		// (binds ONLY video nodes in libpipewire-0.3 with zero `pw-mon` burst). The daemon itself always
		// runs for audio; this only gates whether its video-privacy data is consumed.
		const want = this.#videoPrivacyWanted();
		const nativeVideo = want.enabled && this.#pwPrivacyDaemon !== null;
		const wantPwMon = want.enabled && !nativeVideo && want.pwMonFallback;
		const curPwMon = this.#pwMonDaemon !== null;
		if (nativeVideo === this.#usingNativeVideoPrivacy && wantPwMon === curPwMon) return;
		this.#stopVideoPrivacyWatchers();
		this.#usingNativeVideoPrivacy = nativeVideo;
		if (wantPwMon) this.#startPwMonPrivacyWatcher();
		this.#recomputePrivacy();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		this.#stopBrowserEffect?.();
		this.#stopBrowserEffect = null;
		for (const unsub of this.#browserUnsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}

		if (this.#privacyFlushTimer !== null) {
			clearTimeout(this.#privacyFlushTimer);
			this.#privacyFlushTimer = null;
		}

		if (this.#pwPrivacyDaemon) {
			if (this.#micMeterActive) this.#pwPrivacyDaemon.sendLine('audio-stop-mic-meter');
			if (this.monoAudio) this.#pwPrivacyDaemon.sendLine('audio-set-mono 0');
			if (this.noiseSuppression) this.#pwPrivacyDaemon.sendLine('audio-set-rnnoise 0');
			this.#pwPrivacyDaemon.sendLine('audio-unsubscribe');
			this.#pwPrivacyDaemon.stop();
			this.#pwPrivacyDaemon = null;
		}
		this.monoAudio = false;
		this.noiseSuppression = false;
		this.#monoRestoreSink = null;
		this.#rnnoiseRestoreSource = null;
		this.#pendingMonoDefault = false;
		this.#pendingRnnoiseDefault = false;
		this.#micMeterActive = false;
		this.#micMeterSource = null;
		this.micLevel = 0;
		this.#stopVideoPrivacyWatchers();
		this.#resetNativeVideoPrivacy();


		this.#pwNodes.clear();
		this.#pwLinks.clear();
		if (this.#privacyFlushTimer !== null) {
			clearTimeout(this.#privacyFlushTimer);
			this.#privacyFlushTimer = null;
		}
	}

	/* ---------- Unified `pw-privacy` Audio NDJSON Handling ---------- */

	#send(line: string): void {
		this.#pwPrivacyDaemon?.sendLine(line);
	}

	#handleDaemonMessage(msg: Record<string, unknown>): void {
		switch (msg.event) {
			case 'audio-snapshot':
				this.#applyAudioSnapshot(msg as PwAudioSnapshotMsg);
				return;
			case 'audio-mic-level': {
				if (!this.#micMeterActive) return;
				const lvl = Number(msg.level);
				const raw = Number.isFinite(lvl) ? Math.max(0, Math.min(1, lvl)) : 0;
				// Daemon already emits a windowed, dB-mapped, smoothed level; the panel only
				// interpolates between 20 Hz samples. No extra thresholding or EMA here.
				this.micLevel = raw;
				return;
			}
			case 'audio-filter-state': {
				const mono = Boolean(msg.mono);
				const rnnoise = Boolean(msg.rnnoise);
				this.monoAudio = mono;
				this.noiseSuppression = rnnoise;
				if (mono && this.#pendingMonoDefault) {
					this.#pendingMonoDefault = false;
					this.#send(`audio-set-default-sink ${MONO_SINK_NAME}`);
				}
				if (!mono) this.#pendingMonoDefault = false;
				if (rnnoise && this.#pendingRnnoiseDefault) {
					this.#pendingRnnoiseDefault = false;
					this.#send(`audio-set-default-source ${RNNOISE_SOURCE_NAME}`);
				}
				if (!rnnoise) this.#pendingRnnoiseDefault = false;
				return;
			}
			case 'privacy':
				this.#applyNativeVideoPrivacy(msg as ShellPwPrivacyMsg);
				return;
			default:
				return;
		}
	}

	#applyAudioSnapshot(msg: PwAudioSnapshotMsg): void {
		if (msg.connected === false) this.micLevel = 0;

		const rawCards = Array.isArray(msg.cards) ? msg.cards : [];
		const rawSinks = Array.isArray(msg.sinks) ? msg.sinks : [];
		const rawSources = Array.isArray(msg.sources) ? msg.sources : [];
		const rawStreams = Array.isArray(msg.streams) ? msg.streams : [];
		const rawRecorders = Array.isArray(msg.recorders) ? msg.recorders : [];
		const defSinkName = msg.defaultSink ? String(msg.defaultSink) : null;
		const defSourceName = msg.defaultSource ? String(msg.defaultSource) : null;

		const cardsById = new Map<number, PwAudioCardMsg>();
		for (const c of rawCards) cardsById.set(Number(c.id), c);
		const nextCards = rawCards.map(mapCardMsg);

		const nextSinks: AudioEndpoint[] = [];
		for (const d of rawSinks) {
			if (!d.name || d.name === 'auto_null' || d.name.includes('dummy')) continue;
			nextSinks.push(mapNodeToEndpoint(d, 'sink', defSinkName, cardsById));
		}

		const nextSources: AudioEndpoint[] = [];
		for (const d of rawSources) {
			if (!d.name || d.name === 'auto_null' || d.name.endsWith('.monitor')) continue;
			nextSources.push(mapNodeToEndpoint(d, 'source', defSourceName, cardsById));
		}

		const nextStreams = rawStreams.map((s) => mapStreamMsg(s));
		const nextRecorders = rawRecorders
			.filter((r) => {
				const app = String(r.appName ?? '').trim().toLowerCase();
				const media = String(r.mediaName ?? '').trim().toLowerCase();
				if (media === 'sauce-audio-mic-meter') return false;
				if (app === 'shell-audio' && (!media || media === 'peak detect')) return false;
				return true;
			})
			.map((r) => ({ ...mapStreamMsg(r), isMonitor: Boolean(r.isMonitor) }));

		this.cards = nextCards;
		this.sinks = nextSinks;
		this.sources = nextSources;
		this.streams = nextStreams;
		this.recorders = nextRecorders;

		const defSink = nextSinks.find((s) => s.isDefault) ?? nextSinks[0] ?? null;
		if (defSink) {
			const reported = Math.max(0, Math.min(150, defSink.volume ?? this.volume));
			this.volume = reported;
			this.overdriveEnabled = reported > 100;
			this.muted = Boolean(defSink.muted);
		}

		const defSource = nextSources.find((s) => s.isDefault) ?? nextSources[0] ?? null;
		if (defSource) {
			this.micVolume = Math.max(0, Math.min(100, defSource.volume ?? this.micVolume));
			this.micMuted = Boolean(defSource.muted);
		}

		// Re-target active mic peak meter if default source changed
		if (this.#micMeterActive) {
			const nextSrc = defSource?.nodeName ?? null;
			if (nextSrc !== this.#micMeterSource) {
				this.#micMeterSource = nextSrc;
				this.#send(nextSrc ? `audio-start-mic-meter ${nextSrc}` : 'audio-start-mic-meter');
			}
		}

		// Bluetooth codecs map to card profiles (A2DP codec profiles / HFP) via `audio-set-card-profile`
		const nextCodecs: Record<string, AudioBluetoothCodec[]> = {};
		const nextActive: Record<string, string | null> = {};
		for (const card of nextCards) {
			if (!card.isBluetooth || !card.name) continue;
			nextCodecs[card.name] = card.profiles
				.filter((p) => p.available && p.name !== 'off')
				.map((p) => ({ name: p.name, description: p.description }));
			nextActive[card.name] = card.activeProfile;
		}
		if (JSON.stringify(nextCodecs) !== JSON.stringify(this.btCodecs)) this.btCodecs = nextCodecs;
		if (JSON.stringify(nextActive) !== JSON.stringify(this.btActiveCodec)) this.btActiveCodec = nextActive;

		this.#recomputePrivacy();
	}

	/* ---------- Unified Native `pw-privacy` Daemon (audio + video privacy) ---------- */

	#startNativeDaemon(binPath: string): void {
		this.#pwPrivacyDaemon = spawnNdjsonDaemon({
			argv: [binPath],
			initialBackoffMs: 600,
			maxBackoffMs: 8000,
			onStart: () => {
				this.#resetNativeVideoPrivacy();
				this.#recomputePrivacy();
				// First spawn runs before the handle is assigned; sendLine queues, so defer one microtask.
				queueMicrotask(() => {
					if (!this.#started) return;
					this.#send('audio-subscribe');
					if (this.#micMeterActive) {
						const src = this.#micMeterSource;
						this.#send(src ? `audio-start-mic-meter ${src}` : 'audio-start-mic-meter');
					}
				});
			},
			onMessage: (msg) => {
				if (!this.#started || !msg || typeof msg !== 'object') return;
				this.#handleDaemonMessage(msg as Record<string, unknown>);
			}
		});
	}

	#applyNativeVideoPrivacy(ev: ShellPwPrivacyMsg): void {
		this.#nativeVideoPrivacy = {
			cameraActive: Boolean(ev.cameraActive),
			cameraBlocked: Boolean(ev.cameraBlocked),
			cameraCanBlock: Boolean(ev.cameraCanBlock),
			cameraCanKill: Boolean(ev.cameraCanKill),
			cameraApps: Array.isArray(ev.cameraApps) ? ev.cameraApps : [],
			screenShareActive: Boolean(ev.screenShareActive),
			screenBlocked: Boolean(ev.screenBlocked),
			screenCanBlock: Boolean(ev.screenCanBlock),
			screenShareApps: Array.isArray(ev.screenShareApps) ? ev.screenShareApps : []
		};
		this.#recomputePrivacy();
	}


	/* ---------- Lightweight Event-Driven `pw-mon -N` Video Privacy Parser (Fallback) ---------- */

	#startPwMonPrivacyWatcher(): void {
		const pwMonBin = findProgramInPathSync('pw-mon');
		if (!pwMonBin) return;

		this.#pwMonDaemon = spawnNdjsonDaemon({
			argv: [pwMonBin, '-N'],
			rawLines: true,
			stdin: false,
			quitCommand: null,
			initialBackoffMs: 800,
			maxBackoffMs: 8000,
			onStart: () => {
				// Reset tracked graph cleanly on PipeWire restart
				this.#pwNodes.clear();
				this.#pwLinks.clear();
				this.#pwCurrentOp = null;
				this.#pwCurrentId = null;
				this.#pwCurrentType = '';
				this.#pwInProps = false;
				this.#schedulePrivacyFlush();
			},
			onMessage: (line: string) => {
				if (!this.#started) return;
				this.#ingestPwMonLine(String(line));
			}
		});
	}

	#ingestPwMonLine(rawLine: string): void {
		const headerMatch = rawLine.match(/^(added|changed|removed):\s*$/);
		if (headerMatch) {
			this.#pwCurrentOp = headerMatch[1] as 'added' | 'changed' | 'removed';
			this.#pwCurrentId = null;
			this.#pwCurrentType = '';
			this.#pwInProps = false;
			return;
		}

		if (!this.#pwCurrentOp) return;

		// Strip leading change-marker `*` used by `pw-mon` on changed fields
		const stripped = rawLine.startsWith('*') ? rawLine.slice(1) : rawLine;
		const trimmed = stripped.trim();
		if (!trimmed) return;

		if (trimmed.startsWith('id:')) {
			const id = Number(trimmed.slice(3).trim());
			if (!Number.isFinite(id)) return;
			this.#pwCurrentId = id;
			this.#pwInProps = false;

			if (this.#pwCurrentOp === 'removed') {
				const deletedNode = this.#pwNodes.delete(id);
				const deletedLink = this.#pwLinks.delete(id);
				if (deletedNode || deletedLink) {
					this.#schedulePrivacyFlush();
				}
			}
			return;
		}

		if (this.#pwCurrentId === null || this.#pwCurrentOp === 'removed') return;

		if (trimmed.startsWith('type:')) {
			this.#pwInProps = false;
			const typeStr = trimmed.slice(5).trim();
			this.#pwCurrentType = typeStr;
			if (typeStr.startsWith('PipeWire:Interface:Node')) {
				if (!this.#pwNodes.has(this.#pwCurrentId)) {
					this.#pwNodes.set(this.#pwCurrentId, {
						id: this.#pwCurrentId,
						type: 'Node',
						state: 'suspended',
						props: {}
					});
				}
			} else if (typeStr.startsWith('PipeWire:Interface:Link')) {
				if (!this.#pwLinks.has(this.#pwCurrentId)) {
					this.#pwLinks.set(this.#pwCurrentId, {
						id: this.#pwCurrentId,
						state: 'init',
						outputNodeId: null,
						inputNodeId: null
					});
				}
			}
			return;
		}

		if (trimmed === 'properties:') {
			this.#pwInProps = true;
			return;
		}

		const existingNode = this.#pwNodes.get(this.#pwCurrentId);
		const existingLink = this.#pwLinks.get(this.#pwCurrentId);

		if (this.#pwInProps) {
			const eqIdx = trimmed.indexOf('=');
			if (eqIdx > 0) {
				const key = trimmed.slice(0, eqIdx).trim();
				const val = unquotePwValue(trimmed.slice(eqIdx + 1));
				if (existingNode) {
					existingNode.props[key] = val;
					if (key === 'media.class' || key === 'media.role' || key === 'application.name' || key === 'node.name') {
						this.#schedulePrivacyFlush();
					}
				}
				return;
			}
			// Non `key = value` line exits properties section
			this.#pwInProps = false;
		}

		if (trimmed.startsWith('state:')) {
			const st = unquotePwValue(trimmed.slice(6)).toLowerCase();
			if (existingNode) {
				if (existingNode.state !== st) {
					existingNode.state = st;
					this.#schedulePrivacyFlush();
				}
			} else if (existingLink) {
				if (existingLink.state !== st) {
					existingLink.state = st;
					this.#schedulePrivacyFlush();
				}
			}
			return;
		}

		if (trimmed.startsWith('output-node-id:')) {
			const outId = Number(trimmed.slice('output-node-id:'.length).trim());
			if (Number.isFinite(outId)) {
				let link = existingLink;
				if (!link && (!this.#pwCurrentType || this.#pwCurrentType.startsWith('PipeWire:Interface:Link'))) {
					link = { id: this.#pwCurrentId, state: 'init', outputNodeId: null, inputNodeId: null };
					this.#pwLinks.set(this.#pwCurrentId, link);
				}
				if (link) {
					link.outputNodeId = outId;
					this.#schedulePrivacyFlush();
				}
			}
			return;
		}

		if (trimmed.startsWith('input-node-id:')) {
			const inId = Number(trimmed.slice('input-node-id:'.length).trim());
			if (Number.isFinite(inId)) {
				let link = existingLink;
				if (!link && (!this.#pwCurrentType || this.#pwCurrentType.startsWith('PipeWire:Interface:Link'))) {
					link = { id: this.#pwCurrentId, state: 'init', outputNodeId: null, inputNodeId: null };
					this.#pwLinks.set(this.#pwCurrentId, link);
				}
				if (link) {
					link.inputNodeId = inId;
					this.#schedulePrivacyFlush();
				}
			}
		}
	}

	#schedulePrivacyFlush(): void {
		if (!this.#started || this.#privacyFlushTimer !== null) return;
		this.#privacyFlushTimer = setTimeout(() => {
			this.#privacyFlushTimer = null;
			this.#recomputePrivacy();
		}, 50);
	}

	#recomputePrivacy(): void {
		const rawAppsByKind: Record<'mic' | 'camera' | 'screen', AudioPrivacyApp[]> = {
			mic: [],
			camera: [],
			screen: []
		};
		const pushRawApp = (app: AudioPrivacyApp) => {
			rawAppsByKind[app.kind].push(app);
		};

		// 1. Microphone activity directly from live `recorders` (ZERO forks!)
		let micActive = false;
		for (const rec of this.recorders) {
			if (!isUserMicRecorder(rec)) continue;
			micActive = true;
			pushRawApp({
				name: rec.name,
				appId: rec.appId,
				iconName: rec.iconName,
				kind: 'mic'
			});
		}

		// 2. Camera & ScreenShare activity (native `shell-pw-privacy` or fallback `pw-mon` graph)
		let cameraActive = false;
		let cameraBlocked = false;
		let cameraCanBlock = false;
		let cameraCanKill = false;
		let screenShareActive = false;
		let screenBlocked = false;
		let screenCanBlock = false;

		if (this.#usingNativeVideoPrivacy) {
			cameraActive = this.#nativeVideoPrivacy.cameraActive;
			cameraBlocked = this.#nativeVideoPrivacy.cameraBlocked;
			cameraCanBlock = this.#nativeVideoPrivacy.cameraCanBlock;
			cameraCanKill = this.#nativeVideoPrivacy.cameraCanKill;
			screenShareActive = this.#nativeVideoPrivacy.screenShareActive;
			screenBlocked = this.#nativeVideoPrivacy.screenBlocked;
			screenCanBlock = this.#nativeVideoPrivacy.screenCanBlock;
			for (const app of this.#nativeVideoPrivacy.cameraApps) {
				const name = String(app?.name ?? '').trim();
				if (!name) continue;
				pushRawApp({
					name,
					appId: app.appId ? String(app.appId).trim() : undefined,
					iconName: app.iconName ? String(app.iconName).trim() : null,
					kind: 'camera'
				});
			}
			for (const app of this.#nativeVideoPrivacy.screenShareApps) {
				const name = String(app?.name ?? '').trim();
				if (!name) continue;
				pushRawApp({
					name,
					appId: app.appId ? String(app.appId).trim() : undefined,
					iconName: app.iconName ? String(app.iconName).trim() : null,
					kind: 'screen'
				});
			}
		} else {
			const outgoingActiveLinks = new Map<number, PwLinkRecord[]>();
			for (const link of this.#pwLinks.values()) {
				if (link.state !== 'active' || link.outputNodeId === null || link.inputNodeId === null) continue;
				const list = outgoingActiveLinks.get(link.outputNodeId);
				if (list) list.push(link);
				else outgoingActiveLinks.set(link.outputNodeId, [link]);

				const outNode = this.#pwNodes.get(link.outputNodeId);
				const inNode = this.#pwNodes.get(link.inputNodeId);
				if (!outNode || !inNode) continue;

				const inClass = inNode.props['media.class'] ?? '';
				if (!inClass.startsWith('Stream/Input/Video')) continue;

				const consumerName = pickPwAppName(inNode.props) || 'Video App';
				const consumerAppId = inNode.props['application.process.binary'] || undefined;
				const consumerIcon = inNode.props['application.icon_name'] || null;

				if (isCameraVideoSource(outNode.props)) {
					cameraActive = true;
					pushRawApp({
						name: consumerName,
						appId: consumerAppId,
						iconName: consumerIcon,
						kind: 'camera'
					});
				} else if (isScreenShareVideoSource(outNode.props)) {
					screenShareActive = true;
					pushRawApp({
						name: consumerName,
						appId: consumerAppId,
						iconName: consumerIcon,
						kind: 'screen'
					});
				}
			}

			// Also catch running Video/Source nodes (e.g. compositor screencast or direct camera capture)
			for (const node of this.#pwNodes.values()) {
				if (node.state !== 'running') continue;
				if (isCameraVideoSource(node.props)) {
					cameraActive = true;
					const links = outgoingActiveLinks.get(node.id) ?? [];
					if (links.length === 0) {
						const fallbackName = pickPwAppName(node.props) || 'Camera';
						pushRawApp({ name: fallbackName, kind: 'camera' });
					}
				} else if (isScreenShareVideoSource(node.props)) {
					screenShareActive = true;
					const links = outgoingActiveLinks.get(node.id) ?? [];
					for (const l of links) {
						const consumer = l.inputNodeId !== null ? this.#pwNodes.get(l.inputNodeId) : undefined;
						if (consumer) {
							const name = pickPwAppName(consumer.props) || 'Screen Share';
							pushRawApp({
								name,
								appId: consumer.props['application.process.binary'] || undefined,
								iconName: consumer.props['application.icon_name'] || null,
								kind: 'screen'
							});
						}
					}
					if (links.length === 0) {
						pushRawApp({
							name: pickPwAppName(node.props) || 'Screen Share',
							kind: 'screen'
						});
					}
				}
			}
		}

		// 3. Enrich / replace generic browser entries using live BrowserContract privacyEntries
		const browser = this.#getBrowser();
		const browserEntries = browser?.connected ? (browser.privacyEntries ?? []) : [];
		const videoWanted = this.#videoPrivacyWanted().enabled;

		if (browserEntries.some((e) => e.mic)) micActive = true;
		if (videoWanted && browserEntries.some((e) => e.camera)) cameraActive = true;
		if (videoWanted && browserEntries.some((e) => e.screen)) screenShareActive = true;

		const apps: AudioPrivacyApp[] = [];
		const seen = new Set<string>();
		const pushApp = (app: AudioPrivacyApp) => {
			const key = `${app.kind}:${app.name.toLowerCase()}`;
			if (seen.has(key)) return;
			seen.add(key);
			apps.push(app);
		};

		for (const kind of ['mic', 'camera', 'screen'] as const) {
			const kindApps = rawAppsByKind[kind];
			const tabEntries = browserEntries.filter((e) => e[kind]);
			if (tabEntries.length === 0) {
				for (const app of kindApps) pushApp(app);
				continue;
			}
			for (const app of kindApps) {
				if (isGenericBrowserPrivacyApp(app) || isGenericFallbackPrivacyName(app.name, kind)) {
					continue;
				}
				pushApp(app);
			}
			for (const entry of tabEntries) {
				const siteName = (entry.siteName || entry.hostname || entry.origin || 'Helium').trim();
				if (!siteName) continue;
				pushApp({
					name: siteName,
					appId: entry.hostname || undefined,
					iconName: entry.iconPath ?? 'helium',
					kind
				});
			}
		}

		const prev = this.privacy;
		const appsUnchanged =
			prev.apps.length === apps.length &&
			prev.apps.every(
				(a, i) =>
					a.kind === apps[i].kind &&
					a.name === apps[i].name &&
					a.appId === apps[i].appId &&
					a.iconName === apps[i].iconName
			);
		if (
			prev.micActive === micActive &&
			prev.cameraActive === cameraActive &&
			Boolean(prev.cameraBlocked) === cameraBlocked &&
			Boolean(prev.cameraCanBlock) === cameraCanBlock &&
			Boolean(prev.cameraCanKill) === cameraCanKill &&
			prev.screenShareActive === screenShareActive &&
			Boolean(prev.screenBlocked) === screenBlocked &&
			Boolean(prev.screenCanBlock) === screenCanBlock &&
			appsUnchanged
		) {
			return;
		}

		this.privacy = {
			micActive,
			cameraActive,
			cameraBlocked,
			cameraCanBlock,
			cameraCanKill,
			screenShareActive,
			screenBlocked,
			screenCanBlock,
			apps
		};
	}

	/* ---------- Contract Mutation Methods (Zero-Fork via Daemon Stdin) ---------- */

	#resolveSinkSelector(sinkId: number | string): string {
		const found = this.sinks.find(
			(s) => String(s.id) === String(sinkId) || (s.nodeName && s.nodeName === String(sinkId))
		);
		return (found?.nodeName || String(sinkId)).replace(/[\r\n\s]/g, '');
	}

	#resolveSourceSelector(sourceId: number | string): string {
		const found = this.sources.find(
			(s) => String(s.id) === String(sourceId) || (s.nodeName && s.nodeName === String(sourceId))
		);
		return (found?.nodeName || String(sourceId)).replace(/[\r\n\s]/g, '');
	}

	async setVolume(percent: number): Promise<void> {
		const rounded = Math.round(percent);
		const clamped = Math.max(0, Math.min(150, Number.isFinite(rounded) ? rounded : 0));
		this.overdriveEnabled = clamped > 100;
		this.volume = clamped;
		this.#send(`audio-set-volume @DEFAULT_SINK@ ${clamped}`);
	}

	async adjustVolume(deltaPercent: number): Promise<void> {
		if (deltaPercent > 0 && this.muted) {
			this.muted = false;
			this.#send('audio-set-mute @DEFAULT_SINK@ 0');
		}
		const raw = this.volume + deltaPercent;
		// Hardware volume keys stop cleanly at 100% nominal ceiling unless already boosted in overdrive
		const cap = this.volume > 100 ? 150 : 100;
		const next = Math.max(0, Math.min(cap, Math.round(raw)));
		await this.setVolume(next);
	}

	async toggleMute(): Promise<void> {
		this.muted = !this.muted;
		this.#send('audio-set-mute @DEFAULT_SINK@ toggle');
	}

	async setDefaultSink(sinkId: number | string): Promise<void> {
		const target = this.#resolveSinkSelector(sinkId);
		if (!target) return;
		if (this.monoAudio && target !== MONO_SINK_NAME) {
			// Mono stays the default output; remember the physical sink to restore on toggle-off.
			this.#monoRestoreSink = target;
			return;
		}
		this.sinks = this.sinks.map((s) => ({
			...s,
			isDefault: String(s.id) === String(sinkId) || s.nodeName === target
		}));
		this.#send(`audio-set-default-sink ${target}`);
	}

	async setMicVolume(percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.micVolume = clamped;
		this.#send(`audio-set-volume @DEFAULT_SOURCE@ ${clamped}`);
	}

	async toggleMicMute(): Promise<void> {
		this.micMuted = !this.micMuted;
		this.#send('audio-set-mute @DEFAULT_SOURCE@ toggle');
	}

	async setDefaultSource(sourceId: number | string): Promise<void> {
		const target = this.#resolveSourceSelector(sourceId);
		if (!target) return;
		if (this.noiseSuppression && target !== RNNOISE_SOURCE_NAME) {
			this.#rnnoiseRestoreSource = target;
			return;
		}
		this.sources = this.sources.map((s) => ({
			...s,
			isDefault: String(s.id) === String(sourceId) || s.nodeName === target
		}));
		this.#send(`audio-set-default-source ${target}`);
	}

	async setStreamVolume(streamId: number | string, percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(150, Math.round(percent)));
		const idNum = Number(streamId);
		if (!Number.isFinite(idNum)) return;

		this.streams = this.streams.map((st) =>
			String(st.id) === String(streamId) ? { ...st, volume: clamped } : st
		);
		this.#send(`audio-set-volume ${Math.round(idNum)} ${clamped}`);
	}

	async toggleStreamMute(streamId: number | string): Promise<void> {
		const idNum = Number(streamId);
		if (!Number.isFinite(idNum)) return;

		this.streams = this.streams.map((st) =>
			String(st.id) === String(streamId) ? { ...st, muted: !st.muted } : st
		);
		this.#send(`audio-set-mute ${Math.round(idNum)} toggle`);
	}

	async moveStream(streamId: number | string, sinkId: number | string): Promise<void> {
		const idNum = Number(streamId);
		const sinkTarget = this.#resolveSinkSelector(sinkId);
		if (!Number.isFinite(idNum) || !sinkTarget) return;
		this.#send(`audio-move-stream ${Math.round(idNum)} ${sinkTarget}`);
	}

	async setRecorderVolume(recorderId: number | string, percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(150, Math.round(percent)));
		const idNum = Number(recorderId);
		if (!Number.isFinite(idNum)) return;

		this.recorders = this.recorders.map((rec) =>
			String(rec.id) === String(recorderId) ? { ...rec, volume: clamped } : rec
		);
		this.#send(`audio-set-volume ${Math.round(idNum)} ${clamped}`);
	}

	async toggleRecorderMute(recorderId: number | string): Promise<void> {
		const idNum = Number(recorderId);
		if (!Number.isFinite(idNum)) return;

		this.recorders = this.recorders.map((rec) =>
			String(rec.id) === String(recorderId) ? { ...rec, muted: !rec.muted } : rec
		);
		this.#send(`audio-set-mute ${Math.round(idNum)} toggle`);
	}

	async moveRecorder(recorderId: number | string, sourceId: number | string): Promise<void> {
		const idNum = Number(recorderId);
		const sourceTarget = this.#resolveSourceSelector(sourceId);
		if (!Number.isFinite(idNum) || !sourceTarget) return;
		this.#send(`audio-move-recorder ${Math.round(idNum)} ${sourceTarget}`);
	}

	async setCardProfile(cardIndex: number, profileName: string): Promise<void> {
		const idx = Math.round(Number(cardIndex));
		const cleanProfile = String(profileName ?? '').replace(/[\r\n\s]/g, '');
		if (!Number.isFinite(idx) || !cleanProfile) return;

		this.cards = this.cards.map((c) =>
			c.index === idx ? { ...c, activeProfile: cleanProfile } : c
		);
		this.#send(`audio-set-card-profile ${idx} ${cleanProfile}`);
	}

	async setSinkPort(sinkId: number | string, portName: string): Promise<void> {
		const target = this.#resolveSinkSelector(sinkId);
		const cleanPort = String(portName ?? '').replace(/[\r\n\s]/g, '');
		if (!target || !cleanPort) return;
		const ep = this.sinks.find((s) => String(s.id) === String(sinkId) || s.nodeName === target);
		if (ep?.cardIndex === undefined) return;
		const cardIndex = ep.cardIndex;

		this.sinks = this.sinks.map((s) => (s === ep ? { ...s, activePort: cleanPort } : s));
		this.#send(`audio-set-port ${cardIndex} ${cleanPort}`);
	}

	async setSourcePort(sourceId: number | string, portName: string): Promise<void> {
		const target = this.#resolveSourceSelector(sourceId);
		const cleanPort = String(portName ?? '').replace(/[\r\n\s]/g, '');
		if (!target || !cleanPort) return;
		const ep = this.sources.find((s) => String(s.id) === String(sourceId) || s.nodeName === target);
		if (ep?.cardIndex === undefined) return;
		const cardIndex = ep.cardIndex;

		this.sources = this.sources.map((s) => (s === ep ? { ...s, activePort: cleanPort } : s));
		this.#send(`audio-set-port ${cardIndex} ${cleanPort}`);
		if (this.#micMeterActive && this.#pwPrivacyDaemon) {
			this.micLevel = 0;
			this.#micMeterSource = target;
			this.#send(`audio-start-mic-meter ${target}`);
		}
	}

	async setMonoAudio(enabled: boolean): Promise<void> {
		if (!this.#pwPrivacyDaemon) return;

		if (!enabled) {
			const restore = this.#monoRestoreSink;
			this.#monoRestoreSink = null;
			this.#pendingMonoDefault = false;
			if (restore) this.#send(`audio-set-default-sink ${restore}`);
			this.#send('audio-set-mono 0');
			return;
		}

		if (this.monoAudio) return;

		// Remember the active physical sink (never remap on top of our own mono sink)
		const physical =
			this.sinks.find((s) => s.isDefault && s.nodeName !== MONO_SINK_NAME) ??
			this.sinks.find((s) => s.nodeName && s.nodeName !== MONO_SINK_NAME);
		if (!physical?.nodeName) return;
		this.#monoRestoreSink = physical.nodeName;
		this.#pendingMonoDefault = true;
		this.#send('audio-set-mono 1');
	}

	async setOverdrive(enabled: boolean): Promise<void> {
		this.overdriveEnabled = Boolean(enabled);
		if (!this.overdriveEnabled && this.volume > 100) {
			await this.setVolume(100);
		}
	}

	async listBluetoothCodecs(cardName: string): Promise<void> {
		// Codecs are card profiles, delivered in every `audio-snapshot`; ask for a fresh one.
		const clean = String(cardName ?? '').replace(/[\r\n\s]/g, '');
		if (!clean) return;
		this.#send('audio-refresh');
	}

	async setBluetoothCodec(cardName: string, codec: string): Promise<void> {
		const cleanCard = String(cardName ?? '').replace(/[\r\n\s]/g, '');
		const cleanCodec = String(codec ?? '').replace(/[\r\n\s]/g, '');
		if (!cleanCard || !cleanCodec) return;
		const card = this.cards.find((c) => c.name === cleanCard && c.isBluetooth);
		if (!card) return;
		await this.setCardProfile(card.index, cleanCodec);
	}

	setMicMeterActive(active: boolean): void {
		const next = Boolean(active);
		if (next === this.#micMeterActive) return;
		this.#micMeterActive = next;
		if (!next) {
			this.micLevel = 0;
			this.#micMeterSource = null;
			this.#send('audio-stop-mic-meter');
			return;
		}
		const src = this.defaultSource?.nodeName ?? null;
		this.#micMeterSource = src;
		this.#send(src ? `audio-start-mic-meter ${src}` : 'audio-start-mic-meter');
	}

	async setNoiseSuppression(enabled: boolean): Promise<void> {
		if (!this.noiseSuppressionAvailable || !this.#rnnoisePluginPath || !this.#pwPrivacyDaemon) return;

		if (!enabled) {
			const restore = this.#rnnoiseRestoreSource;
			this.#rnnoiseRestoreSource = null;
			this.#pendingRnnoiseDefault = false;
			if (restore) this.#send(`audio-set-default-source ${restore}`);
			this.#send('audio-set-rnnoise 0');
			return;
		}

		if (this.noiseSuppression) return;

		const physical =
			this.sources.find((s) => s.isDefault && s.nodeName !== RNNOISE_SOURCE_NAME) ??
			this.sources.find((s) => s.nodeName && s.nodeName !== RNNOISE_SOURCE_NAME);
		if (!physical?.nodeName) return;
		this.#rnnoiseRestoreSource = physical.nodeName;
		this.#pendingRnnoiseDefault = true;
		this.#send(`audio-set-rnnoise 1 ${this.#rnnoisePluginPath}`);
	}

	async setCameraBlocked(blocked: boolean): Promise<void> {
		if (!this.#usingNativeVideoPrivacy || !this.#pwPrivacyDaemon) return;
		this.#pwPrivacyDaemon.sendLine(blocked ? 'block-camera' : 'unblock-camera');
	}

	async toggleCameraBlock(): Promise<void> {
		await this.setCameraBlocked(!this.privacy.cameraBlocked);
	}

	async killCameraShare(): Promise<void> {
		if (!this.#usingNativeVideoPrivacy || !this.#pwPrivacyDaemon) return;
		this.#pwPrivacyDaemon.sendLine('kill-camera');
	}

	async setScreenBlocked(blocked: boolean): Promise<void> {
		if (!this.#usingNativeVideoPrivacy || !this.#pwPrivacyDaemon) return;
		this.#pwPrivacyDaemon.sendLine(blocked ? 'block-screen' : 'unblock-screen');
	}

	async toggleScreenBlock(): Promise<void> {
		await this.setScreenBlocked(!this.privacy.screenBlocked);
	}
}

/** Headless module for PipeWire / PulseAudio audio & privacy (`provides: 'audio'`). */
export const pipewireModule: ModuleBehavior = {
	probe(): boolean {
		return findNativeBinary('pw-privacy') !== null;
	},

	async start(ctx: ModuleContext) {
		const instance = new PipeWireAudioProvider(ctx);
		await instance.start();
		ctx.provide<AudioContract>('audio', instance);
		// Live settings: toggling `videoPrivacy` starts/stops the camera & screen-share watcher immediately.
		ctx.scope.add(
			ctx.on('host:setting-changed', (ev) => {
				if (ev.moduleId !== ctx.id) return;
				if (ev.key === 'videoPrivacy' || ev.key === 'video-privacy' || ev.key === 'pwMonVideoPrivacy' || ev.key === 'pw-mon-video-privacy') {
					instance.applyConfig();
				}
			})
		);
		ctx.scope.add(ctx.on('host:config-applied', () => instance.applyConfig()));
		const emitVolume = ctx.register?.('toast', {
			id: 'audio-volume',
			kind: 'meter',
			label: 'Volume',
			icon: 'volume_up',
			singleton: true
		});
		const emitOutput = ctx.register?.('toast', {
			id: 'audio-output',
			kind: 'info',
			label: 'Audio Output',
			icon: 'speaker',
			durationMs: 2100,
			singleton: true
		});
		const emitMic = ctx.register?.('toast', {
			id: 'audio-mic',
			kind: 'meter',
			label: 'Microphone',
			icon: 'mic',
			maxValue: 100,
			singleton: true
		});
		const sinkDeviceKey = (sink: AudioEndpoint | null): string | null => {
			if (!sink) return null;
			if (sink.isBluetooth) {
				if (typeof sink.cardIndex === 'number') return `bt-card:${sink.cardIndex}`;
				const mac = sink.nodeName?.match(/([0-9a-f]{2}[:_-]){5}[0-9a-f]{2}/i)?.[0];
				if (mac) return `bt-mac:${mac.toLowerCase().replace(/[_-]/g, ':')}`;
				return `bt-name:${sink.name.trim().toLowerCase()}`;
			}
			if (typeof sink.cardIndex === 'number') {
				return `card:${sink.cardIndex}:${sink.activePort ?? sink.name}`;
			}
			return `id:${sink.id}`;
		};
		let prevVol: { volume: number; muted: boolean } | null = null;
		let prevVolSinkId: string | number | null | undefined = undefined;
		let prevSinkKey: string | null | undefined = undefined;
		let prevMic: { volume: number; muted: boolean } | null = null;
		let prevMicSourceId: string | number | null | undefined = undefined;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const vol = instance.volume;
				const muted = instance.muted;
				const sinkId = instance.defaultSink?.id ?? null;
				const overdrive = instance.overdriveEnabled || vol > 100;
				if (
					prevVol !== null &&
					sinkId !== null &&
					prevVolSinkId === sinkId &&
					(prevVol.volume !== vol || prevVol.muted !== muted)
				) {
					const icon = muted || vol <= 0 ? 'volume_off' : vol < 50 ? 'volume_down' : 'volume_up';
					emitVolume?.({
						icon,
						value: muted ? 0 : vol,
						maxValue: overdrive ? 150 : 100,
						displayText: muted ? 'Muted' : `${Math.round(vol)}%`,
						muted,
						danger: !muted && vol > 100
					});
				}
				prevVol = { volume: vol, muted };
				if (sinkId !== null) prevVolSinkId = sinkId;
			});
			$effect(() => {
				const sink = instance.defaultSink;
				const key = sinkDeviceKey(sink);
				if (prevSinkKey !== undefined && key !== null && prevSinkKey !== key && sink?.name) {
					const icon = sink.isBluetooth || /headphone|headset/i.test(sink.name)
						? 'headphones'
						: /hdmi|displayport/i.test(sink.name)
							? 'tv'
							: 'speaker';
					emitOutput?.({
						icon,
						label: sink.name,
						displayText: sink.name
					});
				}
				if (key !== null) prevSinkKey = key;
			});
			$effect(() => {
				const micVol = instance.micVolume;
				const micMuted = instance.micMuted;
				const sourceId = instance.defaultSource?.id ?? null;
				if (
					prevMic !== null &&
					sourceId !== null &&
					prevMicSourceId === sourceId &&
					(prevMic.volume !== micVol || prevMic.muted !== micMuted)
				) {
					emitMic?.({
						icon: micMuted ? 'mic_off' : 'mic',
						value: micMuted ? 0 : micVol,
						displayText: micMuted ? 'Muted' : `${Math.round(micVol)}%`,
						muted: micMuted,
						danger: micMuted
					});
				}
				prevMic = { volume: micVol, muted: micMuted };
				if (sourceId !== null) prevMicSourceId = sourceId;
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default pipewireModule;
