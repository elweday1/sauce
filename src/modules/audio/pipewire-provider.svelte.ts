/**
 * Zero-Fork PipeWire / PulseAudio Audio & Privacy Capability Provider (`src/providers/audio/pipewire.svelte.ts`).
 *
 * Architecture:
 * - Primary backend: persistent native `dist/native/shell-audio` (`libpulse` -> `pipewire-pulse`),
 *   giving 0.00% idle CPU and ZERO subprocess forks on every volume, sink, source, and stream event
 *   or mutation (`set-sink-volume`, `set-sink-mute`, `set-default-sink`, `set-source-*`, `set-stream-*`,
 *   `move-stream` all dispatched asynchronously over stdin pipe).
 * - Graceful `wpctl` fallback when `shell-audio` binary is not yet compiled.
 * - Real accessibility mono audio downmixing via Pulse/PipeWire `module-remap-sink`, tracking the
 *   loaded module ID and cleanly unloading on toggle-off or `stop()`.
 * - Real-time privacy indicators (`micActive`, `cameraActive`, `screenShareActive`, `apps`):
 *   - Microphone activity computed with ZERO forks directly from live `recorders`.
 *   - Camera & screen-share activity parsed incrementally in-process from a persistent `pw-mon -N`
 *     stream with auto-reconnect on PipeWire restarts (ZERO `pw-dump` forks!).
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
import { exec } from '#sys/process';
import { fileExistsSync, findProgramInPathSync, getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { classifyDevice } from '#ui';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';

async function execAsync(argv: string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) throw new Error(res.stderr || `Command exited with ${res.code}`);
	return res.stdout;
}

const MONO_SINK_NAME = 'shell_mono_downmix';
const RNNOISE_SOURCE_NAME = 'shell_rnnoise_source';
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

interface ShellAudioPortMsg {
	name?: string;
	description?: string;
	available?: boolean;
}

interface ShellAudioProfileMsg {
	name?: string;
	description?: string;
	available?: boolean;
}

interface ShellAudioCardMsg {
	index: number;
	name?: string;
	description?: string;
	activeProfile?: string | null;
	isBluetooth?: boolean;
	profiles?: ShellAudioProfileMsg[];
}

interface ShellAudioDeviceMsg {
	id?: number;
	index: number;
	card?: number | null;
	name: string;
	description?: string;
	volume?: number;
	muted?: boolean;
	activePort?: string | null;
	ports?: ShellAudioPortMsg[];
	isDefault?: boolean;
	isBluetooth?: boolean;
	formFactor?: string | null;
	iconName?: string | null;
	channels?: number;
}

interface ShellAudioStreamMsg {
	id?: number;
	index: number;
	appName?: string;
	appId?: string | null;
	mediaName?: string | null;
	iconName?: string | null;
	pid?: number;
	sinkIndex?: number;
	sourceIndex?: number;
	volume?: number;
	muted?: boolean;
	corked?: boolean;
	audible?: boolean;
	isMonitor?: boolean;
}

interface ShellAudioSnapshotMsg {
	event?: string;
	connected?: boolean;
	defaultSink?: string | null;
	defaultSource?: string | null;
	cards?: ShellAudioCardMsg[];
	sinks?: ShellAudioDeviceMsg[];
	sources?: ShellAudioDeviceMsg[];
	streams?: ShellAudioStreamMsg[];
	recorders?: ShellAudioStreamMsg[];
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

function mapCardMsg(card: ShellAudioCardMsg): AudioCardInfo {
	const name = String(card.name ?? `card-${card.index}`).trim();
	const description = String(card.description || name).trim();
	const profiles: AudioCardProfile[] = Array.isArray(card.profiles)
		? card.profiles
				.filter((p) => p && typeof p.name === 'string' && p.name.trim().length > 0)
				.map((p) => ({
					name: String(p.name).trim(),
					description: String(p.description || p.name).trim(),
					available: p.available !== false
				}))
		: [];
	return {
		index: Number(card.index),
		name,
		description,
		activeProfile: card.activeProfile ? String(card.activeProfile).trim() : null,
		isBluetooth: Boolean(card.isBluetooth),
		profiles
	};
}

function mapDeviceToEndpoint(dev: ShellAudioDeviceMsg, role: 'sink' | 'source'): AudioEndpoint {
	const nodeName = String(dev.name ?? '').trim();
	const friendly = String(dev.description || nodeName || `${role} ${dev.index}`).trim();
	const formFactor = dev.formFactor ? String(dev.formFactor).trim() : undefined;
	const isBluetooth = Boolean(dev.isBluetooth);
	const classified = classifyDevice({
		name: friendly,
		nodeName,
		iconHint: dev.iconName ?? undefined,
		formFactor,
		mediaRole: role,
		isBluetooth
	});
	const ports: AudioPortInfo[] = Array.isArray(dev.ports)
		? dev.ports
				.filter((p) => p && typeof p.name === 'string' && p.name.trim().length > 0)
				.map((p) => ({
					name: String(p.name).trim(),
					description: String(p.description || p.name).trim(),
					available: p.available !== false
				}))
		: [];

	return {
		id: dev.index,
		name: friendly,
		nodeName,
		cardIndex: typeof dev.card === 'number' && Number.isFinite(dev.card) ? dev.card : undefined,
		activePort: dev.activePort ? String(dev.activePort).trim() : null,
		ports: ports.length > 0 ? ports : undefined,
		isDefault: Boolean(dev.isDefault),
		volume: typeof dev.volume === 'number' ? Math.max(0, Math.min(150, Math.round(dev.volume))) : 100,
		muted: Boolean(dev.muted),
		isBluetooth,
		formFactor,
		icon: classified.icon,
		categoryLabel: classified.label
	};
}

function mapStreamMsg(msg: ShellAudioStreamMsg, isRecorder: boolean): AudioStreamInfo {
	const appName = String(msg.appName || msg.mediaName || `Stream ${msg.index}`).trim();
	const mediaRaw = String(msg.mediaName ?? '').trim();
	return {
		id: msg.index,
		name: appName,
		mediaName: mediaRaw && mediaRaw.toLowerCase() !== appName.toLowerCase() ? mediaRaw : undefined,
		appId: msg.appId ? String(msg.appId).trim() : undefined,
		iconName: msg.iconName ? String(msg.iconName).trim() : null,
		...(typeof msg.pid === 'number' && Number.isInteger(msg.pid) && msg.pid > 0 ? { pid: msg.pid } : {}),
		endpointId: isRecorder ? msg.sourceIndex : msg.sinkIndex,
		volume:
			typeof msg.volume === 'number' && Number.isFinite(msg.volume)
				? Math.max(0, Math.min(150, Math.round(msg.volume)))
				: 100,
		muted: Boolean(msg.muted),
		active: !msg.corked,
		...(typeof msg.audible === 'boolean' ? { audible: msg.audible } : {}),
		...(isRecorder ? { isMonitor: Boolean(msg.isMonitor) } : {})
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
	#audioDaemon: NdjsonDaemonHandle | null = null;
	#pwPrivacyDaemon: NdjsonDaemonHandle | null = null;
	#pwMonDaemon: NdjsonDaemonHandle | null = null;
	#usingNativeDaemon = false;
	#usingNativeVideoPrivacy = false;
	#hasPactlCache: boolean | null = null;
	#hasWpctlCache: boolean | null = null;

	#hasPactl(): boolean {
		return (this.#hasPactlCache ??= Boolean(findProgramInPathSync('pactl')));
	}

	#hasWpctl(): boolean {
		return (this.#hasWpctlCache ??= Boolean(findProgramInPathSync('wpctl')));
	}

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

	// Mono remap sink module tracking
	#monoModuleId: number | null = null;
	#monoMasterSink: string | null = null;
	#monoRebinding = false;

	// Noise suppression LADSPA source tracking
	#rnnoisePluginPath: string | null = null;
	#rnnoiseModuleId: number | null = null;
	#rnnoiseMasterSource: string | null = null;

	// Mic peak-detect meter state
	#micMeterActive = false;
	#micMeterSource: string | null = null;

	// Bluetooth codec query cache (cardName -> last activeProfile queried)
	#btCodecQueriedProfile = new Map<string, string>();

	// Pending libpulse load-module waiters
	#pendingModuleLoads: Array<{ module: string; resolve: (idx: number | null) => void }> = [];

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

		const audioBin = findNativeBinary('audio');
		if (audioBin) {
			this.#usingNativeDaemon = true;
			this.nativeHelperAvailable = true;
			this.#audioDaemon = spawnNdjsonDaemon({
				argv: [audioBin],
				initialBackoffMs: 500,
				maxBackoffMs: 8000,
				onMessage: (msg) => {
					if (!this.#started || !msg || typeof msg !== 'object') return;
					this.#handleAudioDaemonMessage(msg as ShellAudioSnapshotMsg & Record<string, unknown>);
				}
			});
		} else {
			this.#usingNativeDaemon = false;
			this.nativeHelperAvailable = false;
			await this.#refreshWpctlFallback();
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
		if (this.#pwPrivacyDaemon) {
			this.#pwPrivacyDaemon.stop();
			this.#pwPrivacyDaemon = null;
		}
		if (this.#pwMonDaemon) {
			this.#pwMonDaemon.stop();
			this.#pwMonDaemon = null;
		}
		this.#usingNativeVideoPrivacy = false;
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
		// Camera & screen-share privacy is enabled BY DEFAULT via the zero-idle-CPU native `shell-pw-privacy`
		// (binds ONLY video nodes in libpipewire-0.3 with zero `pw-mon` burst).
		const want = this.#videoPrivacyWanted();
		const running = this.#pwPrivacyDaemon !== null || this.#pwMonDaemon !== null;
		const pwPrivacyBin = want.enabled ? findNativeBinary('pw-privacy') : null;
		const nextMode = !want.enabled ? 'off' : pwPrivacyBin ? 'native' : want.pwMonFallback ? 'pw-mon' : 'off';
		const curMode = this.#pwPrivacyDaemon ? 'native' : this.#pwMonDaemon ? 'pw-mon' : 'off';
		if (running && nextMode === curMode) return;
		this.#stopVideoPrivacyWatchers();
		if (nextMode === 'native' && pwPrivacyBin) this.#startNativeVideoPrivacyWatcher(pwPrivacyBin);
		else if (nextMode === 'pw-mon') this.#startPwMonPrivacyWatcher();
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

		if (this.#audioDaemon) {
			if (this.#micMeterActive) {
				this.#audioDaemon.sendLine('stop-mic-meter');
			}
			if (this.#monoModuleId !== null) {
				this.#audioDaemon.sendLine(`unload-module ${this.#monoModuleId}`);
				this.#monoModuleId = null;
				this.#monoMasterSink = null;
				this.monoAudio = false;
			}
			if (this.#rnnoiseModuleId !== null) {
				this.#audioDaemon.sendLine(`unload-module ${this.#rnnoiseModuleId}`);
				this.#rnnoiseModuleId = null;
				this.#rnnoiseMasterSource = null;
				this.noiseSuppression = false;
			}
			this.#audioDaemon.stop();
			this.#audioDaemon = null;
		}
		this.#micMeterActive = false;
		this.#micMeterSource = null;
		this.micLevel = 0;
		for (const waiter of this.#pendingModuleLoads.splice(0)) {
			waiter.resolve(null);
		}
		this.#btCodecQueriedProfile.clear();
		this.#stopVideoPrivacyWatchers();

		// Cleanly unload any mono remap / rnnoise module we created (fallback if daemon already exited)
		if (this.#monoModuleId !== null) {
			const modId = this.#monoModuleId;
			this.#monoModuleId = null;
			this.monoAudio = false;
			if (this.#hasPactl()) {
				void execAsync(['pactl', 'unload-module', String(modId)]).catch(() => {});
			}
		}
		if (this.#rnnoiseModuleId !== null) {
			const modId = this.#rnnoiseModuleId;
			this.#rnnoiseModuleId = null;
			this.noiseSuppression = false;
			if (this.#hasPactl()) {
				void execAsync(['pactl', 'unload-module', String(modId)]).catch(() => {});
			}
		}

		this.#hasPactlCache = null;
		this.#hasWpctlCache = null;

		this.#pwNodes.clear();
		this.#pwLinks.clear();
		if (this.#privacyFlushTimer !== null) {
			clearTimeout(this.#privacyFlushTimer);
			this.#privacyFlushTimer = null;
		}
	}

	/* ---------- `shell-audio` NDJSON Snapshot Handling ---------- */

	#handleAudioDaemonMessage(msg: ShellAudioSnapshotMsg & Record<string, unknown>): void {
		if (msg.event === 'disconnected') {
			this.micLevel = 0;
			return;
		}
		if (msg.event === 'stream-activity') {
			if (typeof msg.index === 'number' && typeof msg.audible === 'boolean') {
				const idx = this.streams.findIndex((s) => s.id === msg.index);
				if (idx >= 0 && this.streams[idx].audible !== msg.audible) {
					const next = this.streams.slice();
					next[idx] = { ...next[idx], audible: msg.audible };
					this.streams = next;
				}
			}
			return;
		}
		if (msg.event === 'mic-level') {
			if (this.#micMeterActive) {
				const lvl = Number(msg.level);
				const raw = Number.isFinite(lvl) ? Math.max(0, Math.min(1, lvl)) : 0;
				const prev = this.micLevel;
				// Smooth asymmetric attack/release EMA so VU meters never jitter
				const alpha = raw > prev ? 0.35 : 0.14;
				const smoothed = prev + (raw - prev) * alpha;
				this.micLevel = smoothed < 0.008 ? 0 : smoothed;
			}
			return;
		}
		if (msg.event === 'module-loaded') {
			const modName = String(msg.module ?? '');
			const idx = Number(msg.index);
			const resolved = Number.isFinite(idx) && idx >= 0 ? idx : null;
			const pos = this.#pendingModuleLoads.findIndex((w) => w.module === modName);
			if (pos >= 0) {
				const [waiter] = this.#pendingModuleLoads.splice(pos, 1);
				waiter.resolve(resolved);
			}
			return;
		}
		if (msg.event === 'bt-codecs') {
			const card = String(msg.card ?? '');
			if (!card) return;
			if (msg.ok && typeof msg.response === 'string' && msg.response.trim()) {
				try {
					const parsed = JSON.parse(msg.response);
					if (Array.isArray(parsed)) {
						const list: AudioBluetoothCodec[] = parsed
							.filter(
								(c: unknown): c is { name: string; description?: unknown } =>
									Boolean(c) &&
									typeof c === 'object' &&
									typeof (c as { name?: unknown }).name === 'string' &&
									(c as { name: string }).name.trim().length > 0
							)
							.map((c) => ({
								name: c.name,
								description: typeof c.description === 'string' && c.description ? c.description : c.name
							}));
						this.btCodecs = { ...this.btCodecs, [card]: list };
					}
				} catch {
					// ignore malformed codec JSON
				}
			}
			return;
		}
		if (msg.event === 'bt-codec') {
			const card = String(msg.card ?? '');
			if (!card) return;
			if (msg.ok && typeof msg.response === 'string' && msg.response.trim()) {
				let codec: string | null = null;
				try {
					const parsed = JSON.parse(msg.response);
					if (typeof parsed === 'string' && parsed.trim()) codec = parsed.trim();
				} catch {
					codec = msg.response.trim().replace(/^"|"$/g, '') || null;
				}
				this.btActiveCodec = { ...this.btActiveCodec, [card]: codec };
			}
			return;
		}
		if (msg.event !== 'snapshot') return;

		const rawCards = Array.isArray(msg.cards) ? msg.cards : [];
		const rawSinks = Array.isArray(msg.sinks) ? msg.sinks : [];
		const rawSources = Array.isArray(msg.sources) ? msg.sources : [];
		const rawStreams = Array.isArray(msg.streams) ? msg.streams : [];
		const rawRecorders = Array.isArray(msg.recorders) ? msg.recorders : [];

		const nextCards = rawCards.map(mapCardMsg);

		const nextSinks: AudioEndpoint[] = [];
		for (const d of rawSinks) {
			if (!d.name || d.name === 'auto_null' || d.name.includes('dummy')) continue;
			nextSinks.push(mapDeviceToEndpoint(d, 'sink'));
		}

		const nextSources: AudioEndpoint[] = [];
		for (const d of rawSources) {
			if (!d.name || d.name === 'auto_null' || d.name.endsWith('.monitor')) continue;
			nextSources.push(mapDeviceToEndpoint(d, 'source'));
		}

		const nextStreams = rawStreams.map((s) => mapStreamMsg(s, false));
		const nextRecorders = rawRecorders.map((r) => mapStreamMsg(r, true));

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

		// Sync monoAudio flag & follow default-sink changes so mono never stays pinned to an old master
		if (this.#monoModuleId !== null && !this.#monoRebinding) {
			const hasMonoSink = nextSinks.some((s) => s.nodeName === MONO_SINK_NAME);
			const masterStillPresent = this.#monoMasterSink
				? nextSinks.some((s) => s.nodeName === this.#monoMasterSink)
				: false;
			const switchedToOtherPhysical =
				Boolean(defSink?.nodeName) && defSink!.nodeName !== MONO_SINK_NAME;

			if (!hasMonoSink) {
				this.#monoModuleId = null;
				this.#monoMasterSink = null;
				this.monoAudio = false;
			} else if (switchedToOtherPhysical && defSink?.nodeName) {
				void this.#rebindMonoToMaster(defSink.nodeName);
			} else if (!masterStillPresent) {
				const fallbackPhysical = nextSinks.find(
					(s) => s.nodeName && s.nodeName !== MONO_SINK_NAME
				);
				if (fallbackPhysical?.nodeName) {
					void this.#rebindMonoToMaster(fallbackPhysical.nodeName);
				}
			}
		}

		// Sync noiseSuppression flag if our LADSPA source was externally removed
		if (
			this.#rnnoiseModuleId !== null &&
			!nextSources.some((s) => s.nodeName === RNNOISE_SOURCE_NAME)
		) {
			this.#rnnoiseModuleId = null;
			this.#rnnoiseMasterSource = null;
			this.noiseSuppression = false;
		}

		// Re-target active mic peak meter if default source changed
		if (this.#micMeterActive && this.#audioDaemon) {
			const nextSrc = defSource?.nodeName ?? null;
			if (nextSrc !== this.#micMeterSource) {
				this.#micMeterSource = nextSrc;
				this.#audioDaemon.sendLine(nextSrc ? `start-mic-meter ${nextSrc}` : 'start-mic-meter');
			}
		}

		// Auto-query A2DP codecs for active Bluetooth cards when card or activeProfile changes
		if (this.#audioDaemon) {
			const seenBt = new Set<string>();
			for (const card of nextCards) {
				if (!card.isBluetooth || !card.name) continue;
				seenBt.add(card.name);
				const prof = card.activeProfile ?? '';
				if (this.#btCodecQueriedProfile.get(card.name) !== prof) {
					this.#btCodecQueriedProfile.set(card.name, prof);
					if (prof.includes('a2dp')) {
						this.#audioDaemon.sendLine(`bt-list-codecs ${card.name}`);
					}
				}
			}
			for (const cachedCard of this.#btCodecQueriedProfile.keys()) {
				if (!seenBt.has(cachedCard)) {
					this.#btCodecQueriedProfile.delete(cachedCard);
				}
			}
		}

		this.#recomputePrivacy();
	}

	/* ---------- Native Zero-Idle-CPU `shell-pw-privacy` Video Privacy Watcher ---------- */

	#startNativeVideoPrivacyWatcher(binPath: string): void {
		this.#usingNativeVideoPrivacy = true;
		this.#pwPrivacyDaemon = spawnNdjsonDaemon({
			argv: [binPath],
			initialBackoffMs: 600,
			maxBackoffMs: 8000,
			onStart: () => {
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
				this.#recomputePrivacy();
			},
			onMessage: (msg) => {
				if (!this.#started || !msg || typeof msg !== 'object') return;
				const ev = msg as ShellPwPrivacyMsg;
				if (ev.event !== 'privacy') return;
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
		});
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

	/* ---------- `wpctl` Fallback (when `shell-audio` binary is absent) ---------- */

	async #refreshWpctlFallback(): Promise<void> {
		if (!this.#started || !this.#hasWpctl()) return;
		try {
			const [sinkOut, srcOut] = await Promise.all([
				execAsync(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']).catch(() => ''),
				execAsync(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SOURCE@']).catch(() => '')
			]);
			if (!this.#started) return;
			const vm = sinkOut.match(/Volume:\s*([0-9.]+)/);
			if (vm) {
				const maxVol = this.overdriveEnabled ? 150 : 100;
				this.volume = Math.max(0, Math.min(maxVol, Math.round(Number(vm[1]) * 100)));
				this.muted = sinkOut.includes('[MUTED]');
			}
			const sm = srcOut.match(/Volume:\s*([0-9.]+)/);
			if (sm) {
				this.micVolume = Math.max(0, Math.min(100, Math.round(Number(sm[1]) * 100)));
				this.micMuted = srcOut.includes('[MUTED]');
			}
		} catch {
			// ignore
		}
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
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-sink-volume @DEFAULT_SINK@ ${clamped}`);
			return;
		}
		const limit = clamped > 100 ? '1.5' : '1.0';
		await execAsync(['wpctl', 'set-volume', '-l', limit, '@DEFAULT_AUDIO_SINK@', `${clamped}%`]).catch(
			() => {}
		);
	}

	async adjustVolume(deltaPercent: number): Promise<void> {
		if (deltaPercent > 0 && this.muted) {
			this.muted = false;
			if (this.#usingNativeDaemon && this.#audioDaemon) {
				this.#audioDaemon.sendLine('set-sink-mute @DEFAULT_SINK@ 0');
			} else {
				void execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', '0']).catch(() => {});
			}
		}
		const raw = this.volume + deltaPercent;
		// Hardware volume keys stop cleanly at 100% nominal ceiling unless already boosted in overdrive
		const cap = this.volume > 100 ? 150 : 100;
		const next = Math.max(0, Math.min(cap, Math.round(raw)));
		await this.setVolume(next);
	}

	async toggleMute(): Promise<void> {
		this.muted = !this.muted;
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine('set-sink-mute @DEFAULT_SINK@ toggle');
			return;
		}
		await execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', 'toggle']).catch(() => {});
	}

	async setDefaultSink(sinkId: number | string): Promise<void> {
		const target = this.#resolveSinkSelector(sinkId);
		if (!target) return;
		if (this.monoAudio && this.#monoModuleId !== null && target !== MONO_SINK_NAME) {
			await this.#rebindMonoToMaster(target);
			return;
		}
		this.sinks = this.sinks.map((s) => ({
			...s,
			isDefault: String(s.id) === String(sinkId) || s.nodeName === target
		}));
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-default-sink ${target}`);
			return;
		}
		await execAsync(['wpctl', 'set-default', String(sinkId)]).catch(() => {});
	}

	async setMicVolume(percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.micVolume = clamped;
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-source-volume @DEFAULT_SOURCE@ ${clamped}`);
			return;
		}
		await execAsync(['wpctl', 'set-volume', '-l', '1.0', '@DEFAULT_AUDIO_SOURCE@', `${clamped}%`]).catch(
			() => {}
		);
	}

	async toggleMicMute(): Promise<void> {
		this.micMuted = !this.micMuted;
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine('set-source-mute @DEFAULT_SOURCE@ toggle');
			return;
		}
		await execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SOURCE@', 'toggle']).catch(() => {});
	}

	async setDefaultSource(sourceId: number | string): Promise<void> {
		const target = this.#resolveSourceSelector(sourceId);
		if (!target) return;
		this.sources = this.sources.map((s) => ({
			...s,
			isDefault: String(s.id) === String(sourceId) || s.nodeName === target
		}));
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-default-source ${target}`);
			return;
		}
		await execAsync(['wpctl', 'set-default', String(sourceId)]).catch(() => {});
	}

	async setStreamVolume(streamId: number | string, percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(150, Math.round(percent)));
		const idNum = Number(streamId);
		if (!Number.isFinite(idNum)) return;

		this.streams = this.streams.map((st) =>
			String(st.id) === String(streamId) ? { ...st, volume: clamped } : st
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-stream-volume ${Math.round(idNum)} ${clamped}`);
			return;
		}
		await execAsync(['wpctl', 'set-volume', String(Math.round(idNum)), `${clamped}%`]).catch(() => {});
	}

	async toggleStreamMute(streamId: number | string): Promise<void> {
		const idNum = Number(streamId);
		if (!Number.isFinite(idNum)) return;

		this.streams = this.streams.map((st) =>
			String(st.id) === String(streamId) ? { ...st, muted: !st.muted } : st
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-stream-mute ${Math.round(idNum)} toggle`);
			return;
		}
		await execAsync(['wpctl', 'set-mute', String(Math.round(idNum)), 'toggle']).catch(() => {});
	}

	async moveStream(streamId: number | string, sinkId: number | string): Promise<void> {
		const idNum = Number(streamId);
		const sinkTarget = this.#resolveSinkSelector(sinkId);
		if (!Number.isFinite(idNum) || !sinkTarget) return;

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`move-stream ${Math.round(idNum)} ${sinkTarget}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'move-sink-input', String(Math.round(idNum)), sinkTarget]).catch(
				() => {}
			);
		}
	}

	async setRecorderVolume(recorderId: number | string, percent: number): Promise<void> {
		if (!Number.isFinite(percent)) return;
		const clamped = Math.max(0, Math.min(150, Math.round(percent)));
		const idNum = Number(recorderId);
		if (!Number.isFinite(idNum)) return;

		this.recorders = this.recorders.map((rec) =>
			String(rec.id) === String(recorderId) ? { ...rec, volume: clamped } : rec
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-recorder-volume ${Math.round(idNum)} ${clamped}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-source-output-volume', String(Math.round(idNum)), `${clamped}%`]).catch(
				() => {}
			);
		}
	}

	async toggleRecorderMute(recorderId: number | string): Promise<void> {
		const idNum = Number(recorderId);
		if (!Number.isFinite(idNum)) return;

		this.recorders = this.recorders.map((rec) =>
			String(rec.id) === String(recorderId) ? { ...rec, muted: !rec.muted } : rec
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-recorder-mute ${Math.round(idNum)} toggle`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-source-output-mute', String(Math.round(idNum)), 'toggle']).catch(
				() => {}
			);
		}
	}

	async moveRecorder(recorderId: number | string, sourceId: number | string): Promise<void> {
		const idNum = Number(recorderId);
		const sourceTarget = this.#resolveSourceSelector(sourceId);
		if (!Number.isFinite(idNum) || !sourceTarget) return;

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`move-recorder ${Math.round(idNum)} ${sourceTarget}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'move-source-output', String(Math.round(idNum)), sourceTarget]).catch(
				() => {}
			);
		}
	}

	async setCardProfile(cardIndex: number, profileName: string): Promise<void> {
		const idx = Math.round(Number(cardIndex));
		const cleanProfile = String(profileName ?? '').replace(/[\r\n]/g, '').trim();
		if (!Number.isFinite(idx) || !cleanProfile) return;

		this.cards = this.cards.map((c) =>
			c.index === idx ? { ...c, activeProfile: cleanProfile } : c
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-card-profile ${idx} ${cleanProfile}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-card-profile', String(idx), cleanProfile]).catch(() => {});
		}
	}

	async setSinkPort(sinkId: number | string, portName: string): Promise<void> {
		const target = this.#resolveSinkSelector(sinkId);
		const cleanPort = String(portName ?? '').replace(/[\r\n]/g, '').trim();
		if (!target || !cleanPort) return;

		this.sinks = this.sinks.map((s) =>
			String(s.id) === String(sinkId) || s.nodeName === target ? { ...s, activePort: cleanPort } : s
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-sink-port ${target} ${cleanPort}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-sink-port', target, cleanPort]).catch(() => {});
		}
	}

	async setSourcePort(sourceId: number | string, portName: string): Promise<void> {
		const target = this.#resolveSourceSelector(sourceId);
		const cleanPort = String(portName ?? '').replace(/[\r\n]/g, '').trim();
		if (!target || !cleanPort) return;

		this.sources = this.sources.map((s) =>
			String(s.id) === String(sourceId) || s.nodeName === target ? { ...s, activePort: cleanPort } : s
		);

		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-source-port ${target} ${cleanPort}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-source-port', target, cleanPort]).catch(() => {});
		}
	}

	async #loadPulseModule(moduleName: string, args: string[]): Promise<number | null> {
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			return new Promise<number | null>((resolve) => {
				let settled = false;
				const finish = (idx: number | null) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(idx);
				};
				const waiter = { module: moduleName, resolve: finish };
				const timer = setTimeout(() => {
					const pos = this.#pendingModuleLoads.indexOf(waiter);
					if (pos >= 0) this.#pendingModuleLoads.splice(pos, 1);
					finish(null);
				}, 3000);
				this.#pendingModuleLoads.push(waiter);
				this.#audioDaemon!.sendLine(`load-module ${moduleName} ${args.join(' ')}`);
			});
		}
		if (!this.#hasPactl()) return null;
		try {
			const out = await execAsync(['pactl', 'load-module', moduleName, ...args]);
			const modId = Number(out.trim());
			return Number.isFinite(modId) && modId >= 0 ? modId : null;
		} catch {
			return null;
		}
	}

	async #unloadPulseModule(modId: number): Promise<void> {
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`unload-module ${modId}`);
			return;
		}
		if (this.#hasPactl()) {
			await execAsync(['pactl', 'unload-module', String(modId)]).catch(() => {});
		}
	}

	async #rebindMonoToMaster(newMasterName: string): Promise<void> {
		if (!newMasterName || newMasterName === MONO_SINK_NAME || this.#monoRebinding) return;
		this.#monoRebinding = true;
		try {
			const oldModId = this.#monoModuleId;
			this.#monoModuleId = null;
			if (oldModId !== null) {
				await this.#unloadPulseModule(oldModId);
			}
			const args = [
				`sink_name=${MONO_SINK_NAME}`,
				`master=${newMasterName}`,
				'channels=2',
				'channel_map=mono,mono',
				'sink_properties=device.description="Mono Audio"'
			];
			const modId = await this.#loadPulseModule('module-remap-sink', args);
			if (modId === null) {
				this.#monoMasterSink = null;
				this.monoAudio = false;
				return;
			}
			if (!this.#started) {
				await this.#unloadPulseModule(modId);
				return;
			}
			this.#monoModuleId = modId;
			this.#monoMasterSink = newMasterName;
			this.monoAudio = true;
			if (this.#usingNativeDaemon && this.#audioDaemon) {
				this.#audioDaemon.sendLine(`set-default-sink ${MONO_SINK_NAME}`);
			} else if (this.#hasPactl()) {
				await execAsync(['pactl', 'set-default-sink', MONO_SINK_NAME]).catch(() => {});
			}
		} finally {
			this.#monoRebinding = false;
		}
	}

	async setMonoAudio(enabled: boolean): Promise<void> {
		if (!this.#usingNativeDaemon && !this.#hasPactl()) return;

		if (!enabled) {
			const modId = this.#monoModuleId;
			const restoreMaster = this.#monoMasterSink;
			this.#monoModuleId = null;
			this.#monoMasterSink = null;
			this.monoAudio = false;

			if (modId !== null) {
				await this.#unloadPulseModule(modId);
			}
			if (restoreMaster) {
				if (this.#usingNativeDaemon && this.#audioDaemon) {
					this.#audioDaemon.sendLine(`set-default-sink ${restoreMaster}`);
				} else if (this.#hasPactl()) {
					await execAsync(['pactl', 'set-default-sink', restoreMaster]).catch(() => {});
				}
			}
			return;
		}

		// Already enabled
		if (this.#monoModuleId !== null) {
			this.monoAudio = true;
			return;
		}

		// Pick the active physical master sink (never remap on top of our own mono sink)
		const physical =
			this.sinks.find((s) => s.isDefault && s.nodeName !== MONO_SINK_NAME) ??
			this.sinks.find((s) => s.nodeName && s.nodeName !== MONO_SINK_NAME);
		const masterName = physical?.nodeName;
		if (!masterName) return;

		await this.#rebindMonoToMaster(masterName);
	}

	async setOverdrive(enabled: boolean): Promise<void> {
		this.overdriveEnabled = Boolean(enabled);
		if (!this.overdriveEnabled && this.volume > 100) {
			await this.setVolume(100);
		}
	}

	async listBluetoothCodecs(cardName: string): Promise<void> {
		const clean = String(cardName ?? '').replace(/[\r\n\s]/g, '');
		if (!clean || !this.#usingNativeDaemon || !this.#audioDaemon) return;
		this.#audioDaemon.sendLine(`bt-list-codecs ${clean}`);
	}

	async setBluetoothCodec(cardName: string, codec: string): Promise<void> {
		const cleanCard = String(cardName ?? '').replace(/[\r\n\s]/g, '');
		const cleanCodec = String(codec ?? '').replace(/[\r\n\s]/g, '');
		if (!cleanCard || !cleanCodec || !this.#usingNativeDaemon || !this.#audioDaemon) return;
		this.btActiveCodec = { ...this.btActiveCodec, [cleanCard]: cleanCodec };
		this.#audioDaemon.sendLine(`bt-switch-codec ${cleanCard} ${cleanCodec}`);
	}

	setMicMeterActive(active: boolean): void {
		const next = Boolean(active);
		if (next === this.#micMeterActive) return;
		this.#micMeterActive = next;
		if (!next) {
			this.micLevel = 0;
			this.#micMeterSource = null;
			if (this.#usingNativeDaemon && this.#audioDaemon) {
				this.#audioDaemon.sendLine('stop-mic-meter');
			}
			return;
		}
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			const src = this.defaultSource?.nodeName ?? null;
			this.#micMeterSource = src;
			this.#audioDaemon.sendLine(src ? `start-mic-meter ${src}` : 'start-mic-meter');
		}
	}

	async setNoiseSuppression(enabled: boolean): Promise<void> {
		if (!this.noiseSuppressionAvailable || !this.#rnnoisePluginPath) return;

		if (!enabled) {
			const modId = this.#rnnoiseModuleId;
			const restoreMaster = this.#rnnoiseMasterSource;
			this.#rnnoiseModuleId = null;
			this.#rnnoiseMasterSource = null;
			this.noiseSuppression = false;
			if (modId !== null) {
				await this.#unloadPulseModule(modId);
			}
			if (restoreMaster) {
				if (this.#usingNativeDaemon && this.#audioDaemon) {
					this.#audioDaemon.sendLine(`set-default-source ${restoreMaster}`);
				} else if (this.#hasPactl()) {
					await execAsync(['pactl', 'set-default-source', restoreMaster]).catch(() => {});
				}
			}
			return;
		}

		if (this.#rnnoiseModuleId !== null) {
			this.noiseSuppression = true;
			return;
		}

		const physical =
			this.sources.find((s) => s.isDefault && s.nodeName !== RNNOISE_SOURCE_NAME) ??
			this.sources.find((s) => s.nodeName && s.nodeName !== RNNOISE_SOURCE_NAME);
		const masterName = physical?.nodeName;
		if (!masterName) return;

		const args = [
			`source_name=${RNNOISE_SOURCE_NAME}`,
			`master=${masterName}`,
			`plugin=${this.#rnnoisePluginPath}`,
			'label=noise_suppressor_mono',
			'control=50',
			'source_properties=device.description="Noise Suppressed Mic"'
		];
		const modId = await this.#loadPulseModule('module-ladspa-source', args);
		if (modId === null) {
			this.noiseSuppression = false;
			return;
		}
		if (!this.#started) {
			await this.#unloadPulseModule(modId);
			return;
		}
		this.#rnnoiseModuleId = modId;
		this.#rnnoiseMasterSource = masterName;
		this.noiseSuppression = true;
		if (this.#usingNativeDaemon && this.#audioDaemon) {
			this.#audioDaemon.sendLine(`set-default-source ${RNNOISE_SOURCE_NAME}`);
		} else if (this.#hasPactl()) {
			await execAsync(['pactl', 'set-default-source', RNNOISE_SOURCE_NAME]).catch(() => {});
		}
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
		return findNativeBinary('audio') !== null || findProgramInPathSync('wpctl') !== null;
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
		let prevVol: { volume: number; muted: boolean } | null = null;
		let prevSinkId: string | number | null | undefined = undefined;
		let prevMic: { volume: number; muted: boolean } | null = null;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const vol = instance.volume;
				const muted = instance.muted;
				const overdrive = instance.overdriveEnabled || vol > 100;
				if (prevVol !== null && (prevVol.volume !== vol || prevVol.muted !== muted)) {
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
			});
			$effect(() => {
				const sink = instance.defaultSink;
				const id = sink?.id ?? null;
				if (prevSinkId !== undefined && id !== null && prevSinkId !== id && sink?.name) {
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
				prevSinkId = id;
			});
			$effect(() => {
				const micVol = instance.micVolume;
				const micMuted = instance.micMuted;
				if (prevMic !== null && (prevMic.volume !== micVol || prevMic.muted !== micMuted)) {
					emitMic?.({
						icon: micMuted ? 'mic_off' : 'mic',
						value: micMuted ? 0 : micVol,
						displayText: micMuted ? 'Muted' : `${Math.round(micVol)}%`,
						muted: micMuted,
						danger: micMuted
					});
				}
				prevMic = { volume: micVol, muted: micMuted };
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default pipewireModule;
