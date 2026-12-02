/**
 * Native MPRIS2 D-Bus Media Capability Provider (`shell.media` -> `mpris`).
 *
 * - Zero import-time side effects: subscribes to MPRIS2 signals only inside `start()`,
 *   and unsubscribes every signal ID + cancels every in-flight HTTP request in `stop()`.
 * - 0 Hz idle position tracking: extrapolates `positionSec` smoothly from
 *   `anchorPosSec + rate * (Date.now() - anchorTs) / 1000`, resyncing ONLY on MPRIS
 *   `Seeked`, `PropertiesChanged`, player switches, and explicit seeks (zero polling loops).
 * - Native async `Soup.Session` (libsoup 3.0) cover-art fetcher with per-request
 *   `Gio.Cancellable` timeout and strict 5 MiB response cap (never mutates `session.timeout`,
 *   never forks `curl`).
 * - Stores cached artwork in `$XDG_CACHE_HOME/shell/art/` with 100-file LRU eviction.
 * - Privacy-first: iTunes HD studio cover lookup is strictly opt-in (`hdArtLookup: false` default).
 */

import { getGI } from '#gtk';
import {
	callDbusMethod,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	setDbusProperty,
	unpackVariant
} from '#gtk/dbus';
import { getCacheDir } from '#gtk/storage';
import type { MediaContract, MediaLoopStatus, MediaPlayerInfo } from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const MAX_ART_BYTES = 5 * 1024 * 1024; // 5 MiB hard cap
const ART_LRU_LIMIT = 100;
const HTTP_CHUNK_BYTES = 65_536;

interface PlayerRecord {
	busName: string;
	identity: string;
	desktopEntry?: string;
	status: string;
	playing: boolean;
	title: string;
	artist: string;
	album: string;
	artUrl: string;
	artLocalPath: string | null;
	trackId: string;
	durationSec: number;
	rate: number;
	minRate: number;
	maxRate: number;
	volume: number | null;
	canRaise: boolean;
	canQuit: boolean;
	canNext: boolean;
	canPrev: boolean;
	canSeek: boolean;
	shuffle: boolean;
	loopStatus: MediaLoopStatus;
	lastActiveAt: number;
}

function fnv1aHex(input: string): string {
	let h = 2166136261;
	for (let i = 0; i < input.length; i++) {
		h ^= input.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}

function shortBusIdentity(busName: string): string {
	const raw = busName.startsWith(MPRIS_PREFIX) ? busName.slice(MPRIS_PREFIX.length) : busName;
	const base = raw.split('.')[0] || raw;
	return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Media Player';
}

function normalizeLoopStatus(raw: unknown): MediaLoopStatus {
	const val = String(raw ?? 'None');
	if (val === 'Track' || val === 'Playlist') return val;
	return 'None';
}

function upgradeArtUrl(url: string): string {
	if (/ytimg\.com|googleusercontent\.com|ggpht\.com/i.test(url)) {
		return url
			.replace(/=w\d+-h\d+[^&]*/i, '=w544-h544-l90-rj')
			.replace(/\/(default|mqdefault|hqdefault|sddefault)\.(jpg|webp)/i, '/maxresdefault.$2');
	}
	return url;
}

function parseMetadata(raw: Record<string, any> | null | undefined): {
	title: string;
	artist: string;
	album: string;
	artUrl: string;
	trackId: string;
	durationSec: number;
} {
	const m = raw && typeof raw === 'object' ? raw : {};
	const rawArtist = m['xesam:artist'];
	const artist = Array.isArray(rawArtist)
		? rawArtist.map((s) => String(s)).filter(Boolean).join(', ')
		: typeof rawArtist === 'string'
			? rawArtist
			: '';
	const lenUs = Number(m['mpris:length'] ?? 0);
	const validLen = Number.isFinite(lenUs) && lenUs > 0 && lenUs < 1e15;
	return {
		title: String(m['xesam:title'] ?? '').trim(),
		artist: artist.trim(),
		album: String(m['xesam:album'] ?? '').trim(),
		artUrl: String(m['mpris:artUrl'] ?? '').trim(),
		trackId: String(m['mpris:trackid'] ?? ''),
		durationSec: validLen ? lenUs / 1_000_000 : 0
	};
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

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
	const out = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function touchFileMtime(filePath: string): void {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return;
	try {
		const file = Gio.File.new_for_path(filePath);
		const nowSec = Math.floor(Date.now() / 1000);
		file.set_attribute_uint64('time::modified', nowSec, Gio.FileQueryInfoFlags.NONE, null);
	} catch {
		// ignore
	}
}

function writeFileAtomicSync(filePath: string, data: Uint8Array): boolean {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	if (!GLib) return false;
	try {
		const slash = filePath.lastIndexOf('/');
		if (slash > 0) GLib.mkdir_with_parents?.(filePath.slice(0, slash), 0o755);
		const tmp = `${filePath}.tmp.${Math.random().toString(36).slice(2, 8)}`;
		GLib.file_set_contents(tmp, data);
		if (Gio?.File) {
			const src = Gio.File.new_for_path(tmp);
			const dst = Gio.File.new_for_path(filePath);
			src.move(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
		}
		return true;
	} catch {
		return false;
	}
}

function evictArtCacheLru(cacheDir: string, maxFiles = ART_LRU_LIMIT): void {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return;
	try {
		const dir = Gio.File.new_for_path(cacheDir);
		if (!dir.query_exists(null)) return;
		const enumerator = dir.enumerate_children(
			'standard::name,standard::type,time::modified',
			Gio.FileQueryInfoFlags.NONE,
			null
		);
		const entries: Array<{ name: string; mtime: number }> = [];
		while (true) {
			const info = enumerator.next_file(null);
			if (!info) break;
			if (info.get_file_type?.() !== Gio.FileType.REGULAR) continue;
			const name = String(info.get_name() ?? '');
			if (!name || name.includes('.tmp.')) continue;
			const mtime = Number(info.get_attribute_uint64?.('time::modified') ?? 0);
			entries.push({ name, mtime });
		}
		enumerator.close(null);

		if (entries.length <= maxFiles) return;
		entries.sort((a, b) => a.mtime - b.mtime);
		const toDelete = entries.slice(0, entries.length - maxFiles);
		for (const item of toDelete) {
			try {
				Gio.File.new_for_path(`${cacheDir}/${item.name}`).delete(null);
			} catch {
				// ignore
			}
		}
	} catch {
		// ignore
	}
}

function toPublicPlayerInfo(rec: PlayerRecord): MediaPlayerInfo {
	return {
		busName: rec.busName,
		identity: rec.identity,
		...(rec.desktopEntry ? { desktopEntry: rec.desktopEntry } : {}),
		playing: rec.playing,
		title: rec.title,
		artist: rec.artist,
		album: rec.album,
		artUrl: rec.artUrl,
		artLocalPath: rec.artLocalPath
	};
}

class MprisMediaProvider implements MediaContract {
	readonly id = 'mpris';
	readonly apiVersion = 1 as const;

	#started = false;
	#signalIds: number[] = [];
	#ownerToBus = new Map<string, string>();
	#ignoredSenders = new Set<string>();
	#discoverInFlight = false;
	#lastDiscoverAt = 0;
	#lastPosSyncByBus = new Map<string, number>();
	#posSyncInFlight = new Set<string>();
	#soupSession: any = null;
	#activeCancellables = new Set<any>();
	#activeTimers = new Set<ReturnType<typeof setTimeout>>();
	#hdArtLookup: boolean;
	#artRequestSeq = new Map<string, number>();

	#playersMap = $state.raw<Record<string, PlayerRecord>>({});
	#selectedBusName = $state<string | null>(null);

	// 0 Hz position extrapolation anchor (updated ONLY on Seeked / PropertiesChanged / seek / player change)
	#anchorPosSec = $state(0);
	#anchorTs = $state(0);
	#anchorPlaying = $state(false);
	#anchorRate = $state(1);

	constructor(ctx: ModuleContext) {
		this.#hdArtLookup = Boolean(ctx.config.hdArtLookup ?? ctx.config['hd-art-lookup'] ?? false);
	}

	#getArtCacheDir(): string {
		return `${getCacheDir('shell')}/art`;
	}

	#getSoupSession(): any {
		if (this.#soupSession) return this.#soupSession;
		const Soup = getGI('Soup', '3.0');
		if (!Soup?.Session) return null;
		try {
			this.#soupSession = new Soup.Session();
			return this.#soupSession;
		} catch {
			return null;
		}
	}

	/**
	 * Native libsoup 3.0 streaming GET with per-request `Gio.Cancellable` timeout and hard
	 * `maxBytes` cap. Never mutates `session.timeout` and never spawns `curl`.
	 */
	#soupFetchBytes(url: string, timeoutMs = 8000, maxBytes = MAX_ART_BYTES): Promise<Uint8Array> {
		const Soup = getGI('Soup', '3.0');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const session = this.#getSoupSession();

		if (!session || !Soup?.Message || !Gio?.Cancellable || !GLib) {
			return Promise.reject(new Error('libsoup 3.0 unavailable'));
		}

		return new Promise<Uint8Array>((resolve, reject) => {
			let settled = false;
			const cancellable = new Gio.Cancellable();
			this.#activeCancellables.add(cancellable);

			let timeoutHandle: ReturnType<typeof setTimeout> | null = setTimeout(() => {
				timeoutHandle = null;
				try {
					cancellable.cancel();
				} catch {
					// ignore
				}
				finishError(new Error(`HTTP timeout (${timeoutMs}ms) for ${url}`));
			}, timeoutMs);
			this.#activeTimers.add(timeoutHandle);

			const cleanup = () => {
				this.#activeCancellables.delete(cancellable);
				if (timeoutHandle !== null) {
					clearTimeout(timeoutHandle);
					this.#activeTimers.delete(timeoutHandle);
					timeoutHandle = null;
				}
			};

			const finishOk = (bytes: Uint8Array) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(bytes);
			};

			const finishError = (err: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			};

			try {
				const msg = Soup.Message.new('GET', url);
				if (!msg) {
					finishError(new Error(`Invalid URL: ${url}`));
					return;
				}

				session.send_async(
					msg,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(_s: any, res: any) => {
						try {
							const stream = session.send_finish(res);
							const status = Number(msg.get_status?.() ?? 0);
							if (status < 200 || status >= 300) {
								try {
									stream?.close?.(null);
								} catch {
									// ignore
								}
								finishError(new Error(`HTTP ${status} for ${url}`));
								return;
							}

							const contentLength = Number(
								msg.get_response_headers?.()?.get_content_length?.() ?? 0
							);
							if (Number.isFinite(contentLength) && contentLength > maxBytes) {
								try {
									cancellable.cancel();
									stream?.close?.(null);
								} catch {
									// ignore
								}
								finishError(new Error(`Response exceeds ${maxBytes} byte cap`));
								return;
							}

							const chunks: Uint8Array[] = [];
							let total = 0;

							const readNext = () => {
								if (settled || !this.#started) {
									try {
										stream.close(null);
									} catch {
										// ignore
									}
									return;
								}
								stream.read_bytes_async(
									HTTP_CHUNK_BYTES,
									GLib.PRIORITY_DEFAULT ?? 0,
									cancellable,
									(_st: any, readRes: any) => {
										try {
											const gbytes = stream.read_bytes_finish(readRes);
											const raw = gbytes?.get_data?.();
											if (!raw || raw.byteLength === 0) {
												try {
													stream.close(null);
												} catch {
													// ignore
												}
												finishOk(concatChunks(chunks, total));
												return;
											}
											const chunk =
												raw instanceof Uint8Array ? raw : new Uint8Array(raw);
											total += chunk.byteLength;
											if (total > maxBytes) {
												try {
													cancellable.cancel();
													stream.close(null);
												} catch {
													// ignore
												}
												finishError(new Error(`Response exceeded ${maxBytes} byte cap`));
												return;
											}
											chunks.push(chunk);
											readNext();
										} catch (err) {
											try {
												stream.close(null);
											} catch {
												// ignore
											}
											finishError(err);
										}
									}
								);
							};

							readNext();
						} catch (err) {
							finishError(err);
						}
					}
				);
			} catch (err) {
				finishError(err);
			}
		});
	}

	#pickActiveRecord(): PlayerRecord | null {
		const all = Object.values(this.#playersMap);
		if (all.length === 0) return null;

		if (this.#selectedBusName) {
			const exact = all.find(
				(p) => p.busName === this.#selectedBusName || p.identity === this.#selectedBusName
			);
			if (exact) return exact;
		}

		const playing = all.filter((p) => p.playing);
		if (playing.length > 0) {
			playing.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
			return playing[0];
		}

		const withTrack = all.filter((p) => p.title || p.artist);
		if (withTrack.length > 0) {
			withTrack.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
			return withTrack[0];
		}
		return all[0];
	}

	#setPositionAnchor(posSec: number, playing: boolean, rate: number): void {
		this.#anchorPosSec = Math.max(0, Number.isFinite(posSec) ? posSec : 0);
		this.#anchorTs = Date.now();
		this.#anchorPlaying = playing;
		this.#anchorRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
	}

	#computeExtrapolatedPosition(durationSec: number): number {
		if (!this.#anchorPlaying) return this.#anchorPosSec;
		const elapsedSec = Math.max(0, (Date.now() - this.#anchorTs) / 1000);
		const extrapolated = this.#anchorPosSec + elapsedSec * this.#anchorRate;
		return durationSec > 0 ? Math.min(durationSec, extrapolated) : extrapolated;
	}

	get players(): MediaPlayerInfo[] {
		return Object.values(this.#playersMap)
			.sort((a, b) => Number(b.playing) - Number(a.playing) || b.lastActiveAt - a.lastActiveAt)
			.map(toPublicPlayerInfo);
	}

	get activePlayer(): MediaPlayerInfo | null {
		const rec = this.#pickActiveRecord();
		return rec ? toPublicPlayerInfo(rec) : null;
	}

	get playing(): boolean {
		return this.#pickActiveRecord()?.playing ?? false;
	}

	get title(): string {
		return this.#pickActiveRecord()?.title ?? '';
	}

	get artist(): string {
		return this.#pickActiveRecord()?.artist ?? '';
	}

	get album(): string {
		return this.#pickActiveRecord()?.album ?? '';
	}

	get artUrl(): string {
		return this.#pickActiveRecord()?.artUrl ?? '';
	}

	get artLocalPath(): string | null {
		return this.#pickActiveRecord()?.artLocalPath ?? null;
	}

	get positionSec(): number {
		const rec = this.#pickActiveRecord();
		if (!rec) return 0;
		return this.#computeExtrapolatedPosition(rec.durationSec);
	}

	get durationSec(): number {
		return this.#pickActiveRecord()?.durationSec ?? 0;
	}

	get canNext(): boolean {
		return this.#pickActiveRecord()?.canNext ?? false;
	}

	get canPrev(): boolean {
		return this.#pickActiveRecord()?.canPrev ?? false;
	}

	get canSeek(): boolean {
		const rec = this.#pickActiveRecord();
		return rec ? rec.canSeek || rec.durationSec > 0 : false;
	}

	get shuffle(): boolean {
		return this.#pickActiveRecord()?.shuffle ?? false;
	}

	get loopStatus(): MediaLoopStatus {
		return this.#pickActiveRecord()?.loopStatus ?? 'None';
	}

	get rate(): number {
		return this.#pickActiveRecord()?.rate ?? 1;
	}

	get minRate(): number {
		return this.#pickActiveRecord()?.minRate ?? 1;
	}

	get maxRate(): number {
		return this.#pickActiveRecord()?.maxRate ?? 1;
	}

	get volume(): number | null {
		return this.#pickActiveRecord()?.volume ?? null;
	}

	get canRaise(): boolean {
		return Boolean(this.#pickActiveRecord()?.canRaise);
	}

	get canQuit(): boolean {
		return Boolean(this.#pickActiveRecord()?.canQuit);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		const conn = getDbusConnection('session');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return;

		const flags = Gio.DBusSignalFlags?.NONE ?? 0;

		// Watch MPRIS2 players appearing and disappearing
		this.#signalIds.push(
			conn.signal_subscribe(
				DBUS_NAME,
				DBUS_NAME,
				'NameOwnerChanged',
				DBUS_PATH,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 3) return;
					const [name, oldOwner, newOwner] = unpacked;
					if (typeof name !== 'string' || !name.startsWith(MPRIS_PREFIX)) return;
					if (name === 'org.mpris.MediaPlayer2.playerctld') {
						if (oldOwner) this.#ignoredSenders.delete(String(oldOwner));
						if (newOwner) this.#ignoredSenders.add(String(newOwner));
						return;
					}

					if (oldOwner) this.#ownerToBus.delete(String(oldOwner));
					if (newOwner) {
						this.#ownerToBus.set(String(newOwner), name);
						void this.#inspectPlayer(name);
					} else if (name in this.#playersMap) {
						const next = { ...this.#playersMap };
						delete next[name];
						this.#playersMap = next;
						this.#artRequestSeq.delete(name);
						this.#lastPosSyncByBus.delete(name);
						if (this.#selectedBusName === name) {
							this.#selectedBusName = null;
						}
						const active = this.#pickActiveRecord();
						if (active) {
							void this.#syncPositionForBus(active.busName);
						} else {
							this.#setPositionAnchor(0, false, 1);
						}
					}
				}
			)
		);

		// Watch live PropertiesChanged on `/org/mpris/MediaPlayer2`
		this.#signalIds.push(
			conn.signal_subscribe(
				null,
				PROPS_IFACE,
				'PropertiesChanged',
				MPRIS_PATH,
				null,
				flags,
				(_c: any, sender: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					if (this.#ignoredSenders.has(sender)) return;
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [ifaceName, changed] = unpacked;
					if (ifaceName !== MPRIS_PLAYER_IFACE || !changed || typeof changed !== 'object') return;
					const busName = this.#ownerToBus.get(sender);
					if (busName) {
						this.#applyPlayerPatch(busName, changed);
					} else {
						const now = Date.now();
						if (!this.#discoverInFlight && now - this.#lastDiscoverAt >= 3000) {
							void this.#discoverPlayers();
						}
					}
				}
			)
		);

		// Watch instant Seeked signals (resyncs exact position anchor at 0 Hz idle!)
		this.#signalIds.push(
			conn.signal_subscribe(
				null,
				MPRIS_PLAYER_IFACE,
				'Seeked',
				MPRIS_PATH,
				null,
				flags,
				(_c: any, sender: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					if (this.#ignoredSenders.has(sender)) return;
					const unpacked = unpackVariant(params);
					const posUs = Number(Array.isArray(unpacked) ? unpacked[0] : unpacked);
					const busName = this.#ownerToBus.get(sender);
					const active = this.#pickActiveRecord();
					if (
						active &&
						(!busName || active.busName === busName) &&
						Number.isFinite(posUs) &&
						posUs >= 0 &&
						posUs < 1e15
					) {
						this.#setPositionAnchor(posUs / 1_000_000, active.playing, active.rate);
					}
				}
			)
		);

		await this.#discoverPlayers();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		for (const handle of this.#activeTimers) {
			clearTimeout(handle);
		}
		this.#activeTimers.clear();

		for (const cancellable of this.#activeCancellables) {
			try {
				cancellable.cancel();
			} catch {
				// ignore
			}
		}
		this.#activeCancellables.clear();

		if (this.#soupSession) {
			try {
				this.#soupSession.abort?.();
			} catch {
				// ignore
			}
			this.#soupSession = null;
		}

		const conn = getDbusConnection('session');
		if (conn) {
			for (const id of this.#signalIds) {
				try {
					conn.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#signalIds = [];
		this.#ownerToBus.clear();
		this.#ignoredSenders.clear();
		this.#lastPosSyncByBus.clear();
		this.#posSyncInFlight.clear();
		this.#artRequestSeq.clear();
		this.#discoverInFlight = false;
	}

	async #discoverPlayers(): Promise<void> {
		if (this.#discoverInFlight || !this.#started) return;
		this.#discoverInFlight = true;
		this.#lastDiscoverAt = Date.now();
		try {
			const names = await callDbusMethod<string[]>({
				bus: 'session',
				name: DBUS_NAME,
				path: DBUS_PATH,
				iface: DBUS_NAME,
				method: 'ListNames',
				timeoutMs: 2500
			});
			if (!this.#started || !Array.isArray(names)) return;

			// Cache playerctld's unique bus owner so its mirrored MPRIS signals are dropped in O(1)
			if (names.includes('org.mpris.MediaPlayer2.playerctld')) {
				const pcOwner = await callDbusMethod<string>({
					bus: 'session',
					name: DBUS_NAME,
					path: DBUS_PATH,
					iface: DBUS_NAME,
					method: 'GetNameOwner',
					signature: '(s)',
					args: ['org.mpris.MediaPlayer2.playerctld'],
					timeoutMs: 1200
				}).catch(() => '');
				if (pcOwner) this.#ignoredSenders.add(pcOwner);
			}

			const mprisNames = names.filter(
				(n) => n.startsWith(MPRIS_PREFIX) && n !== 'org.mpris.MediaPlayer2.playerctld'
			);
			await Promise.all(mprisNames.map((n) => this.#inspectPlayer(n)));
		} catch {
			// Session bus unavailable
		} finally {
			this.#discoverInFlight = false;
		}
	}

	async #inspectPlayer(busName: string): Promise<void> {
		if (!this.#started || busName === 'org.mpris.MediaPlayer2.playerctld') return;
		try {
			const [playerProps, rootProps, owner] = await Promise.all([
				getAllDbusProperties({
					bus: 'session',
					name: busName,
					path: MPRIS_PATH,
					iface: MPRIS_PLAYER_IFACE
				}),
				getAllDbusProperties({
					bus: 'session',
					name: busName,
					path: MPRIS_PATH,
					iface: MPRIS_ROOT_IFACE
				}).catch(() => ({} as Record<string, any>)),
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
			if (!this.#started) return;

			if (owner) this.#ownerToBus.set(owner, busName);

			const meta = parseMetadata(playerProps.Metadata);
			const status = String(playerProps.PlaybackStatus ?? 'Stopped');
			const playing = status === 'Playing';
			const rate = Number(playerProps.Rate ?? 1);
			const identity = String(rootProps.Identity ?? '').trim() || shortBusIdentity(busName);
			const desktopEntry = String(rootProps.DesktopEntry ?? '').trim() || undefined;

			const prev = this.#playersMap[busName];
			const sameArt = Boolean(
				prev &&
					prev.artUrl === meta.artUrl &&
					prev.title === meta.title &&
					prev.artist === meta.artist &&
					prev.artLocalPath !== null
			);
			const nextRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
			const rawMinRate = Number(playerProps.MinimumRate ?? 1);
			const rawMaxRate = Number(playerProps.MaximumRate ?? 1);
			const minRate = Number.isFinite(rawMinRate) && rawMinRate > 0 ? rawMinRate : 1;
			const maxRate = Number.isFinite(rawMaxRate) && rawMaxRate >= minRate ? rawMaxRate : Math.max(1, minRate);
			const hasVolume = 'Volume' in playerProps && Number.isFinite(Number(playerProps.Volume));
			const volume = hasVolume ? Math.max(0, Math.min(1, Number(playerProps.Volume))) : null;
			const canRaise = Boolean(rootProps.CanRaise);
			const canQuit = Boolean(rootProps.CanQuit);
			const canNext = Boolean(playerProps.CanGoNext ?? true);
			const canPrev = Boolean(playerProps.CanGoPrevious ?? true);
			const canSeek = Boolean(playerProps.CanSeek ?? meta.durationSec > 0);
			const shuffle = Boolean(playerProps.Shuffle ?? false);
			const loopStatus = normalizeLoopStatus(playerProps.LoopStatus);

			if (
				prev &&
				prev.identity === identity &&
				prev.desktopEntry === desktopEntry &&
				prev.status === status &&
				prev.playing === playing &&
				prev.title === meta.title &&
				prev.artist === meta.artist &&
				prev.album === meta.album &&
				prev.artUrl === meta.artUrl &&
				prev.trackId === meta.trackId &&
				prev.durationSec === meta.durationSec &&
				prev.rate === nextRate &&
				prev.minRate === minRate &&
				prev.maxRate === maxRate &&
				prev.volume === volume &&
				prev.canRaise === canRaise &&
				prev.canQuit === canQuit &&
				prev.canNext === canNext &&
				prev.canPrev === canPrev &&
				prev.canSeek === canSeek &&
				prev.shuffle === shuffle &&
				prev.loopStatus === loopStatus
			) {
				return;
			}

			const record: PlayerRecord = {
				busName,
				identity,
				desktopEntry,
				status,
				playing,
				title: meta.title,
				artist: meta.artist,
				album: meta.album,
				artUrl: meta.artUrl,
				artLocalPath: sameArt ? prev!.artLocalPath : null,
				trackId: meta.trackId,
				durationSec: meta.durationSec,
				rate: nextRate,
				minRate,
				maxRate,
				volume,
				canRaise,
				canQuit,
				canNext,
				canPrev,
				canSeek,
				shuffle,
				loopStatus,
				lastActiveAt: prev && !playing && !meta.title ? prev.lastActiveAt : Date.now()
			};

			this.#playersMap = { ...this.#playersMap, [busName]: record };
			if (!sameArt) {
				void this.#resolveArtForPlayer(busName, record.artUrl, record.title, record.artist, record.album);
			}

			if (this.#pickActiveRecord()?.busName === busName) {
				await this.#syncPositionForBus(busName);
			}
		} catch {
			// Player exited mid-inspection
		}
	}

	#applyPlayerPatch(busName: string, changed: Record<string, any>): void {
		const existing = this.#playersMap[busName];
		if (!existing) {
			void this.#inspectPlayer(busName);
			return;
		}

		let status = existing.status;
		let playing = existing.playing;
		let title = existing.title;
		let artist = existing.artist;
		let album = existing.album;
		let artUrl = existing.artUrl;
		let artLocalPath = existing.artLocalPath;
		let trackId = existing.trackId;
		let durationSec = existing.durationSec;
		let rate = existing.rate;
		let canNext = existing.canNext;
		let canPrev = existing.canPrev;
		let canSeek = existing.canSeek;
		let shuffle = existing.shuffle;
		let loopStatus = existing.loopStatus;
		let lastActiveAt = existing.lastActiveAt;

		let anyChanged = false;
		let trackChanged = false;
		let artChanged = false;
		let playbackChanged = false;

		if ('PlaybackStatus' in changed) {
			const nextStatus = String(changed.PlaybackStatus ?? 'Stopped');
			const nextPlaying = nextStatus === 'Playing';
			if (nextStatus !== status || nextPlaying !== playing) {
				status = nextStatus;
				playing = nextPlaying;
				playbackChanged = true;
				anyChanged = true;
				if (playing) lastActiveAt = Date.now();
			}
		}
		if ('Metadata' in changed) {
			const meta = parseMetadata(changed.Metadata);
			if (meta.title !== title || meta.artist !== artist || meta.trackId !== trackId) {
				trackChanged = true;
				anyChanged = true;
				lastActiveAt = Date.now();
			}
			if (meta.artUrl !== artUrl || trackChanged) {
				artChanged = true;
				artLocalPath = null;
				anyChanged = true;
			}
			if (meta.album !== album || meta.durationSec !== durationSec) {
				anyChanged = true;
			}
			title = meta.title;
			artist = meta.artist;
			album = meta.album;
			artUrl = meta.artUrl;
			trackId = meta.trackId;
			durationSec = meta.durationSec;
		}
		let volume = existing.volume;
		let minRate = existing.minRate;
		let maxRate = existing.maxRate;

		if ('Rate' in changed) {
			const r = Number(changed.Rate);
			if (Number.isFinite(r) && r > 0 && r !== rate) {
				rate = r;
				playbackChanged = true;
				anyChanged = true;
			}
		}
		if ('MinimumRate' in changed) {
			const r = Number(changed.MinimumRate);
			if (Number.isFinite(r) && r > 0 && r !== minRate) {
				minRate = r;
				anyChanged = true;
			}
		}
		if ('MaximumRate' in changed) {
			const r = Number(changed.MaximumRate);
			if (Number.isFinite(r) && r > 0 && r !== maxRate) {
				maxRate = r;
				anyChanged = true;
			}
		}
		if ('Volume' in changed) {
			const v = Number(changed.Volume);
			if (Number.isFinite(v)) {
				const clamped = Math.max(0, Math.min(1, v));
				if (clamped !== volume) {
					volume = clamped;
					anyChanged = true;
				}
			}
		}
		if ('CanGoNext' in changed) {
			const v = Boolean(changed.CanGoNext);
			if (v !== canNext) {
				canNext = v;
				anyChanged = true;
			}
		}
		if ('CanGoPrevious' in changed) {
			const v = Boolean(changed.CanGoPrevious);
			if (v !== canPrev) {
				canPrev = v;
				anyChanged = true;
			}
		}
		if ('CanSeek' in changed) {
			const v = Boolean(changed.CanSeek);
			if (v !== canSeek) {
				canSeek = v;
				anyChanged = true;
			}
		}
		if ('Shuffle' in changed) {
			const v = Boolean(changed.Shuffle);
			if (v !== shuffle) {
				shuffle = v;
				anyChanged = true;
			}
		}
		if ('LoopStatus' in changed) {
			const v = normalizeLoopStatus(changed.LoopStatus);
			if (v !== loopStatus) {
				loopStatus = v;
				anyChanged = true;
			}
		}

		if (!anyChanged) return;

		const next: PlayerRecord = {
			...existing,
			status,
			playing,
			title,
			artist,
			album,
			artUrl,
			artLocalPath,
			trackId,
			durationSec,
			rate,
			minRate,
			maxRate,
			volume,
			canNext,
			canPrev,
			canSeek,
			shuffle,
			loopStatus,
			lastActiveAt
		};

		this.#playersMap = { ...this.#playersMap, [busName]: next };

		if (artChanged) {
			void this.#resolveArtForPlayer(busName, next.artUrl, next.title, next.artist, next.album);
		}

		const active = this.#pickActiveRecord();
		if (active?.busName === busName) {
			if (trackChanged) {
				this.#setPositionAnchor(0, next.playing, next.rate);
				void this.#syncPositionForBus(busName, true);
			} else if (playbackChanged) {
				// Freeze/resume anchor smoothly immediately, then resync exact MPRIS Position once
				const current = this.#computeExtrapolatedPosition(next.durationSec);
				this.#setPositionAnchor(current, next.playing, next.rate);
				void this.#syncPositionForBus(busName);
			}
		}
	}

	async #syncPositionForBus(busName: string, force = false): Promise<void> {
		if (!this.#started) return;
		if (this.#posSyncInFlight.has(busName)) return;
		const now = Date.now();
		const last = this.#lastPosSyncByBus.get(busName) ?? 0;
		if (!force && now - last < 750) return;

		this.#posSyncInFlight.add(busName);
		this.#lastPosSyncByBus.set(busName, now);
		try {
			const posUs = await getDbusProperty<number>(
				{ bus: 'session', name: busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
				'Position'
			);
			if (!this.#started) return;
			const active = this.#pickActiveRecord();
			if (
				active?.busName === busName &&
				Number.isFinite(posUs) &&
				posUs >= 0 &&
				posUs < 1e15
			) {
				this.#setPositionAnchor(posUs / 1_000_000, active.playing, active.rate);
			}
		} catch {
			// Some players omit Position property; anchor remains cleanly extrapolated
		} finally {
			this.#posSyncInFlight.delete(busName);
		}
	}

	#setPlayerArtPath(busName: string, seq: number, localPath: string | null): void {
		if (!this.#started) return;
		if (this.#artRequestSeq.get(busName) !== seq) return;
		const existing = this.#playersMap[busName];
		if (!existing || existing.artLocalPath === localPath) return;
		this.#playersMap = {
			...this.#playersMap,
			[busName]: { ...existing, artLocalPath: localPath }
		};
	}

	async #resolveArtForPlayer(
		busName: string,
		artUrl: string,
		title: string,
		artist: string,
		album: string
	): Promise<void> {
		const seq = (this.#artRequestSeq.get(busName) ?? 0) + 1;
		this.#artRequestSeq.set(busName, seq);

		const GLib = getGI('GLib', '2.0');
		const cacheDir = this.#getArtCacheDir();

		if (!artUrl) {
			this.#setPlayerArtPath(busName, seq, null);
			if (this.#hdArtLookup && title) {
				await this.#fetchOptInHdArt(busName, seq, cacheDir, title, artist, album);
			}
			return;
		}

		if (artUrl.startsWith('file://')) {
			let localPath = artUrl.slice(7);
			try {
				localPath = decodeURIComponent(localPath);
			} catch {
				// keep raw path
			}
			this.#setPlayerArtPath(busName, seq, localPath);
			if (this.#hdArtLookup && title && isLowResImage(localPath)) {
				await this.#fetchOptInHdArt(busName, seq, cacheDir, title, artist, album);
			}
			return;
		}

		if (!artUrl.startsWith('https://') && !artUrl.startsWith('http://')) {
			this.#setPlayerArtPath(busName, seq, null);
			return;
		}

		const targetUrl = upgradeArtUrl(artUrl);
		const destPath = `${cacheDir}/${fnv1aHex(targetUrl)}.img`;

		if (GLib?.file_test?.(destPath, GLib.FileTest.IS_REGULAR)) {
			touchFileMtime(destPath);
			this.#setPlayerArtPath(busName, seq, destPath);
			if (this.#hdArtLookup && title && isLowResImage(destPath)) {
				await this.#fetchOptInHdArt(busName, seq, cacheDir, title, artist, album);
			}
			return;
		}

		try {
			const bytes = await this.#soupFetchBytes(targetUrl, 8000, MAX_ART_BYTES);
			if (!this.#started || this.#artRequestSeq.get(busName) !== seq) return;
			if (bytes.byteLength > 0 && writeFileAtomicSync(destPath, bytes)) {
				evictArtCacheLru(cacheDir, ART_LRU_LIMIT);
				this.#setPlayerArtPath(busName, seq, destPath);
				if (this.#hdArtLookup && title && isLowResImage(destPath)) {
					await this.#fetchOptInHdArt(busName, seq, cacheDir, title, artist, album);
				}
			}
		} catch {
			// Remote cover unavailable; keep null gracefully
		}
	}

	async #fetchOptInHdArt(
		busName: string,
		seq: number,
		cacheDir: string,
		title: string,
		artist: string,
		album: string
	): Promise<void> {
		if (!this.#hdArtLookup || !this.#started) return;
		const cleanTitle = title.replace(/\s*\([^)]*(official|video|lyrics|audio)[^)]*\)/gi, '').trim();
		if (!cleanTitle) return;

		const key = `${artist.toLowerCase()}|${cleanTitle.toLowerCase()}`;
		const destPath = `${cacheDir}/hd_${fnv1aHex(key)}.jpg`;
		const GLib = getGI('GLib', '2.0');

		if (GLib?.file_test?.(destPath, GLib.FileTest.IS_REGULAR)) {
			touchFileMtime(destPath);
			this.#setPlayerArtPath(busName, seq, destPath);
			return;
		}

		try {
			const term = encodeURIComponent([artist, cleanTitle, album].filter(Boolean).join(' '));
			const searchUrl = `https://itunes.apple.com/search?term=${term}&entity=song&limit=3`;
			const jsonBytes = await this.#soupFetchBytes(searchUrl, 6000, 512 * 1024);
			if (!this.#started || this.#artRequestSeq.get(busName) !== seq) return;

			const json = JSON.parse(new TextDecoder('utf-8').decode(jsonBytes));
			const results: any[] = Array.isArray(json?.results) ? json.results : [];
			const art100 = results.find((r) => typeof r?.artworkUrl100 === 'string')?.artworkUrl100;
			if (!art100) return;

			const art600 = String(art100).replace(/\/\d+x\d+bb\./i, '/600x600bb.');
			const imgBytes = await this.#soupFetchBytes(art600, 8000, MAX_ART_BYTES);
			if (!this.#started || this.#artRequestSeq.get(busName) !== seq) return;

			if (imgBytes.byteLength > 0 && writeFileAtomicSync(destPath, imgBytes)) {
				evictArtCacheLru(cacheDir, ART_LRU_LIMIT);
				this.#setPlayerArtPath(busName, seq, destPath);
			}
		} catch {
			// Keep existing local cover gracefully
		}
	}

	async playPause(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'PlayPause',
			timeoutMs: 2500
		});
	}

	async next(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'Next',
			timeoutMs: 2500
		});
	}

	async prev(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'Previous',
			timeoutMs: 2500
		});
	}

	async seek(sec: number): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		const clamped = Math.max(
			0,
			active.durationSec > 0 ? Math.min(active.durationSec, sec) : sec
		);
		const targetUs = Math.round(clamped * 1_000_000);

		if (active.trackId && active.trackId.startsWith('/')) {
			try {
				await callDbusMethod({
					bus: 'session',
					name: active.busName,
					path: MPRIS_PATH,
					iface: MPRIS_PLAYER_IFACE,
					method: 'SetPosition',
					signature: '(ox)',
					args: [active.trackId, targetUs],
					timeoutMs: 2500
				});
				this.#setPositionAnchor(clamped, active.playing, active.rate);
				return;
			} catch {
				// Fall back to relative Seek if player rejects SetPosition
			}
		}

		const current = this.#computeExtrapolatedPosition(active.durationSec);
		const deltaUs = Math.round((clamped - current) * 1_000_000);
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_PLAYER_IFACE,
			method: 'Seek',
			signature: '(x)',
			args: [deltaUs],
			timeoutMs: 2500
		});
		this.#setPositionAnchor(clamped, active.playing, active.rate);
	}

	async selectPlayer(busName: string): Promise<void> {
		if (!busName) {
			this.#selectedBusName = null;
		} else {
			this.#selectedBusName = busName;
		}
		const active = this.#pickActiveRecord();
		if (active) {
			await this.#syncPositionForBus(active.busName);
		}
	}

	async setShuffle(enabled: boolean): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		await setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'Shuffle',
			'b',
			enabled
		);
	}

	async setLoopStatus(status: MediaLoopStatus): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		await setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'LoopStatus',
			's',
			status
		);
	}

	async setRate(rate: number): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !Number.isFinite(rate) || rate <= 0) return;
		const clamped = Math.max(active.minRate, Math.min(active.maxRate, rate));
		await setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'Rate',
			'd',
			clamped
		);
	}

	async setVolume(volume: number): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !Number.isFinite(volume)) return;
		const clamped = Math.max(0, Math.min(1, volume));
		await setDbusProperty(
			{ bus: 'session', name: active.busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			'Volume',
			'd',
			clamped
		);
	}

	async raise(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !active.canRaise) return;
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_ROOT_IFACE,
			method: 'Raise',
			timeoutMs: 2500
		});
	}

	async quit(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !active.canQuit) return;
		await callDbusMethod({
			bus: 'session',
			name: active.busName,
			path: MPRIS_PATH,
			iface: MPRIS_ROOT_IFACE,
			method: 'Quit',
			timeoutMs: 2500
		});
	}
}

export const mprisModule: ModuleBehavior = {
	probe: () => Boolean(getDbusConnection('session')),
	async start(ctx: ModuleContext) {
		const instance = new MprisMediaProvider(ctx);
		await instance.start();
		ctx.provide<MediaContract>('media', instance);
		return () => instance.stop();
	}
};

export default mprisModule;
