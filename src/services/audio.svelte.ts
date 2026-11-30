/**
 * PipeWire / WirePlumber Audio & Privacy Domain Service (`src/services/audio.svelte.ts`).
 *
 * Event-driven architecture:
 * - Listens to `pactl subscribe` for instant sink, source, stream, and server change events
 *   (zero idle polling timer!).
 * - Coalesces rapid slider drags at 45ms IPC cadence while updating UI reactively at 180Hz.
 * - Tracks default output/input, all sinks/sources, per-app playback streams, and live
 *   mic/camera/screenshare privacy indicators.
 */

import { execAsync, getGI } from 'svelte-gjs';
import { classifyDevice } from '../lib/device-icons.js';
import { osd } from './osd.svelte.ts';
import { toast } from './toast.svelte.ts';

export interface AudioNode {
	id: number;
	name: string;
	isDefault: boolean;
	nodeName?: string;
	isBluetooth?: boolean;
	formFactor?: string;
	deviceIcon: string;
	categoryLabel: string;
}

function parsePactlAudioNodes(
	jsonText: string,
	defaultNodeName: string,
	excludeMonitors: boolean
): AudioNode[] {
	if (!jsonText) return [];
	try {
		const parsed = JSON.parse(jsonText);
		if (!Array.isArray(parsed)) return [];
		const out: AudioNode[] = [];
		const seen = new Set<string>();
		const mediaRole = excludeMonitors ? 'source' : 'sink';
		for (const item of parsed) {
			if (!item || typeof item !== 'object') continue;
			const props = (item.properties && typeof item.properties === 'object' ? item.properties : {}) as Record<
				string,
				string
			>;
			const nodeName = String(item.name ?? '').trim();
			if (!nodeName || seen.has(nodeName)) continue;
			if (excludeMonitors) {
				if (item.monitor_source || props['device.class'] === 'monitor' || nodeName.endsWith('.monitor')) {
					continue;
				}
			}
			seen.add(nodeName);
			const objId = Number(props['object.id']);
			const id = Number.isFinite(objId) && objId > 0 ? objId : Number(item.index ?? 0);
			const pickName = (...vals: unknown[]): string => {
				for (const v of vals) {
					const s = String(v ?? '').trim();
					if (s && s !== '(null)' && s.toLowerCase() !== 'null' && s !== 'none') return s;
				}
				return '';
			};
			const friendly = pickName(
				item.description,
				props['node.description'],
				props['device.description'],
				props['node.nick'],
				props['alsa.card_name'],
				props['device.product.name'],
				nodeName
			);
			if (!friendly || nodeName === 'auto_null' || nodeName.includes('dummy')) continue;
			const bus = String(props['device.bus'] ?? '').toLowerCase();
			const api = String(props['device.api'] ?? '').toLowerCase();
			const formFactor = String(props['device.form_factor'] ?? '').toLowerCase() || undefined;
			const iconHint = String(props['device.icon_name'] ?? props['api.bluez5.icon'] ?? '') || undefined;
			const isBluetooth =
				bus === 'bluetooth' || api === 'bluez5' || nodeName.toLowerCase().startsWith('bluez_');
			const classified = classifyDevice({
				name: friendly || nodeName,
				nodeName,
				iconHint,
				formFactor,
				mediaRole,
				isBluetooth
			});
			out.push({
				id,
				name: friendly || nodeName,
				isDefault: Boolean(defaultNodeName && nodeName === defaultNodeName),
				nodeName,
				isBluetooth,
				formFactor,
				deviceIcon: classified.icon,
				categoryLabel: classified.label
			});
		}
		return out;
	} catch {
		return [];
	}
}

export interface AudioStream {
	id: number;
	pactlIndex?: number;
	name: string;
	mediaName?: string;
	iconName?: string | null;
	sinkIndex?: number;
	volume: number;
	muted: boolean;
	active: boolean;
}

function parsePactlSinkInputs(jsonText: string): AudioStream[] {
	if (!jsonText) return [];
	try {
		const parsed = JSON.parse(jsonText);
		if (!Array.isArray(parsed)) return [];
		const out: AudioStream[] = [];
		for (const item of parsed) {
			if (!item || typeof item !== 'object') continue;
			const props = (item.properties && typeof item.properties === 'object' ? item.properties : {}) as Record<
				string,
				string
			>;
			const pactlIndex = Number(item.index);
			if (!Number.isFinite(pactlIndex)) continue;
			const objId = Number(props['object.id']);
			const id = Number.isFinite(objId) && objId > 0 ? objId : pactlIndex;
			const appName = String(
				props['application.name'] || props['node.name'] || props['media.name'] || `Stream ${pactlIndex}`
			).trim();
			const mediaName = String(props['media.name'] || '').trim();
			const iconHint = String(
				props['application.icon_name'] || props['application.process.binary'] || ''
			).trim();

			// Extract average channel volume percent from pactl JSON
			let vol = 100;
			if (item.volume && typeof item.volume === 'object') {
				const pcts: number[] = [];
				for (const ch of Object.values(item.volume) as any[]) {
					const m = String(ch?.value_percent ?? '').match(/(\d+)%/);
					if (m) pcts.push(Number(m[1]));
				}
				if (pcts.length > 0) {
					vol = Math.max(0, Math.min(150, Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length)));
				}
			}

			out.push({
				id,
				pactlIndex,
				name: appName,
				mediaName: mediaName && mediaName.toLowerCase() !== appName.toLowerCase() ? mediaName : undefined,
				iconName: iconHint || null,
				sinkIndex: Number.isFinite(Number(item.sink)) ? Number(item.sink) : undefined,
				volume: vol,
				muted: Boolean(item.mute),
				active: !item.corked
			});
		}
		return out.slice(0, 12);
	} catch {
		return [];
	}
}

function parseWpctlNodes(statusText: string, sectionHeader: string): AudioNode[] {
	const lines = statusText.split('\n');
	const out: AudioNode[] = [];
	let inAudio = false;
	let inSection = false;
	for (const line of lines) {
		if (/^Audio\b/.test(line.trim())) {
			inAudio = true;
			continue;
		}
		if (/^(Video|Settings)\b/.test(line.trim())) {
			inAudio = false;
			inSection = false;
			continue;
		}
		if (!inAudio) continue;
		if (line.includes(`${sectionHeader}:`)) {
			inSection = true;
			continue;
		}
		if (inSection) {
			if (/^\s*├|^\s*└/.test(line) && line.includes(':') && !line.includes('.')) {
				break;
			}
			const m = line.match(/(\*?)\s*(\d+)\.\s+(.+?)(?:\s+\[vol:[^\]]+\])?$/);
			if (m) {
				const name = m[3].trim();
				const mediaRole = sectionHeader === 'Sources' ? 'source' : 'sink';
				const classified = classifyDevice({ name, mediaRole });
				out.push({
					isDefault: m[1] === '*',
					id: Number(m[2]),
					name,
					deviceIcon: classified.icon,
					categoryLabel: classified.label
				});
			}
		}
	}
	return out;
}

function parseWpctlPlaybackStreams(
	statusText: string
): Array<{ id: number; name: string; active: boolean }> {
	const lines = statusText.split('\n');
	const out: Array<{ id: number; name: string; active: boolean }> = [];
	let inAudio = false;
	let inStreams = false;
	let current: { id: number; name: string; active: boolean; isPlayback: boolean } | null = null;

	const flush = () => {
		if (current && current.isPlayback) {
			out.push({ id: current.id, name: current.name, active: current.active });
		}
		current = null;
	};

	for (const line of lines) {
		if (/^Audio\b/.test(line.trim())) {
			inAudio = true;
			continue;
		}
		if (/^(Video|Settings)\b/.test(line.trim())) {
			flush();
			inAudio = false;
			inStreams = false;
			continue;
		}
		if (!inAudio) continue;
		if (line.includes('Streams:')) {
			inStreams = true;
			continue;
		}
		if (!inStreams) continue;

		const headMatch = line.match(/^\s{4,10}(\d+)\.\s+(.+?)\s*$/);
		if (headMatch && !headMatch[2].includes('>')) {
			flush();
			current = {
				id: Number(headMatch[1]),
				name: headMatch[2].trim(),
				active: false,
				isPlayback: false
			};
			continue;
		}
		if (current) {
			if (/output_|playback_/i.test(line)) current.isPlayback = true;
			if (/\[active\]/i.test(line)) current.active = true;
		}
	}
	flush();
	return out.slice(0, 8);
}

export interface PrivacySensorState {
	micActive: boolean;
	cameraActive: boolean;
	screenShareActive: boolean;
	micApps: string[];
	cameraApps: string[];
	screenShareApps: string[];
	privacyApps: string[];
}

interface PwObject {
	id?: number;
	type?: string;
	info?: {
		state?: string;
		'output-node-id'?: number;
		'input-node-id'?: number;
		props?: Record<string, unknown>;
	};
}

function isCameraVideoSource(props: Record<string, unknown>): boolean {
	if (String(props['media.class'] ?? '') !== 'Video/Source') return false;
	const role = String(props['media.role'] ?? '').toLowerCase();
	const name = String(props['node.name'] ?? '').toLowerCase();
	return (
		role === 'camera' ||
		name.startsWith('v4l2_input.') ||
		name.startsWith('libcamera_input.') ||
		Boolean(props['api.v4l2.path']) ||
		Boolean(props['api.libcamera.path'])
	);
}

function isScreenShareVideoSource(props: Record<string, unknown>): boolean {
	if (String(props['media.class'] ?? '') !== 'Video/Source') return false;
	return !isCameraVideoSource(props);
}

function isRealMicSource(props: Record<string, unknown>): boolean {
	const mc = String(props['media.class'] ?? '');
	if (mc !== 'Audio/Source' && mc !== 'Audio/Source/Virtual') return false;
	const name = String(props['node.name'] ?? '').toLowerCase();
	const devClass = String(props['device.class'] ?? '').toLowerCase();
	if (name.endsWith('.monitor') || devClass === 'monitor') return false;
	return true;
}

function isUserMicConsumer(props: Record<string, unknown>): boolean {
	const mc = String(props['media.class'] ?? '');
	if (mc !== 'Stream/Input/Audio') return false;
	if (String(props['stream.capture.sink'] ?? '').toLowerCase() === 'true') return false;
	const name = String(props['node.name'] ?? '').toLowerCase();
	if (name.startsWith('bluez_capture_internal') || name === 'cava' || name.startsWith('easyeffects')) {
		return false;
	}
	return true;
}

function pickPrivacyAppName(props: Record<string, unknown>): string {
	for (const key of ['application.name', 'node.description', 'media.name', 'node.name']) {
		const raw = String(props[key] ?? '').trim();
		if (!raw) continue;
		const low = raw.toLowerCase();
		if (low === 'pipewire' || low === 'wireplumber') continue;
		return raw;
	}
	return '';
}

function pushUnique(arr: string[], val: string): void {
	if (val && !arr.includes(val)) arr.push(val);
}

/**
 * Computes exact privacy sensor state from `pw-dump` JSON by inspecting active PipeWire links
 * and running video sources — zero false positives from idle `xdg-desktop-portal` clients,
 * speaker loopback monitors (`Audio/Sink -> Stream/Input/Audio`), or suspended webcams.
 */
export function parsePipeWirePrivacy(pwDumpJson: string): PrivacySensorState {
	const empty: PrivacySensorState = {
		micActive: false,
		cameraActive: false,
		screenShareActive: false,
		micApps: [],
		cameraApps: [],
		screenShareApps: [],
		privacyApps: []
	};
	if (!pwDumpJson) return empty;
	try {
		const objs = JSON.parse(pwDumpJson) as PwObject[];
		if (!Array.isArray(objs)) return empty;

		const nodes = new Map<number, PwObject>();
		const activeLinks: PwObject[] = [];
		const outgoingLinks = new Map<number, PwObject[]>();

		for (const obj of objs) {
			if (!obj || typeof obj !== 'object') continue;
			if (obj.type === 'PipeWire:Interface:Node' && typeof obj.id === 'number') {
				nodes.set(obj.id, obj);
			} else if (obj.type === 'PipeWire:Interface:Link' && obj.info?.state === 'active') {
				activeLinks.push(obj);
				const outId = obj.info['output-node-id'];
				if (typeof outId === 'number') {
					const list = outgoingLinks.get(outId);
					if (list) list.push(obj);
					else outgoingLinks.set(outId, [obj]);
				}
			}
		}

		let micActive = false;
		let cameraActive = false;
		let screenShareActive = false;
		const micApps: string[] = [];
		const cameraApps: string[] = [];
		const screenShareApps: string[] = [];

		for (const link of activeLinks) {
			const outNode = nodes.get(link.info?.['output-node-id'] ?? -1);
			const inNode = nodes.get(link.info?.['input-node-id'] ?? -1);
			if (!outNode || !inNode) continue;
			const outProps = outNode.info?.props ?? {};
			const inProps = inNode.info?.props ?? {};
			const inClass = String(inProps['media.class'] ?? '');

			// 1. Microphone: Audio/Source -> user Stream/Input/Audio (excludes sink monitors & BT internal!)
			if (isRealMicSource(outProps) && isUserMicConsumer(inProps)) {
				micActive = true;
				pushUnique(micApps, pickPrivacyAppName(inProps));
				continue;
			}

			// 2. Camera: camera Video/Source -> Stream/Input/Video
			if (isCameraVideoSource(outProps) && inClass.startsWith('Stream/Input/Video')) {
				cameraActive = true;
				pushUnique(cameraApps, pickPrivacyAppName(inProps));
				continue;
			}

			// 3. Screen Share: non-camera Video/Source -> active consumer stream
			if (isScreenShareVideoSource(outProps) && inClass.startsWith('Stream/Input/Video')) {
				screenShareActive = true;
				pushUnique(screenShareApps, pickPrivacyAppName(inProps));
			}
		}

		// Catch running non-camera Video/Source screencasts even if consumer uses a non-standard class
		for (const [id, node] of nodes) {
			if (node.info?.state !== 'running') continue;
			const props = node.info?.props ?? {};
			if (isScreenShareVideoSource(props)) {
				screenShareActive = true;
				const linked = outgoingLinks.get(id) ?? [];
				for (const l of linked) {
					const consumer = nodes.get(l.info?.['input-node-id'] ?? -1);
					if (consumer?.info?.props) {
						pushUnique(screenShareApps, pickPrivacyAppName(consumer.info.props));
					}
				}
			}
		}

		const privacyApps: string[] = [];
		for (const app of [...micApps, ...cameraApps, ...screenShareApps]) {
			pushUnique(privacyApps, app);
		}

		return {
			micActive,
			cameraActive,
			screenShareActive,
			micApps: micApps.slice(0, 6),
			cameraApps: cameraApps.slice(0, 6),
			screenShareApps: screenShareApps.slice(0, 6),
			privacyApps: privacyApps.slice(0, 6)
		};
	} catch {
		return empty;
	}
}

export class AudioService {
	volume = $state(65);
	muted = $state(false);
	micVolume = $state(90);
	micMuted = $state(false);
	sinks = $state<AudioNode[]>([]);
	sources = $state<AudioNode[]>([]);
	streams = $state<AudioStream[]>([]);
	monoAudio = $state(false);
	micActive = $state(false);
	cameraActive = $state(false);
	screenShareActive = $state(false);
	micApps = $state<string[]>([]);
	cameraApps = $state<string[]>([]);
	screenShareApps = $state<string[]>([]);
	privacyApps = $state<string[]>([]);

	#started = false;
	#detailMode = false;
	#lastDefaultSinkKey: string | null = null;
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#refreshInFlight: Promise<void> | null = null;
	#privacyTimer: ReturnType<typeof setTimeout> | null = null;
	#privacyInFlight: Promise<void> | null = null;
	#subProc: any = null;
	#subCancellable: any = null;
	#pwMonProc: any = null;
	#pwMonCancellable: any = null;

	#volTimer: ReturnType<typeof setTimeout> | null = null;
	#pendingVol: number | null = null;
	#micTimer: ReturnType<typeof setTimeout> | null = null;
	#pendingMic: number | null = null;
	#streamTimers = new Map<number, ReturnType<typeof setTimeout>>();
	#pendingStreamVol = new Map<number, number>();
	#lastStreamWriteAt = new Map<number, number>();
	#lastVolWriteAt = 0;
	#lastMicWriteAt = 0;

	constructor() {
		this.start();
	}

	setDetailMode(open: boolean): void {
		this.#detailMode = open;
		if (open) void this.refresh(true);
	}

	#scheduleRefresh(delayMs = 120, includeDetails = this.#detailMode): void {
		if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			void this.refresh(includeDetails);
		}, delayMs);
	}

	#schedulePrivacyRefresh(delayMs = 220): void {
		if (this.#privacyTimer) clearTimeout(this.#privacyTimer);
		this.#privacyTimer = setTimeout(() => {
			this.#privacyTimer = null;
			void this.#refreshPrivacy();
		}, delayMs);
	}

	#applyPrivacyState(st: PrivacySensorState): void {
		this.micActive = st.micActive;
		this.cameraActive = st.cameraActive;
		this.screenShareActive = st.screenShareActive;
		this.micApps = st.micApps;
		this.cameraApps = st.cameraApps;
		this.screenShareApps = st.screenShareApps;
		this.privacyApps = st.privacyApps;
	}

	#refreshPrivacy(): Promise<void> {
		if (this.#privacyInFlight) return this.#privacyInFlight;
		this.#privacyInFlight = execAsync(['pw-dump'])
			.then((json) => {
				this.#applyPrivacyState(parsePipeWirePrivacy(json));
			})
			.catch(() => {})
			.finally(() => {
				this.#privacyInFlight = null;
			});
		return this.#privacyInFlight;
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		void this.refresh(false);
		this.#startPactlEventStream();
		this.#startPipeWireWatcher();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		if (this.#refreshTimer) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
		if (this.#privacyTimer) {
			clearTimeout(this.#privacyTimer);
			this.#privacyTimer = null;
		}
		for (const c of [this.#subCancellable, this.#pwMonCancellable]) {
			try {
				c?.cancel?.();
			} catch {
				// ignore
			}
		}
		for (const p of [this.#subProc, this.#pwMonProc]) {
			try {
				p?.force_exit?.();
			} catch {
				// ignore
			}
		}
		this.#subCancellable = null;
		this.#subProc = null;
		this.#pwMonCancellable = null;
		this.#pwMonProc = null;
	}

	#startPipeWireWatcher(): void {
		// Watches PipeWire graph changes (including video-only camera & screencast links)
		// with 0% idle CPU so PrivacyIndicator reacts immediately even without audio events.
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.Subprocess || !Gio?.DataInputStream || !GLib?.find_program_in_path?.('pw-mon')) return;

		try {
			const proc = new Gio.Subprocess({
				argv: ['pw-mon', '-N'],
				flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			this.#pwMonProc = proc;
			const cancellable = new Gio.Cancellable();
			this.#pwMonCancellable = cancellable;
			const stdout = proc.get_stdout_pipe();
			const stream = new Gio.DataInputStream({ base_stream: stdout });
			const readyAt = Date.now() + 900;

			const readNext = () => {
				if (!this.#started || this.#pwMonProc !== proc) return;
				stream.read_line_async(GLib.PRIORITY_DEFAULT_IDLE ?? 200, cancellable, (_s: any, res: any) => {
					try {
						const [lineBytes] = stream.read_line_finish(res);
						if (!lineBytes) return;
						if (Date.now() >= readyAt) {
							const line = new TextDecoder('utf-8').decode(lineBytes);
							if (/^(added|changed|removed):/i.test(line)) {
								this.#schedulePrivacyRefresh(240);
							}
						}
						readNext();
					} catch {
						// Stream ended or cancelled
					}
				});
			};
			readNext();
		} catch {
			// pw-mon unavailable
		}
	}

	#startPactlEventStream(): void {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.Subprocess || !Gio?.DataInputStream || !GLib?.find_program_in_path?.('pactl')) return;

		try {
			const proc = new Gio.Subprocess({
				argv: ['pactl', 'subscribe'],
				flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			this.#subProc = proc;
			const cancellable = new Gio.Cancellable();
			this.#subCancellable = cancellable;
			const stdout = proc.get_stdout_pipe();
			const stream = new Gio.DataInputStream({ base_stream: stdout });

			const readNext = () => {
				if (!this.#started || this.#subProc !== proc) return;
				stream.read_line_async(GLib.PRIORITY_DEFAULT_IDLE ?? 200, cancellable, (_s: any, res: any) => {
					try {
						const [lineBytes] = stream.read_line_finish(res);
						if (!lineBytes) return;
						const line = new TextDecoder('utf-8').decode(lineBytes);
						if (/\b(sink|source|sink-input|source-output|server)\b/i.test(line)) {
							this.#scheduleRefresh(120, this.#detailMode);
						}
						readNext();
					} catch {
						// Stream ended or cancelled
					}
				});
			};
			readNext();
		} catch {
			// pactl subscribe unavailable
		}
	}

	refresh(includeDetails = this.#detailMode): Promise<void> {
		if (this.#refreshInFlight) return this.#refreshInFlight;
		this.#refreshInFlight = this.#doRefresh(includeDetails).finally(() => {
			this.#refreshInFlight = null;
		});
		return this.#refreshInFlight;
	}

	async #doRefresh(includeDetails: boolean): Promise<void> {
		try {
			const [sinkOut, srcOut, statusOut, pactlSinksJson, pactlSourcesJson, defSinkRaw, defSrcRaw, pwDumpJson] =
				await Promise.all([
					execAsync(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']),
					execAsync(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SOURCE@']).catch(() => ''),
					execAsync(['wpctl', 'status']).catch(() => ''),
					execAsync(['pactl', '-f', 'json', 'list', 'sinks']).catch(() => ''),
					execAsync(['pactl', '-f', 'json', 'list', 'sources']).catch(() => ''),
					execAsync(['pactl', 'get-default-sink']).catch(() => ''),
					execAsync(['pactl', 'get-default-source']).catch(() => ''),
					execAsync(['pw-dump']).catch(() => '')
				]);

			const now = Date.now();
			const vm = sinkOut.match(/Volume:\s*([0-9.]+)/);
			if (vm && now - this.#lastVolWriteAt > 350) {
				this.volume = Math.round(Number(vm[1]) * 100);
				this.muted = sinkOut.includes('[MUTED]');
			}
			const sm = srcOut.match(/Volume:\s*([0-9.]+)/);
			if (sm && now - this.#lastMicWriteAt > 350) {
				this.micVolume = Math.round(Number(sm[1]) * 100);
				this.micMuted = srcOut.includes('[MUTED]');
			}

			// Prefer pactl JSON so PipeWire Bluetooth HFP loopback sources (listed under
			// Filters in `wpctl status`) are discovered with friendly names and headset metadata.
			const parsedSinks = parsePactlAudioNodes(pactlSinksJson, defSinkRaw.trim(), false);
			const parsedSources = parsePactlAudioNodes(pactlSourcesJson, defSrcRaw.trim(), true);

			if (parsedSinks.length > 0) {
				this.sinks = parsedSinks;
			} else if (statusOut) {
				this.sinks = parseWpctlNodes(statusOut, 'Sinks');
			}

			const activeSink = this.sinks.find((s) => s.isDefault);
			const activeKey = activeSink ? (activeSink.nodeName || activeSink.name) : null;
			if (activeSink && activeKey) {
				if (this.#lastDefaultSinkKey !== null && this.#lastDefaultSinkKey !== activeKey) {
					osd.showAudioOutput(activeSink.name, activeSink.deviceIcon);
				}
				this.#lastDefaultSinkKey = activeKey;
			}

			if (parsedSources.length > 0) {
				this.sources = parsedSources;
			} else if (statusOut) {
				this.sources = parseWpctlNodes(statusOut, 'Sources');
			}

			if (includeDetails) {
				const sinkInputsJson = await execAsync(['pactl', '-f', 'json', 'list', 'sink-inputs']).catch(() => '');
				const parsedStreams = parsePactlSinkInputs(sinkInputsJson);
				if (parsedStreams.length > 0 || sinkInputsJson.trim().startsWith('[')) {
					const nowTs = Date.now();
					this.streams = parsedStreams.map((st) => {
						const recentWrite = this.#lastStreamWriteAt.get(st.id) ?? 0;
						if (nowTs - recentWrite <= 350) {
							const prev = this.streams.find((p) => p.id === st.id);
							if (prev) return { ...st, volume: prev.volume, muted: prev.muted };
						}
						return st;
					});
				} else if (statusOut) {
					const rawStreams = parseWpctlPlaybackStreams(statusOut);
					this.streams = await Promise.all(
						rawStreams.map(async (st) => {
							try {
								const vOut = await execAsync(['wpctl', 'get-volume', String(st.id)]);
								const m = vOut.match(/Volume:\s*([0-9.]+)/);
								return {
									...st,
									volume: m ? Math.round(Number(m[1]) * 100) : 100,
									muted: vOut.includes('[MUTED]')
								};
							} catch {
								return { ...st, volume: 100, muted: false };
							}
						})
					);
				}
			}

			if (pwDumpJson) {
				this.#applyPrivacyState(parsePipeWirePrivacy(pwDumpJson));
			} else {
				this.#applyPrivacyState({
					micActive: false,
					cameraActive: false,
					screenShareActive: false,
					micApps: [],
					cameraApps: [],
					screenShareApps: [],
					privacyApps: []
				});
			}
		} catch {
			// wpctl unavailable
		}
	}

	#flushVolume(): void {
		this.#volTimer = null;
		if (this.#pendingVol === null) return;
		const v = this.#pendingVol;
		this.#pendingVol = null;
		execAsync(['wpctl', 'set-volume', '@DEFAULT_AUDIO_SINK@', `${v}%`]).catch(() => {});
	}

	#flushMicVolume(): void {
		this.#micTimer = null;
		if (this.#pendingMic === null) return;
		const v = this.#pendingMic;
		this.#pendingMic = null;
		execAsync(['wpctl', 'set-volume', '@DEFAULT_AUDIO_SOURCE@', `${v}%`]).catch(() => {});
	}

	setVolume(percent: number): void {
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.#lastVolWriteAt = Date.now();
		this.volume = clamped;
		osd.showVolume(clamped, this.muted);
		this.#pendingVol = clamped;
		if (!this.#volTimer) {
			this.#flushVolume();
			this.#volTimer = setTimeout(() => this.#flushVolume(), 45);
		}
	}

	stepVolume(deltaPercent: number): void {
		this.setVolume(this.volume + deltaPercent);
	}

	toggleMute(): void {
		this.#lastVolWriteAt = Date.now();
		this.muted = !this.muted;
		osd.showVolume(this.volume, this.muted);
		execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', 'toggle']).catch(() => {});
	}

	setMicVolume(percent: number): void {
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.#lastMicWriteAt = Date.now();
		this.micVolume = clamped;
		osd.showMic(clamped, this.micMuted);
		this.#pendingMic = clamped;
		if (!this.#micTimer) {
			this.#flushMicVolume();
			this.#micTimer = setTimeout(() => this.#flushMicVolume(), 45);
		}
	}

	stepMicVolume(deltaPercent: number): void {
		this.setMicVolume(this.micVolume + deltaPercent);
	}

	toggleMicMute(): void {
		this.#lastMicWriteAt = Date.now();
		this.micMuted = !this.micMuted;
		osd.showMic(this.micVolume, this.micMuted);
		execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SOURCE@', 'toggle']).catch(() => {});
	}

	setDefaultNode(id: number): void {
		const sink = this.sinks.find((s) => s.id === id);
		const source = this.sources.find((s) => s.id === id);

		if (sink) {
			this.sinks = this.sinks.map((s) => ({ ...s, isDefault: s.id === id }));
		} else if (source) {
			this.sources = this.sources.map((s) => ({ ...s, isDefault: s.id === id }));
		}

		const cmd = sink?.nodeName
			? ['pactl', 'set-default-sink', sink.nodeName]
			: source?.nodeName
				? ['pactl', 'set-default-source', source.nodeName]
				: ['wpctl', 'set-default', String(id)];

		execAsync(cmd)
			.catch(() => execAsync(['wpctl', 'set-default', String(id)]))
			.then(() => this.#scheduleRefresh(150, true))
			.catch(() => {});
	}

	toggleNodeMute(id: number): void {
		execAsync(['wpctl', 'set-mute', String(id), 'toggle'])
			.then(() => this.#scheduleRefresh(150, true))
			.catch(() => {});
	}

	#flushStreamVolume(id: number): void {
		this.#streamTimers.delete(id);
		const v = this.#pendingStreamVol.get(id);
		if (v === undefined) return;
		this.#pendingStreamVol.delete(id);
		const st = this.streams.find((s) => s.id === id);
		const cmd =
			st?.pactlIndex !== undefined
				? ['pactl', 'set-sink-input-volume', String(st.pactlIndex), `${v}%`]
				: ['wpctl', 'set-volume', String(id), `${v}%`];
		execAsync(cmd).catch(() => {});
	}

	setStreamVolume(id: number, percent: number): void {
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.#lastStreamWriteAt.set(id, Date.now());
		this.streams = this.streams.map((s) => (s.id === id ? { ...s, volume: clamped } : s));
		this.#pendingStreamVol.set(id, clamped);
		if (!this.#streamTimers.has(id)) {
			this.#flushStreamVolume(id);
			this.#streamTimers.set(
				id,
				setTimeout(() => this.#flushStreamVolume(id), 45)
			);
		}
	}

	toggleStreamMute(id: number): void {
		this.#lastStreamWriteAt.set(id, Date.now());
		const st = this.streams.find((s) => s.id === id);
		this.streams = this.streams.map((s) => (s.id === id ? { ...s, muted: !s.muted } : s));
		const cmd =
			st?.pactlIndex !== undefined
				? ['pactl', 'set-sink-input-mute', String(st.pactlIndex), 'toggle']
				: ['wpctl', 'set-mute', String(id), 'toggle'];
		execAsync(cmd).catch(() => {});
	}

	moveStreamToSink(streamId: number, sinkNodeName: string): void {
		const st = this.streams.find((s) => s.id === streamId);
		if (st?.pactlIndex === undefined || !sinkNodeName) return;
		execAsync(['pactl', 'move-sink-input', String(st.pactlIndex), sinkNodeName])
			.then(() => this.#scheduleRefresh(150, true))
			.catch(() => {});
	}

	toggleMonoAudio(): void {
		this.monoAudio = !this.monoAudio;
		toast.info('Mono Audio', this.monoAudio ? 'Enabled' : 'Disabled');
	}
}

export const audio = new AudioService();
