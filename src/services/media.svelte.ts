/**
 * Native MPRIS2 D-Bus Media Service (`org.mpris.MediaPlayer2.*` on session bus).
 *
 * Zero `playerctl` subprocesses:
 * - Discovers all MPRIS players via `org.freedesktop.DBus.ListNames` and watches live
 *   `NameOwnerChanged` signals as players open and close.
 * - Subscribes to `PropertiesChanged` and `Seeked` signals on `/org/mpris/MediaPlayer2`
 *   for instant metadata, play/pause, shuffle, loop, and seek updates at 0.00% idle CPU.
 * - Extrapolates playback position smoothly at 180Hz (`getExactPosition()`) between sync anchors.
 * - Caches remote `http(s)://` cover art locally + upgrades low-res browser covers via iTunes HD.
 * - Persistent pinned player (`media_prefs.json` via `svelte-gjs/storage`).
 * - Supports `SVELTE_GJS_MEDIA_DEMO=1` preview track for deterministic visual testing.
 */

import { execAsync, getGI } from 'svelte-gjs';
import {
	callDbusMethod,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	setDbusProperty,
	unpackVariant
} from 'svelte-gjs/dbus';
import { getStateDir, JsonStore } from 'svelte-gjs/storage';
import { normalizeTrackQuery } from '../shell/lib/lyrics.js';
import { shellConfig } from './config.svelte.ts';

export interface MediaState {
	active: boolean;
	playing: boolean;
	title: string;
	artist: string;
	album: string;
	player: string;
	players: string[];
	pinnedPlayer: string;
	artPath: string | null;
	trackUrl: string;
	embeddedLyrics: string;
	positionSec: number;
	lengthSec: number;
	rate: number;
	canSeek: boolean;
	shuffle: boolean;
	loop: string;
	isDemo: boolean;
}

const EMPTY: MediaState = {
	active: false,
	playing: false,
	title: '',
	artist: '',
	album: '',
	player: '',
	players: [],
	pinnedPlayer: '',
	artPath: null,
	trackUrl: '',
	embeddedLyrics: '',
	positionSec: 0,
	lengthSec: 0,
	rate: 1,
	canSeek: false,
	shuffle: false,
	loop: 'None',
	isDemo: false
};

interface PlayerSnapshot {
	busName: string;
	name: string;
	status: string;
	playing: boolean;
	title: string;
	artist: string;
	album: string;
	artUrl: string;
	trackId: string;
	lengthSec: number;
	trackUrl: string;
	embeddedLyrics: string;
	rate: number;
	canSeek: boolean;
	shuffle: boolean;
	loop: string;
	lastActiveAt: number;
}

interface MediaPrefs {
	pinnedPlayer: string;
}

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const DEMO_MODE = Boolean(getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_MEDIA_DEMO'));

const prefsStore = new JsonStore<MediaPrefs>({
	path: `${getStateDir('shell')}/media_prefs.json`,
	defaults: { pinnedPlayer: '' }
});

let pinnedPlayerState = $state<string>(prefsStore.current.pinnedPlayer || '');
let selectedPlayer = $state<string | null>(prefsStore.current.pinnedPlayer || null);
let playersMap = $state<Record<string, PlayerSnapshot>>({});
let positionSecState = $state<number>(DEMO_MODE ? 22.4 : 0);
let demoShuffleState = $state(false);
let demoLoopState = $state('None');
let demoPlaying = $state(true);

// High-precision position anchor for silky 180Hz karaoke lyric extrapolation
let anchorPosSec = DEMO_MODE ? 22.4 : 0;
let anchorWallMs = Date.now();
let anchorPlaying = DEMO_MODE;
let anchorRate = 1;

// Remote cover art local disk cache + HD studio artwork upgrader
let resolvedArtPath = $state<string | null>(null);
let lastArtUrlRequested = '';
let lastHdLookupKey = '';
let hdLookupSerial = 0;

function hashStr(input: string): string {
	let h = 2166136261;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(16);
}

function upgradeRemoteArtUrl(url: string): string {
	if (/ytimg\.com|googleusercontent\.com|ggpht\.com/i.test(url)) {
		return url
			.replace(/=w\d+-h\d+[^&]*/i, '=w544-h544-l90-rj')
			.replace(/\/(default|mqdefault|hqdefault|sddefault)\.(jpg|webp)/i, '/maxresdefault.$2');
	}
	return url;
}

function isLowResImage(filePath: string): boolean {
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (!GdkPixbuf?.Pixbuf?.get_file_info) return false;
	try {
		const [format, w, h] = GdkPixbuf.Pixbuf.get_file_info(filePath);
		if (!format) return true;
		return w < 220 || h < 220 || Math.abs(w - h) > Math.max(w, h) * 0.35;
	} catch {
		return false;
	}
}

async function fetchHdStudioCover(title: string, artist: string, album = ''): Promise<void> {
	const clean = normalizeTrackQuery({ title, artist, album });
	if (!clean.title) return;
	const key = `${clean.artist.toLowerCase()}|${clean.title.toLowerCase()}`;
	if (key === lastHdLookupKey) return;
	lastHdLookupKey = key;
	const token = ++hdLookupSerial;

	const GLib = getGI('GLib', '2.0');
	const cacheDir = `${getStateDir('shell')}/art_cache`;
	const dest = `${cacheDir}/hd_${hashStr(key)}.jpg`;
	if (GLib?.file_test?.(dest, GLib.FileTest.EXISTS)) {
		if (token === hdLookupSerial) resolvedArtPath = dest;
		return;
	}
	try {
		GLib?.mkdir_with_parents?.(cacheDir, 0o755);
	} catch {
		// ignore
	}

	try {
		const term = encodeURIComponent([clean.artist, clean.title, album].filter(Boolean).join(' '));
		const url = `https://itunes.apple.com/search?term=${term}&entity=song&limit=3`;
		const raw = await execAsync(['curl', '-fsSL', '--max-time', '5', url]);
		if (token !== hdLookupSerial) return;
		const json = JSON.parse(raw);
		const results: any[] = Array.isArray(json?.results) ? json.results : [];
		const art100 = results.find((r) => typeof r?.artworkUrl100 === 'string')?.artworkUrl100;
		if (!art100) return;

		const art600 = art100.replace(/\/\d+x\d+bb\./i, '/600x600bb.');
		await execAsync(['curl', '-fsSL', '--max-time', '6', '-o', dest, art600]);
		if (token === hdLookupSerial && GLib?.file_test?.(dest, GLib.FileTest.EXISTS)) {
			resolvedArtPath = dest;
		}
	} catch {
		// keep local MPRIS cover gracefully
	}
}

function resolveCoverArt(artUrl: string, title = '', artist = '', album = ''): void {
	if (!artUrl) {
		lastArtUrlRequested = '';
		resolvedArtPath = null;
		if (title) void fetchHdStudioCover(title, artist, album);
		return;
	}
	if (artUrl.startsWith('file://')) {
		const localPath = decodeURIComponent(artUrl.slice(7));
		const sameTrack = `${artUrl}|${title}|${artist}` === lastArtUrlRequested;
		if (sameTrack) return;
		lastArtUrlRequested = `${artUrl}|${title}|${artist}`;
		resolvedArtPath = localPath;
		if (title && isLowResImage(localPath)) {
			void fetchHdStudioCover(title, artist, album);
		}
		return;
	}
	if (!artUrl.startsWith('http://') && !artUrl.startsWith('https://')) {
		resolvedArtPath = null;
		return;
	}
	const upgradedUrl = upgradeRemoteArtUrl(artUrl);
	if (upgradedUrl === lastArtUrlRequested) return;
	lastArtUrlRequested = upgradedUrl;

	const GLib = getGI('GLib', '2.0');
	const cacheDir = `${getStateDir('shell')}/art_cache`;
	const dest = `${cacheDir}/${hashStr(upgradedUrl)}.img`;
	if (GLib?.file_test?.(dest, GLib.FileTest.EXISTS)) {
		resolvedArtPath = dest;
		if (title && isLowResImage(dest)) void fetchHdStudioCover(title, artist, album);
		return;
	}
	try {
		GLib?.mkdir_with_parents?.(cacheDir, 0o755);
	} catch {
		// ignore
	}
	const targetUrl = upgradedUrl;
	execAsync(['curl', '-fsSL', '--max-time', '6', '-o', dest, targetUrl])
		.then(() => {
			if (lastArtUrlRequested === targetUrl) {
				resolvedArtPath = dest;
				if (title && isLowResImage(dest)) void fetchHdStudioCover(title, artist, album);
			}
		})
		.catch(() => {});
}

function busNameToShortName(busName: string): string {
	return busName.startsWith(MPRIS_PREFIX) ? busName.slice(MPRIS_PREFIX.length) : busName;
}

function parseMetadataDict(meta: Record<string, any> | undefined | null): {
	title: string;
	artist: string;
	album: string;
	artUrl: string;
	trackId: string;
	lengthSec: number;
	trackUrl: string;
	embeddedLyrics: string;
} {
	const m = meta && typeof meta === 'object' ? meta : {};
	const rawArtist = m['xesam:artist'];
	const artist = Array.isArray(rawArtist)
		? rawArtist.map((s) => String(s)).filter(Boolean).join(', ')
		: typeof rawArtist === 'string'
			? rawArtist
			: '';
	const lengthUs = Number(m['mpris:length'] ?? 0);
	return {
		title: String(m['xesam:title'] ?? '').trim(),
		artist: artist.trim(),
		album: String(m['xesam:album'] ?? '').trim(),
		artUrl: String(m['mpris:artUrl'] ?? '').trim(),
		trackId: String(m['mpris:trackid'] ?? '/org/mpris/MediaPlayer2/TrackList/NoTrack'),
		lengthSec: Number.isFinite(lengthUs) && lengthUs > 0 ? Math.floor(lengthUs / 1_000_000) : 0,
		trackUrl: String(m['xesam:url'] ?? '').trim(),
		embeddedLyrics: String(m['xesam:asText'] ?? '').trim()
	};
}

function updateAnchor(posSec: number, isPlaying: boolean, rate = 1) {
	anchorPosSec = Math.max(0, posSec);
	anchorWallMs = Date.now();
	anchorPlaying = isPlaying;
	anchorRate = rate > 0 ? rate : 1;
	positionSecState = anchorPosSec;
}

function pickActivePlayer(): PlayerSnapshot | null {
	const all = Object.values(playersMap);
	if (all.length === 0) return null;

	if (selectedPlayer) {
		const exact = all.find((p) => p.name === selectedPlayer || p.busName === selectedPlayer);
		if (exact) return exact;
	}
	if (pinnedPlayerState) {
		const pinned = all.find((p) => p.name === pinnedPlayerState || p.busName === pinnedPlayerState);
		if (pinned) return pinned;
	}

	const playing = all.filter((p) => p.playing);
	if (playing.length > 0) {
		playing.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
		return playing[0];
	}

	const withMeta = all.filter((p) => p.title || p.artist);
	if (withMeta.length > 0) {
		withMeta.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
		return withMeta[0];
	}
	return all[0];
}

let lastTrackSig = '';
let dbusStarted = false;
const dbusSignalIds: number[] = [];
const ownerToBusName = new Map<string, string>();

// Configurable post-stop cooldown so MediaPill never flickers away between tracks
let retainedMediaState = $state<MediaState | null>(null);
let hideCooldownTimer: ReturnType<typeof setTimeout> | null = null;
let hideExpiredWhileOpen = false;

function isPlayerSnapshotActive(p: PlayerSnapshot | null): p is PlayerSnapshot {
	return Boolean(p && p.status !== 'Stopped' && (p.title || p.artist));
}

function buildStateFromSnapshot(active: PlayerSnapshot): MediaState {
	const playerNames = Object.values(playersMap).map((p) => p.name);
	return {
		active: true,
		playing: active.playing,
		title: active.title,
		artist: active.artist,
		album: active.album,
		player: active.name,
		players: playerNames.length > 0 ? playerNames : [active.name],
		pinnedPlayer: pinnedPlayerState,
		artPath: resolvedArtPath,
		trackUrl: active.trackUrl,
		embeddedLyrics: active.embeddedLyrics,
		positionSec: positionSecState,
		lengthSec: active.lengthSec,
		rate: active.rate,
		canSeek: active.canSeek || active.lengthSec > 0,
		shuffle: active.shuffle,
		loop: active.loop,
		isDemo: false
	};
}

function clearHideCooldown(): void {
	if (hideCooldownTimer !== null) {
		clearTimeout(hideCooldownTimer);
		hideCooldownTimer = null;
	}
	hideExpiredWhileOpen = false;
}

function scheduleHideCooldown(): void {
	if (!retainedMediaState) return;
	const delaySec = Math.max(0, Number(shellConfig.current.media.hideDelaySec ?? 10));
	if (delaySec <= 0) {
		clearHideCooldown();
		retainedMediaState = null;
		return;
	}
	// Pause the retained pill snapshot immediately while keeping it visible during cooldown
	if (retainedMediaState.playing) {
		retainedMediaState = { ...retainedMediaState, playing: false };
	}
	if (hideCooldownTimer !== null) return;
	hideCooldownTimer = setTimeout(() => {
		hideCooldownTimer = null;
		if (isPlayerSnapshotActive(pickActivePlayer())) return;
		if (popoverOpenFlag) {
			hideExpiredWhileOpen = true;
			return;
		}
		retainedMediaState = null;
	}, delaySec * 1000);
}

async function syncPositionForBus(busName: string): Promise<void> {
	if (DEMO_MODE) {
		positionSecState = getExactPosition();
		return;
	}
	try {
		const posUs = await getDbusProperty<number>(
			{ bus: 'session', name: busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'Position'
		);
		if (Number.isFinite(posUs) && posUs >= 0) {
			const active = pickActivePlayer();
			if (active?.busName === busName) {
				updateAnchor(posUs / 1_000_000, active.playing, active.rate);
			}
		}
	} catch {
		// Some players omit Position property
	}
}

function syncActiveMediaDerived(triggerPositionRead = false): void {
	const active = pickActivePlayer();
	if (!isPlayerSnapshotActive(active)) {
		lastTrackSig = '';
		updateAnchor(getExactPosition(), false, 1);
		scheduleHideCooldown();
		return;
	}
	clearHideCooldown();
	resolveCoverArt(active.artUrl, active.title, active.artist, active.album);
	const sig = `${active.busName}|${active.title}|${active.artist}`;
	if (sig !== lastTrackSig) {
		lastTrackSig = sig;
		updateAnchor(0, active.playing, active.rate);
		void syncPositionForBus(active.busName);
	} else {
		updateAnchor(getExactPosition(), active.playing, active.rate);
		if (triggerPositionRead) void syncPositionForBus(active.busName);
	}
	retainedMediaState = buildStateFromSnapshot(active);
}

async function inspectPlayer(busName: string): Promise<void> {
	if (busName === 'org.mpris.MediaPlayer2.playerctld') return;
	try {
		const [props, owner] = await Promise.all([
			getAllDbusProperties({
				bus: 'session',
				name: busName,
				path: MPRIS_PATH,
				iface: MPRIS_PLAYER_IFACE
			}),
			callDbusMethod<string>({
				bus: 'session',
				name: DBUS_NAME,
				path: DBUS_PATH,
				iface: DBUS_NAME,
				method: 'GetNameOwner',
				signature: '(s)',
				args: [busName],
				timeoutMs: 1500
			}).catch(() => '')
		]);

		if (owner) ownerToBusName.set(owner, busName);
		const meta = parseMetadataDict(props.Metadata);
		const status = String(props.PlaybackStatus ?? 'Stopped');
		const playing = status === 'Playing';
		const rate = Number(props.Rate ?? 1);
		const snapshot: PlayerSnapshot = {
			busName,
			name: busNameToShortName(busName),
			status,
			playing,
			...meta,
			rate: Number.isFinite(rate) && rate > 0 ? rate : 1,
			canSeek: Boolean(props.CanSeek ?? meta.lengthSec > 0),
			shuffle: Boolean(props.Shuffle ?? false),
			loop: String(props.LoopStatus ?? 'None'),
			lastActiveAt: Date.now()
		};
		playersMap = { ...playersMap, [busName]: snapshot };
		syncActiveMediaDerived(true);
	} catch {
		// Player vanished mid-inspection
	}
}

function applyPlayerPatch(busName: string, changed: Record<string, any>): void {
	const existing = playersMap[busName];
	if (!existing) {
		void inspectPlayer(busName);
		return;
	}
	const next: PlayerSnapshot = { ...existing };
	let trackChanged = false;

	if ('PlaybackStatus' in changed) {
		next.status = String(changed.PlaybackStatus ?? 'Stopped');
		next.playing = next.status === 'Playing';
		if (next.playing) next.lastActiveAt = Date.now();
	}
	if ('Metadata' in changed) {
		const meta = parseMetadataDict(changed.Metadata);
		if (meta.title !== next.title || meta.artist !== next.artist) {
			trackChanged = true;
			next.lastActiveAt = Date.now();
		}
		Object.assign(next, meta);
	}
	if ('Rate' in changed) {
		const r = Number(changed.Rate);
		if (Number.isFinite(r) && r > 0) next.rate = r;
	}
	if ('CanSeek' in changed) next.canSeek = Boolean(changed.CanSeek);
	if ('Shuffle' in changed) next.shuffle = Boolean(changed.Shuffle);
	if ('LoopStatus' in changed) next.loop = String(changed.LoopStatus ?? 'None');

	playersMap = { ...playersMap, [busName]: next };
	syncActiveMediaDerived(trackChanged || 'PlaybackStatus' in changed);
}

function startMprisDbus(): void {
	if (dbusStarted || DEMO_MODE) return;
	const conn = getDbusConnection('session');
	const Gio = getGI('Gio', '2.0');
	if (!conn || !Gio) return;
	dbusStarted = true;

	const flags = Gio.DBusSignalFlags?.NONE ?? 0;

	// Track MPRIS players appearing / disappearing
	dbusSignalIds.push(
		conn.signal_subscribe(
			DBUS_NAME,
			DBUS_NAME,
			'NameOwnerChanged',
			DBUS_PATH,
			null,
			flags,
			(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
				const unpacked = unpackVariant(params);
				if (!Array.isArray(unpacked) || unpacked.length < 3) return;
				const [name, oldOwner, newOwner] = unpacked;
				if (typeof name !== 'string' || !name.startsWith(MPRIS_PREFIX)) return;
				if (name === 'org.mpris.MediaPlayer2.playerctld') return;

				if (oldOwner) ownerToBusName.delete(String(oldOwner));
				if (newOwner) {
					ownerToBusName.set(String(newOwner), name);
					void inspectPlayer(name);
				} else {
					if (name in playersMap) {
						const copy = { ...playersMap };
						delete copy[name];
						playersMap = copy;
						if (selectedPlayer === busNameToShortName(name)) {
							selectedPlayer = null;
						}
						syncActiveMediaDerived(false);
					}
				}
			}
		)
	);

	// Track live metadata / status / shuffle / loop updates from all MPRIS players
	dbusSignalIds.push(
		conn.signal_subscribe(
			null,
			PROPS_IFACE,
			'PropertiesChanged',
			MPRIS_PATH,
			null,
			flags,
			(_c: any, sender: string, _p: string, _i: string, _sig: string, params: any) => {
				const unpacked = unpackVariant(params);
				if (!Array.isArray(unpacked) || unpacked.length < 2) return;
				const [ifaceName, changed] = unpacked;
				if (ifaceName !== MPRIS_PLAYER_IFACE || !changed || typeof changed !== 'object') return;
				const busName = ownerToBusName.get(sender);
				if (busName) {
					applyPlayerPatch(busName, changed);
				} else {
					void discoverPlayers();
				}
			}
		)
	);

	// Track instant Seeked notifications (keeps karaoke lyrics dead-on after scrubbing!)
	dbusSignalIds.push(
		conn.signal_subscribe(
			null,
			MPRIS_PLAYER_IFACE,
			'Seeked',
			MPRIS_PATH,
			null,
			flags,
			(_c: any, sender: string, _p: string, _i: string, _sig: string, params: any) => {
				const unpacked = unpackVariant(params);
				const posUs = Number(Array.isArray(unpacked) ? unpacked[0] : unpacked);
				const busName = ownerToBusName.get(sender);
				const active = pickActivePlayer();
				if (active && (!busName || active.busName === busName) && Number.isFinite(posUs) && posUs >= 0) {
					updateAnchor(posUs / 1_000_000, active.playing, active.rate);
				}
			}
		)
	);

	void discoverPlayers();
}

async function discoverPlayers(): Promise<void> {
	try {
		const names = await callDbusMethod<string[]>({
			bus: 'session',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'ListNames',
			timeoutMs: 2500
		});
		if (!Array.isArray(names)) return;
		const mprisNames = names.filter(
			(n) => n.startsWith(MPRIS_PREFIX) && n !== 'org.mpris.MediaPlayer2.playerctld'
		);
		await Promise.all(mprisNames.map((n) => inspectPlayer(n)));
	} catch {
		// Session bus unavailable (e.g. unit test)
	}
}

startMprisDbus();

let pollTimerId: number | null = null;
let pollMode: 'none' | 'lyrics' | 'popover' = 'none';
let popoverOpenFlag = false;
let barLyricsFlag = false;

function ensurePositionSyncTimer(): void {
	const GLib = getGI('GLib', '2.0');
	const nextMode: 'none' | 'lyrics' | 'popover' = popoverOpenFlag
		? 'popover'
		: barLyricsFlag
			? 'lyrics'
			: 'none';

	if (nextMode === pollMode) return;
	if (pollTimerId !== null) {
		try {
			GLib?.Source?.remove?.(pollTimerId);
		} catch {
			// ignore
		}
		pollTimerId = null;
	}
	pollMode = nextMode;

	const tickSync = () => {
		if (DEMO_MODE) {
			positionSecState = getExactPosition();
			return;
		}
		const active = pickActivePlayer();
		if (active && (popoverOpenFlag || active.playing)) {
			void syncPositionForBus(active.busName);
		}
	};

	if (nextMode === 'popover') {
		tickSync();
		if (GLib?.timeout_add) {
			pollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 1500, () => {
				tickSync();
				return GLib.SOURCE_CONTINUE ?? true;
			});
		}
	} else if (nextMode === 'lyrics') {
		tickSync();
		if (GLib?.timeout_add) {
			pollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 4000, () => {
				if (anchorPlaying) tickSync();
				return GLib.SOURCE_CONTINUE ?? true;
			});
		}
	}
}

export function getExactPosition(): number {
	if (!anchorPlaying) return anchorPosSec;
	const elapsed = (Date.now() - anchorWallMs) / 1000;
	const active = DEMO_MODE ? { lengthSec: 214 } : pickActivePlayer();
	const raw = anchorPosSec + elapsed * anchorRate;
	return active && active.lengthSec > 0 ? Math.min(active.lengthSec, raw) : raw;
}

export function formatDuration(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const r = s % 60;
	return `${m}:${r < 10 ? '0' : ''}${r}`;
}

export class MediaService {
	get current(): MediaState {
		if (DEMO_MODE) {
			return {
				active: true,
				playing: demoPlaying,
				title: 'Midnight Frequencies',
				artist: 'The Midnight & Timecop1983',
				album: 'Neon Horizons',
				player: selectedPlayer || 'Spotify',
				players: ['Spotify', 'Helium'],
				pinnedPlayer: pinnedPlayerState,
				artPath: resolvedArtPath,
				trackUrl: '',
				embeddedLyrics: '',
				positionSec: positionSecState,
				lengthSec: 214,
				rate: 1,
				canSeek: true,
				shuffle: demoShuffleState,
				loop: demoLoopState,
				isDemo: true
			};
		}

		const active = pickActivePlayer();
		if (!isPlayerSnapshotActive(active)) {
			if (retainedMediaState && shellConfig.current.media.hideDelaySec > 0) {
				return {
					...retainedMediaState,
					playing: false,
					artPath: resolvedArtPath ?? retainedMediaState.artPath,
					positionSec: positionSecState
				};
			}
			return EMPTY;
		}
		return buildStateFromSnapshot(active);
	}

	getExactPosition() {
		return getExactPosition();
	}

	setPopoverOpen(open: boolean) {
		popoverOpenFlag = open;
		if (!open && hideExpiredWhileOpen && !isPlayerSnapshotActive(pickActivePlayer())) {
			hideExpiredWhileOpen = false;
			retainedMediaState = null;
		}
		ensurePositionSyncTimer();
	}

	setPositionSyncWanted(wanted: boolean) {
		barLyricsFlag = wanted;
		ensurePositionSyncTimer();
	}

	selectPlayer(name: string) {
		selectedPlayer = name;
		syncActiveMediaDerived(true);
	}

	togglePinPlayer(name: string) {
		const next = pinnedPlayerState === name ? '' : name;
		pinnedPlayerState = next;
		if (next) selectedPlayer = next;
		prefsStore.set({ pinnedPlayer: next });
		syncActiveMediaDerived(true);
	}

	playPause() {
		if (DEMO_MODE) {
			updateAnchor(getExactPosition(), !demoPlaying);
			demoPlaying = !demoPlaying;
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		void callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'PlayPause',
			timeoutMs: 2000
		}).catch(() => {});
	}

	next() {
		if (DEMO_MODE) {
			updateAnchor(0, demoPlaying);
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		void callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'Next',
			timeoutMs: 2000
		}).catch(() => {});
	}

	previous() {
		if (DEMO_MODE) {
			updateAnchor(0, demoPlaying);
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		void callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'Previous',
			timeoutMs: 2000
		}).catch(() => {});
	}

	seek(seconds: number) {
		const s = Math.max(0, seconds);
		if (DEMO_MODE) {
			updateAnchor(s, demoPlaying);
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		updateAnchor(s, active.playing, active.rate);
		const targetUs = Math.round(s * 1_000_000);
		if (active.trackId && active.trackId.startsWith('/')) {
			void callDbusMethod({
				bus: 'session',
				name: active.busName,
				path: MPRIS_PATH,
				iface: MPRIS_PLAYER_IFACE,
				method: 'SetPosition',
				signature: '(ox)',
				args: [active.trackId, targetUs],
				timeoutMs: 2000
			}).catch(() => {});
		} else {
			const deltaUs = Math.round((s - getExactPosition()) * 1_000_000);
			void callDbusMethod({
				bus: 'session',
				name: active.busName,
				path: MPRIS_PATH,
				iface: MPRIS_PLAYER_IFACE,
				method: 'Seek',
				signature: '(x)',
				args: [deltaUs],
				timeoutMs: 2000
			}).catch(() => {});
		}
	}

	toggleShuffle() {
		if (DEMO_MODE) {
			demoShuffleState = !demoShuffleState;
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		const next = !active.shuffle;
		playersMap = { ...playersMap, [active.busName]: { ...active, shuffle: next } };
		void setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'Shuffle',
			'b',
			next
		).catch(() => {});
	}

	cycleLoop() {
		if (DEMO_MODE) {
			demoLoopState =
				demoLoopState === 'None' ? 'Playlist' : demoLoopState === 'Playlist' ? 'Track' : 'None';
			return;
		}
		const active = pickActivePlayer();
		if (!active) return;
		const next = active.loop === 'None' ? 'Playlist' : active.loop === 'Playlist' ? 'Track' : 'None';
		playersMap = { ...playersMap, [active.busName]: { ...active, loop: next } };
		void setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'LoopStatus',
			's',
			next
		).catch(() => {});
	}
}

export const media = new MediaService();
