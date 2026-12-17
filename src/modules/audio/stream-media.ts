/**
 * Pure MPRIS <-> PipeWire Audio Stream Matcher (`src/modules/audio/stream-media.ts`).
 *
 * Enriches PipeWire per-app mixer rows (especially Chromium/Helium where `media.name` is
 * hardcoded to `"Playback"`) with live track metadata from the optional `'media'` capability.
 * Zero GTK/GI/host/cross-module imports.
 */

import type { AudioStreamInfo, MediaContract, MediaPlayerInfo } from './deps.types.ts';

const GENERIC_MEDIA_RE =
	/^(?:playback|audio\s*stream|audiostream|audio\s*callback|output|audio|sound)$/i;

const GENERIC_BROWSER_IDENTITY_SET = new Set([
	'helium',
	'chromium',
	'chrome',
	'google chrome',
	'google-chrome',
	'firefox',
	'mozilla firefox',
	'zen',
	'zen browser',
	'brave',
	'brave browser',
	'vivaldi',
	'microsoft edge',
	'edge',
	'opera',
	'librewolf',
	'floorp',
	'waterfox',
	'thorium',
	'epiphany',
	'gnome web',
	'web',
	'qutebrowser',
	'falkon',
	'midori',
	'electron',
	'plasma browser integration',
	'browser',
	'media player'
]);

const CHROMIUM_FAMILY_TOKENS = [
	'helium',
	'chromium',
	'google-chrome',
	'chrome',
	'brave',
	'vivaldi',
	'msedge',
	'edge',
	'opera',
	'thorium',
	'ungoogled-chromium',
	'arc'
] as const;

const GECKO_FAMILY_TOKENS = [
	'firefox',
	'mozilla',
	'librewolf',
	'floorp',
	'waterfox',
	'zen'
] as const;

function normalizeIdent(raw: string | null | undefined): string {
	const clean = (raw ?? '').trim().toLowerCase().replace(/\.desktop$/i, '');
	if (!clean) return '';
	if (clean.startsWith('/')) {
		return clean.split('/').pop() ?? '';
	}
	return clean;
}

function compactAlnum(raw: string): string {
	return raw.replace(/[^a-z0-9]+/g, '');
}

function collectNormalizedTokens(rawValues: readonly (string | null | undefined)[]): string[] {
	const out = new Set<string>();
	for (const raw of rawValues) {
		const norm = normalizeIdent(raw);
		if (!norm) continue;
		out.add(norm);
		const compact = compactAlnum(norm);
		if (compact) out.add(compact);
		for (const part of norm.split(/[\s._:/-]+/)) {
			if (part.length >= 3) out.add(part);
		}
	}
	return [...out];
}

function extractMprisBusBase(busName: string | undefined): string {
	if (!busName) return '';
	const prefix = 'org.mpris.MediaPlayer2.';
	const tail = busName.startsWith(prefix) ? busName.slice(prefix.length) : busName;
	const instIdx = tail.indexOf('.instance');
	return (instIdx >= 0 ? tail.slice(0, instIdx) : tail).trim().toLowerCase();
}

export function extractMprisBusPid(busName: string | undefined): number | null {
	if (!busName) return null;
	const m = /\.instance_?(\d+)$/i.exec(busName.trim());
	if (!m) return null;
	const pid = Number.parseInt(m[1], 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function detectBrowserFamily(tokens: readonly string[]): 'chromium' | 'gecko' | null {
	for (const tok of tokens) {
		if (
			CHROMIUM_FAMILY_TOKENS.some(
				(k) => tok === k || tok === compactAlnum(k) || tok.startsWith(`${k}-`)
			)
		) {
			return 'chromium';
		}
		if (
			GECKO_FAMILY_TOKENS.some(
				(k) => tok === k || tok === compactAlnum(k) || tok.startsWith(`${k}-`)
			)
		) {
			return 'gecko';
		}
	}
	return null;
}

export function isGenericMediaName(mediaName: string | undefined, appName: string): boolean {
	const clean = mediaName?.trim() ?? '';
	if (!clean) return true;
	if (clean.toLowerCase() === appName.trim().toLowerCase()) return true;
	return GENERIC_MEDIA_RE.test(clean);
}

export function formatMediaTrackText(player: Pick<MediaPlayerInfo, 'title' | 'artist'>): string {
	const title = player.title?.trim() ?? '';
	if (!title) return '';
	const artist = player.artist?.trim() ?? '';
	return artist ? `${title} · ${artist}` : title;
}

function isBrowserTabBusName(busName: string | undefined): boolean {
	return Boolean(busName && busName.startsWith('browser:tab:'));
}

function isBrowserTabPlayer(player: Pick<MediaPlayerInfo, 'busName' | 'source'>): boolean {
	return player.source === 'browser' || isBrowserTabBusName(player.busName);
}

function parseBrowserTabId(player: Pick<MediaPlayerInfo, 'busName' | 'tabId'>): number | undefined {
	if (typeof player.tabId === 'number' && Number.isInteger(player.tabId) && player.tabId > 0) {
		return player.tabId;
	}
	if (player.busName?.startsWith('browser:tab:')) {
		const parsed = Number(player.busName.slice('browser:tab:'.length));
		if (Number.isInteger(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

export function matchMediaPlayersForApp(
	app: { name: string; appId?: string; iconName?: string | null; pid?: number },
	media: MediaContract | null | undefined
): MediaPlayerInfo[] {
	if (!media) return [];

	const candidates: MediaPlayerInfo[] = [];
	const seenBus = new Set<string>();
	const pushCandidate = (player: MediaPlayerInfo | null | undefined) => {
		if (!player) return;
		const hasContent = Boolean(
			player.title?.trim() || (isBrowserTabPlayer(player) && player.identity?.trim())
		);
		if (!hasContent) return;
		if (player.busName && seenBus.has(player.busName)) return;
		if (player.busName) seenBus.add(player.busName);
		candidates.push(player);
	};

	for (const pl of media.players ?? []) pushCandidate(pl);
	pushCandidate(media.activePlayer);
	if (candidates.length === 0) return [];

	const appPid = typeof app.pid === 'number' && app.pid > 0 ? app.pid : null;
	const appExact = new Set<string>();
	for (const raw of [app.appId, app.name, app.iconName]) {
		const norm = normalizeIdent(raw);
		if (!norm) continue;
		appExact.add(norm);
		const compact = compactAlnum(norm);
		if (compact) appExact.add(compact);
	}
	const appTokens = collectNormalizedTokens([app.appId, app.name, app.iconName]);
	const appFamily = detectBrowserFamily(appTokens);

	const scored: Array<{ player: MediaPlayerInfo; score: number }> = [];

	for (const player of candidates) {
		const busBase = extractMprisBusBase(player.busName);
		const playerPid = player.pid ?? extractMprisBusPid(player.busName);
		const pidMatch = Boolean(appPid && playerPid && appPid === playerPid);

		const playerExact = new Set<string>();
		for (const raw of [player.desktopEntry, player.identity, busBase]) {
			const norm = normalizeIdent(raw);
			if (!norm) continue;
			playerExact.add(norm);
			const compact = compactAlnum(norm);
			if (compact) playerExact.add(compact);
		}

		let matchScore = 0;
		for (const key of appExact) {
			if (playerExact.has(key)) {
				matchScore = 300;
				break;
			}
		}

		if (matchScore === 0) {
			const playerTokens = collectNormalizedTokens([player.desktopEntry, player.identity, busBase]);
			for (const aTok of appTokens) {
				if (aTok.length < 3) continue;
				for (const pTok of playerTokens) {
					if (pTok.length < 3) continue;
					if (aTok === pTok || aTok.includes(pTok) || pTok.includes(aTok)) {
						matchScore = 200;
						break;
					}
				}
				if (matchScore > 0) break;
			}
		}

		if (matchScore === 0 && appFamily !== null) {
			const engineTokens = collectNormalizedTokens([player.desktopEntry, busBase, player.identity]);
			const playerFamily = detectBrowserFamily(engineTokens);
			if (playerFamily === appFamily) {
				matchScore = 100;
			}
		}

		if (pidMatch) {
			matchScore = Math.max(matchScore, 300);
		}

		if (matchScore === 0) continue;

		let score = matchScore;
		if (pidMatch) score += 500;
		if (player.playing) score += 20;
		if (media.activePlayer?.busName && player.busName === media.activePlayer.busName) score += 10;

		scored.push({ player, score });
	}

	scored.sort((a, b) => b.score - a.score);
	return scored.map((entry) => entry.player);
}

export function matchMediaPlayerForApp(
	app: { name: string; appId?: string; iconName?: string | null; pid?: number },
	media: MediaContract | null | undefined
): MediaPlayerInfo | null {
	return matchMediaPlayersForApp(app, media)[0] ?? null;
}

export function resolveSoleActiveStreamId(
	streams: readonly AudioStreamInfo[]
): string | number | null {
	let activeId: string | number | null = null;
	for (const st of streams) {
		if (!st.active) continue;
		if (activeId !== null) return null;
		activeId = st.id;
	}
	return activeId;
}

export function isGenericBrowserIdentity(name: string | null | undefined): boolean {
	const norm = normalizeIdent(name);
	if (!norm) return false;
	return (
		GENERIC_BROWSER_IDENTITY_SET.has(norm) ||
		GENERIC_BROWSER_IDENTITY_SET.has(norm.replace(/[-_]+/g, ' '))
	);
}

export function isBrowserApp(app: {
	name: string;
	appId?: string;
	iconName?: string | null;
}): boolean {
	const tokens = collectNormalizedTokens([app.appId, app.name, app.iconName]);
	if (detectBrowserFamily(tokens) !== null) return true;
	return isGenericBrowserIdentity(app.name) || isGenericBrowserIdentity(app.appId);
}

export interface StreamMediaPresentation {
	title: string;
	trackText: string;
	promotedService: boolean;
	artPath: string | null;
	iconHint: { name?: string; appId?: string; iconName?: string | null };
	tooltip?: string;
}

export function resolveStreamMediaPresentation(
	app: { name: string; appId?: string; iconName?: string | null },
	matchedPlayer: MediaPlayerInfo | null,
	options?: { allowPromote?: boolean; fallbackArtPath?: string | null }
): StreamMediaPresentation {
	const fullTrackText = matchedPlayer ? formatMediaTrackText(matchedPlayer) : '';
	const identity = matchedPlayer?.identity?.trim() ?? '';
	const unpromotedTooltip =
		matchedPlayer &&
		fullTrackText &&
		identity &&
		identity.toLowerCase() !== app.name.trim().toLowerCase()
			? `${identity} — ${fullTrackText}`
			: fullTrackText || undefined;

	if (!matchedPlayer || options?.allowPromote === false) {
		return {
			title: app.name,
			trackText: fullTrackText,
			promotedService: false,
			artPath: null,
			iconHint: { name: app.name, appId: app.appId, iconName: app.iconName },
			tooltip: unpromotedTooltip
		};
	}

	const artPath = matchedPlayer.artLocalPath?.trim() || options?.fallbackArtPath?.trim() || null;
	const browser = isBrowserApp(app);

	if (browser && identity && !isGenericBrowserIdentity(identity)) {
		return {
			title: identity,
			trackText: fullTrackText,
			promotedService: true,
			artPath,
			iconHint: { name: identity, appId: identity, iconName: null },
			tooltip: fullTrackText ? `${identity} — ${fullTrackText} (${app.name})` : `${identity} (${app.name})`
		};
	}

	const trackTitle = matchedPlayer.title?.trim() ?? '';
	if (browser && (!identity || isGenericBrowserIdentity(identity)) && trackTitle) {
		const artist = matchedPlayer.artist?.trim() ?? '';
		return {
			title: trackTitle,
			trackText: artist,
			promotedService: true,
			artPath,
			iconHint: { name: 'music', appId: undefined, iconName: null },
			tooltip: artist ? `${trackTitle} · ${artist} (${app.name})` : `${trackTitle} (${app.name})`
		};
	}

	return {
		title: app.name,
		trackText: fullTrackText,
		promotedService: false,
		artPath,
		iconHint: { name: app.name, appId: app.appId, iconName: app.iconName },
		tooltip: fullTrackText || undefined
	};
}

export interface CardProfileSummary {
	label: string;
	badge: string | null;
}

export function parseCardProfileSummary(
	description: string | null | undefined
): CardProfileSummary {
	const raw = description?.trim() ?? '';
	if (!raw) return { label: 'Default', badge: null };

	let badge: string | null = null;
	let label = raw;

	const codecMatch = raw.match(/,\s*codec\s+([^)]+)/i);
	if (codecMatch) {
		const token = codecMatch[1].trim();
		if (token) badge = token;
		label = raw.replace(/,\s*codec\s+[^)]+/i, '');
	}

	label = label
		.replace(/\bHigh Fidelity Playback\s*\(A2DP Sink\)/i, 'High Fidelity (A2DP)')
		.replace(/\bHeadset Head Unit\s*\(HSP\/HFP\)/i, 'Headset (HSP/HFP)')
		.replace(/\bHandsfree Head Unit\s*\(HFP\)/i, 'Handsfree (HFP)')
		.replace(/\s{2,}/g, ' ')
		.trim();

	if (!badge) {
		if (/\bA2DP\b/i.test(raw)) badge = 'A2DP';
		else if (/\bHSP\/HFP\b|\bHFP\b/i.test(raw)) badge = 'HFP';
	}

	return { label: label || raw, badge };
}

export interface BoundStreamMedia {
	readonly busName: string;
	readonly identity: string;
	readonly desktopEntry?: string;
	readonly tabId?: number;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artLocalPath: string | null;
	readonly livePlaying: boolean;
	readonly updatedAt: number;
}

function sameBoundContent(
	a: BoundStreamMedia | undefined,
	b: Omit<BoundStreamMedia, 'updatedAt'>
): boolean {
	if (!a) return false;
	return (
		a.busName === b.busName &&
		a.identity === b.identity &&
		(a.desktopEntry ?? '') === (b.desktopEntry ?? '') &&
		(a.tabId ?? null) === (b.tabId ?? null) &&
		a.title === b.title &&
		a.artist === b.artist &&
		a.album === b.album &&
		(a.artLocalPath ?? null) === (b.artLocalPath ?? null) &&
		a.livePlaying === b.livePlaying
	);
}

function makeBoundRecord(
	prev: BoundStreamMedia | undefined,
	next: Omit<BoundStreamMedia, 'updatedAt'>,
	nowMs: number
): BoundStreamMedia {
	return {
		...next,
		updatedAt: sameBoundContent(prev, next) ? prev!.updatedAt : nowMs
	};
}

function matchesPlayerIdentityAndTitle(
	binding: BoundStreamMedia | undefined,
	player: MediaPlayerInfo
): boolean {
	if (!binding) return false;
	return (
		binding.identity.trim().toLowerCase() === (player.identity ?? '').trim().toLowerCase() &&
		binding.title.trim().toLowerCase() === (player.title ?? '').trim().toLowerCase()
	);
}

function resolveMatchedPlayerArt(
	player: MediaPlayerInfo,
	media: MediaContract | null | undefined
): string | null {
	const own = player.artLocalPath?.trim();
	if (own) return own;
	if (media?.activePlayer?.busName && player.busName === media.activePlayer.busName) {
		const activeArt = media.artLocalPath?.trim();
		if (activeArt) return activeArt;
	}
	return null;
}

function pickMostRecentStream(
	candidates: readonly AudioStreamInfo[],
	bindings: ReadonlyMap<string, BoundStreamMedia>
): AudioStreamInfo {
	return candidates.reduce((best, cur) =>
		(bindings.get(String(cur.id))?.updatedAt ?? 0) >=
		(bindings.get(String(best.id))?.updatedAt ?? 0)
			? cur
			: best
	);
}

function resolveStickyArtPath(
	playerArt: string | null,
	prev: BoundStreamMedia | undefined,
	player: MediaPlayerInfo
): string | null {
	if (playerArt) return playerArt;
	if (prev?.artLocalPath && matchesPlayerIdentityAndTitle(prev, player)) {
		return prev.artLocalPath;
	}
	return null;
}

export interface StreamActivityMeta {
	readonly firstSeenAt: number;
	readonly lastAudibleStartAt: number;
	readonly lastAudibleStopAt: number;
	readonly lastUncorkAt: number;
	readonly lastMprisBindAt: number;
	readonly prevAudible?: boolean;
	readonly prevActive?: boolean;
}

export interface StreamRollbackHint {
	readonly binding: BoundStreamMedia;
	readonly replacedBusName: string;
	readonly replacedIdentity: string;
	readonly replacedTitle: string;
	readonly replacedAt: number;
}

export interface DepartedTrackHint {
	readonly streamId: string;
	readonly departedAt: number;
}

export interface StreamCorrelationState {
	readonly bindings: ReadonlyMap<string, BoundStreamMedia>;
	readonly streamIds: ReadonlySet<string>;
	readonly activityMeta: ReadonlyMap<string, StreamActivityMeta>;
	readonly rollbacks: ReadonlyMap<string, StreamRollbackHint>;
	readonly departedTracks: ReadonlyMap<string, DepartedTrackHint>;
}

const ROLLBACK_TTL_MS = 3000;
const DEPARTED_TRACK_TTL_MS = 4000;

export function createStreamCorrelationState(): StreamCorrelationState {
	return {
		bindings: new Map(),
		streamIds: new Set(),
		activityMeta: new Map(),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
}

function makeTrackKey(busName: string, identity: string, title: string): string {
	return `${busName.trim()}|${identity.trim().toLowerCase()}|${title.trim().toLowerCase()}`;
}

export function updateStreamActivityMeta(
	streams: readonly AudioStreamInfo[],
	prevMeta: ReadonlyMap<string, StreamActivityMeta>,
	nowMs = Date.now()
): Map<string, StreamActivityMeta> {
	const next = new Map<string, StreamActivityMeta>();
	for (const st of streams) {
		const key = String(st.id);
		const prev = prevMeta.get(key);
		const firstSeenAt = prev?.firstSeenAt ?? nowMs;
		let lastAudibleStartAt = prev?.lastAudibleStartAt ?? 0;
		let lastAudibleStopAt = prev?.lastAudibleStopAt ?? 0;
		let lastUncorkAt = prev?.lastUncorkAt ?? 0;
		const lastMprisBindAt = prev?.lastMprisBindAt ?? 0;

		if (st.active && prev?.prevActive === false) {
			lastUncorkAt = nowMs;
		}

		if (st.audible === true && prev?.prevAudible !== true) {
			const confirmedExistingBind =
				Boolean(prev) &&
				prev!.prevAudible === undefined &&
				lastMprisBindAt >= Math.max(firstSeenAt, lastUncorkAt);
			if (!confirmedExistingBind) {
				lastAudibleStartAt = nowMs;
			}
		} else if (st.audible === false && prev?.prevAudible === true) {
			lastAudibleStopAt = nowMs;
		}

		next.set(key, {
			firstSeenAt,
			lastAudibleStartAt,
			lastAudibleStopAt,
			lastUncorkAt,
			lastMprisBindAt,
			prevAudible: st.audible,
			prevActive: st.active
		});
	}
	return next;
}

function streamOnsetMs(
	st: AudioStreamInfo,
	activityMeta: ReadonlyMap<string, StreamActivityMeta> | undefined
): number {
	const meta = activityMeta?.get(String(st.id));
	if (!meta) return 0;
	return Math.max(meta.firstSeenAt, meta.lastAudibleStartAt, meta.lastUncorkAt ?? 0);
}

function markMprisBind(
	metaMap: Map<string, StreamActivityMeta>,
	streamKey: string,
	nowMs: number
): void {
	const cur = metaMap.get(streamKey);
	if (cur) {
		metaMap.set(streamKey, { ...cur, lastMprisBindAt: nowMs });
	}
}

function pickStrictBucketMprisOwner(
	bucket: readonly AudioStreamInfo[],
	player: MediaPlayerInfo,
	bindings: ReadonlyMap<string, BoundStreamMedia>,
	prevStreamIds: ReadonlySet<string>,
	nowMs: number,
	activityMeta?: ReadonlyMap<string, StreamActivityMeta>,
	isDepartedTrack = false
): AudioStreamInfo | null {
	const allUncorkedProbed = bucket.every((s) => !s.active || s.audible !== undefined);

	if (player.playing) {
		const audibleStreams = bucket.filter((s) => s.audible === true);
		const playerIdentity = (player.identity ?? '').trim().toLowerCase();

		// Check exact matches first (before Rule 1 & Rule 2) so brief speech pauses on
		// the true owner never get stolen onto an audible sibling.
		const exactMatches = bucket.filter((s) =>
			matchesPlayerIdentityAndTitle(bindings.get(String(s.id)), player)
		);
		if (exactMatches.length === 1) {
			const exact = exactMatches[0];
			if (exact.active || audibleStreams.every((s) => bindings.has(String(s.id)))) {
				return exact;
			}
		}
		if (exactMatches.length > 1) {
			const audibleExact = exactMatches.filter((s) => s.audible === true);
			if (audibleExact.length > 0) {
				return audibleExact.length === 1
					? audibleExact[0]
					: pickMostRecentStream(audibleExact, bindings);
			}
			const activeExact = exactMatches.filter((s) => s.active);
			const pool = activeExact.length > 0 ? activeExact : exactMatches;
			return pool.length === 1 ? pool[0] : pickMostRecentStream(pool, bindings);
		}

		// Rule 1 (Confirmed sole audible stream): wait until every uncorked sibling's probe reports,
		// and preserve same-service continuity when a corked sibling is resuming on the new track.
		if (allUncorkedProbed && audibleStreams.length === 1) {
			const soleAudible = audibleStreams[0];
			const soleBind = bindings.get(String(soleAudible.id));
			if (
				soleBind &&
				playerIdentity &&
				soleBind.identity.trim().toLowerCase() !== playerIdentity
			) {
				const sameServiceSiblings = bucket.filter(
					(s) =>
						s.id !== soleAudible.id &&
						bindings.get(String(s.id))?.identity.trim().toLowerCase() === playerIdentity
				);
				if (sameServiceSiblings.length === 1) {
					return sameServiceSiblings[0];
				}
			}
			return soleAudible;
		}

		// Rule 2 (Simultaneous playback across 2+ audible streams)
		if (audibleStreams.length > 1) {
			// 2a. brandNewUnbound FIRST
			const brandNewUnbound = bucket.filter(
				(s) => !prevStreamIds.has(String(s.id)) && !bindings.has(String(s.id))
			);
			if (
				brandNewUnbound.length === 1 &&
				bucket.every((s) => s === brandNewUnbound[0] || bindings.has(String(s.id)))
			) {
				return brandNewUnbound[0];
			}

			// 2b. Sole unboundAudible SECOND (unless another unbound uncorked sibling is still warming up)
			const unboundAudible = audibleStreams.filter((s) => !bindings.has(String(s.id)));
			const hasOtherUnboundWarming = bucket.some(
				(s) => s.active && s.audible === undefined && !bindings.has(String(s.id))
			);
			if (
				unboundAudible.length === 1 &&
				unboundAudible.length < audibleStreams.length &&
				!hasOtherUnboundWarming
			) {
				return unboundAudible[0];
			}

			// 2c. Fresh, unconsumed onset THIRD (only once all uncorked probes have reported)
			if (allUncorkedProbed && activityMeta) {
				const ranked = audibleStreams
					.map((s) => ({ stream: s, onset: streamOnsetMs(s, activityMeta) }))
					.sort((a, b) => b.onset - a.onset);
				const top = ranked[0];
				const second = ranked[1];
				const topLastBind = activityMeta.get(String(top.stream.id))?.lastMprisBindAt ?? 0;
				if (
					top.onset > 0 &&
					nowMs - top.onset <= 3000 &&
					top.onset - second.onset >= 500 &&
					top.onset > topLastBind
				) {
					return top.stream;
				}
			}

			// 2d. sameService continuity FOURTH (only once all uncorked probes have reported)
			if (allUncorkedProbed && playerIdentity) {
				const sameService = audibleStreams.filter(
					(s) => bindings.get(String(s.id))?.identity.trim().toLowerCase() === playerIdentity
				);
				if (sameService.length === 1) return sameService[0];
			}

			return null;
		}

		// Rule 3 (Probe warmup or corked players)
		const uncorked = bucket.filter((s) => s.active);
		if (uncorked.length === 1) return uncorked[0];

		const brandNewUnbound = bucket.filter(
			(s) => !prevStreamIds.has(String(s.id)) && !bindings.has(String(s.id))
		);
		if (
			brandNewUnbound.length === 1 &&
			bucket.every((s) => s === brandNewUnbound[0] || bindings.has(String(s.id)))
		) {
			return brandNewUnbound[0];
		}

		return null;
	}

	const exactMatches = bucket.filter((s) =>
		matchesPlayerIdentityAndTitle(bindings.get(String(s.id)), player)
	);
	if (exactMatches.length === 1) return exactMatches[0];
	if (exactMatches.length > 1) {
		const nonAudible = exactMatches.filter((s) => s.audible !== true);
		const pool = nonAudible.length > 0 ? nonAudible : exactMatches;
		return pool.length === 1 ? pool[0] : pickMostRecentStream(pool, bindings);
	}

	if (allUncorkedProbed && !isDepartedTrack) {
		const silentStreams = bucket.filter((s) => s.audible === false);
		if (silentStreams.length === 1 && !bindings.has(String(silentStreams[0].id))) {
			return silentStreams[0];
		}
	}

	return null;
}

function pickPreferredCandidateStream(
	candidates: readonly AudioStreamInfo[],
	bindings: ReadonlyMap<string, BoundStreamMedia>,
	preferPlaying: boolean
): AudioStreamInfo {
	if (candidates.length === 1) return candidates[0];
	const statePool = preferPlaying
		? candidates.filter((s) => s.active && s.audible === true)
		: candidates.filter((s) => !s.active || s.audible === false);
	const pool = statePool.length > 0 ? statePool : candidates;
	return pool.length === 1 ? pool[0] : pickMostRecentStream(pool, bindings);
}

function correlateMultiBrowserBucket(
	bucket: readonly AudioStreamInfo[],
	players: readonly MediaPlayerInfo[],
	bindings: ReadonlyMap<string, BoundStreamMedia>,
	prevStreamIds: ReadonlySet<string>,
	nowMs: number,
	activityMeta: ReadonlyMap<string, StreamActivityMeta>
): Map<string, MediaPlayerInfo> {
	const assignedByStreamKey = new Map<string, MediaPlayerInfo>();
	const assignedBusNames = new Set<string>();

	const assign = (st: AudioStreamInfo, pl: MediaPlayerInfo) => {
		assignedByStreamKey.set(String(st.id), pl);
		assignedBusNames.add(pl.busName);
	};

	// Tier 1a: Exact match on both busName and identity+title
	for (const pl of players) {
		if (assignedBusNames.has(pl.busName)) continue;
		const matches = bucket.filter((s) => {
			if (assignedByStreamKey.has(String(s.id))) return false;
			const prev = bindings.get(String(s.id));
			return prev?.busName === pl.busName && matchesPlayerIdentityAndTitle(prev, pl);
		});
		if (matches.length > 0) {
			assign(pickPreferredCandidateStream(matches, bindings, pl.playing), pl);
		}
	}

	// Tier 1b: Exact match on identity+title (e.g. migrating from Chromium MPRIS to browser:tab:*)
	for (const pl of players) {
		if (assignedBusNames.has(pl.busName)) continue;
		const matches = bucket.filter((s) => {
			if (assignedByStreamKey.has(String(s.id))) return false;
			return matchesPlayerIdentityAndTitle(bindings.get(String(s.id)), pl);
		});
		if (matches.length > 0) {
			assign(pickPreferredCandidateStream(matches, bindings, pl.playing), pl);
		}
	}

	// Tier 2: Previously bound busName continuity (prevBind.busName === p.busName)
	for (const pl of players) {
		if (assignedBusNames.has(pl.busName)) continue;
		const matches = bucket.filter((s) => {
			if (assignedByStreamKey.has(String(s.id))) return false;
			return bindings.get(String(s.id))?.busName === pl.busName;
		});
		if (matches.length > 0) {
			assign(pickPreferredCandidateStream(matches, bindings, pl.playing), pl);
		}
	}

	// Tier 3: Unconsumed onset / newly audible stream matched to playing browser player
	const remPlayingTier3 = players.filter((p) => !assignedBusNames.has(p.busName) && p.playing);
	if (remPlayingTier3.length === 1) {
		const remStreams = bucket.filter((s) => !assignedByStreamKey.has(String(s.id)));
		const onsetCandidates = remStreams.filter((s) => {
			if (!s.active) return false;
			const k = String(s.id);
			const meta = activityMeta.get(k);
			const onset = streamOnsetMs(s, activityMeta);
			const lastBind = meta?.lastMprisBindAt ?? 0;
			if (s.audible === true) return !bindings.has(k) || onset > lastBind;
			if (s.audible === undefined) return !prevStreamIds.has(k) && !bindings.has(k);
			return false;
		});
		if (onsetCandidates.length === 1) {
			assign(onsetCandidates[0], remPlayingTier3[0]);
		} else if (onsetCandidates.length > 1) {
			const ranked = onsetCandidates
				.map((stream) => ({ stream, onset: streamOnsetMs(stream, activityMeta) }))
				.sort((a, b) => b.onset - a.onset);
			const top = ranked[0];
			const second = ranked[1];
			const topLastBind = activityMeta.get(String(top.stream.id))?.lastMprisBindAt ?? 0;
			if (
				top.onset > 0 &&
				nowMs - top.onset <= 3000 &&
				top.onset - second.onset >= 500 &&
				top.onset > topLastBind
			) {
				assign(top.stream, remPlayingTier3[0]);
			}
		}
	}

	// Tier 4: Unbound audible / remaining active stream -> unambiguous pair
	const remPlayingTier4 = players.filter((p) => !assignedBusNames.has(p.busName) && p.playing);
	if (remPlayingTier4.length === 1) {
		const remStreams = bucket.filter((s) => !assignedByStreamKey.has(String(s.id)));
		const unboundAudible = remStreams.filter(
			(s) => s.active && s.audible === true && !bindings.has(String(s.id))
		);
		const hasOtherUnboundWarming = remStreams.some(
			(s) => s.active && s.audible === undefined && !bindings.has(String(s.id))
		);
		if (unboundAudible.length === 1 && !hasOtherUnboundWarming) {
			assign(unboundAudible[0], remPlayingTier4[0]);
		} else {
			const audibleStreams = remStreams.filter((s) => s.active && s.audible === true);
			const allProbed = remStreams.every((s) => !s.active || s.audible !== undefined);
			if (audibleStreams.length === 1 && allProbed) {
				assign(audibleStreams[0], remPlayingTier4[0]);
			} else {
				const activeStreams = remStreams.filter((s) => s.active);
				if (activeStreams.length === 1) {
					assign(activeStreams[0], remPlayingTier4[0]);
				}
			}
		}
	}

	// Tier 5: Silent / paused remaining pair
	const remPlayersTier5 = players.filter((p) => !assignedBusNames.has(p.busName));
	const remStreamsTier5 = bucket.filter((s) => !assignedByStreamKey.has(String(s.id)));
	if (remPlayersTier5.length === 1 && remStreamsTier5.length === 1) {
		const solePlayer = remPlayersTier5[0];
		const soleStream = remStreamsTier5[0];
		const prevBind = bindings.get(String(soleStream.id));
		if (!prevBind || !isBrowserTabBusName(prevBind.busName)) {
			assign(soleStream, solePlayer);
		}
	}

	return assignedByStreamKey;
}

export function stepStreamCorrelation(
	prev: StreamCorrelationState,
	streams: readonly AudioStreamInfo[],
	media: MediaContract | null | undefined,
	nowMs = Date.now()
): StreamCorrelationState {
	const nextActivityMeta = updateStreamActivityMeta(streams, prev.activityMeta, nowMs);
	const liveStreamKeys = new Set(streams.map((s) => String(s.id)));

	const nextDeparted = new Map<string, DepartedTrackHint>();
	for (const [trackKey, hint] of prev.departedTracks.entries()) {
		if (nowMs - hint.departedAt <= DEPARTED_TRACK_TTL_MS) {
			nextDeparted.set(trackKey, hint);
		}
	}
	for (const [k, b] of prev.bindings.entries()) {
		if (!liveStreamKeys.has(k) && (b.title.trim() || b.identity.trim())) {
			nextDeparted.set(makeTrackKey(b.busName, b.identity, b.title), {
				streamId: k,
				departedAt: nowMs
			});
		}
	}

	const nextRollbacks = new Map<string, StreamRollbackHint>();
	for (const [k, rb] of prev.rollbacks.entries()) {
		if (liveStreamKeys.has(k) && nowMs - rb.replacedAt <= ROLLBACK_TTL_MS) {
			nextRollbacks.set(k, rb);
		}
	}

	const nextBindings = new Map<string, BoundStreamMedia>();
	for (const [k, v] of prev.bindings.entries()) {
		if (liveStreamKeys.has(k)) {
			nextBindings.set(k, v);
		}
	}

	if (streams.length === 0) {
		return {
			bindings: nextBindings,
			streamIds: liveStreamKeys,
			activityMeta: nextActivityMeta,
			rollbacks: nextRollbacks,
			departedTracks: nextDeparted
		};
	}

	type CorrelationBucket =
		| { kind: 'single'; player: MediaPlayerInfo; streams: AudioStreamInfo[] }
		| {
				kind: 'browser-multi';
				players: MediaPlayerInfo[];
				playerMap: Map<string, MediaPlayerInfo>;
				streams: AudioStreamInfo[];
		  };

	const buckets = new Map<string, CorrelationBucket>();
	for (const st of streams) {
		const matchedList = matchMediaPlayersForApp(st, media);
		if (matchedList.length === 0) continue;
		const browserPlayers = matchedList.filter(isBrowserTabPlayer);
		if (browserPlayers.length >= 2) {
			const family =
				normalizeIdent(browserPlayers[0].desktopEntry) ||
				detectBrowserFamily(collectNormalizedTokens([st.appId, st.name, st.iconName])) ||
				'browser';
			const key = `browser-multi:${family}`;
			let entry = buckets.get(key);
			if (!entry || entry.kind !== 'browser-multi') {
				const playerMap = new Map<string, MediaPlayerInfo>();
				for (const bp of browserPlayers) playerMap.set(bp.busName, bp);
				entry = {
					kind: 'browser-multi',
					players: [...playerMap.values()],
					playerMap,
					streams: []
				};
				buckets.set(key, entry);
			} else {
				for (const bp of browserPlayers) {
					if (!entry.playerMap.has(bp.busName)) {
						entry.playerMap.set(bp.busName, bp);
						entry.players.push(bp);
					}
				}
			}
			entry.streams.push(st);
		} else {
			const matched = matchedList[0];
			const key = matched.busName || matched.identity;
			const entry = buckets.get(key);
			if (entry && entry.kind === 'single') entry.streams.push(st);
			else buckets.set(key, { kind: 'single', player: matched, streams: [st] });
		}
	}

	const touchedStreamKeys = new Set<string>();

	for (const bucketEntry of buckets.values()) {
		if (bucketEntry.kind === 'browser-multi') {
			const assigned = correlateMultiBrowserBucket(
				bucketEntry.streams,
				bucketEntry.players,
				nextBindings,
				prev.streamIds,
				nowMs,
				nextActivityMeta
			);
			for (const [streamKey, player] of assigned.entries()) {
				touchedStreamKeys.add(streamKey);
				const prevBind = nextBindings.get(streamKey);
				const playerArt = resolveMatchedPlayerArt(player, media);
				const tabId = parseBrowserTabId(player);
				if (!prevBind || !matchesPlayerIdentityAndTitle(prevBind, player)) {
					markMprisBind(nextActivityMeta, streamKey, nowMs);
				}
				nextRollbacks.delete(streamKey);
				nextBindings.set(
					streamKey,
					makeBoundRecord(
						prevBind,
						{
							busName: player.busName,
							identity: player.identity,
							desktopEntry: player.desktopEntry,
							...(tabId !== undefined ? { tabId } : {}),
							title: player.title,
							artist: player.artist,
							album: player.album,
							artLocalPath: resolveStickyArtPath(playerArt, prevBind, player),
							livePlaying: player.playing
						},
						nowMs
					)
				);
			}
			continue;
		}

		const { player, streams: bucket } = bucketEntry;
		const playerArt = resolveMatchedPlayerArt(player, media);
		const tabId = parseBrowserTabId(player);
		const pTrackKey = makeTrackKey(player.busName, player.identity, player.title);
		const departed = nextDeparted.get(pTrackKey);
		const mprisPayload: Omit<BoundStreamMedia, 'updatedAt'> = {
			busName: player.busName,
			identity: player.identity,
			desktopEntry: player.desktopEntry,
			...(tabId !== undefined ? { tabId } : {}),
			title: player.title,
			artist: player.artist,
			album: player.album,
			artLocalPath: playerArt,
			livePlaying: player.playing
		};

		if (bucket.length === 1) {
			const st = bucket[0];
			const key = String(st.id);
			touchedStreamKeys.add(key);
			const prevBind = nextBindings.get(key);

			if (prevBind && !matchesPlayerIdentityAndTitle(prevBind, player)) {
				if (departed && departed.streamId !== key) {
					nextBindings.set(
						key,
						makeBoundRecord(
							prevBind,
							{
								...prevBind,
								livePlaying: st.active
									? st.audible !== undefined
										? st.audible === true
										: prevBind.livePlaying
									: false
							},
							nowMs
						)
					);
					continue;
				}
				if (st.audible === false) {
					nextBindings.set(
						key,
						makeBoundRecord(prevBind, { ...prevBind, livePlaying: false }, nowMs)
					);
					continue;
				}
				nextRollbacks.set(key, {
					binding: prevBind,
					replacedBusName: player.busName,
					replacedIdentity: player.identity,
					replacedTitle: player.title,
					replacedAt: nowMs
				});
			} else if (!prevBind && departed && departed.streamId !== key && st.audible === false) {
				continue;
			}

			if (departed && departed.streamId !== key && st.audible === true) {
				nextDeparted.delete(pTrackKey);
			}

			if (!prevBind || !matchesPlayerIdentityAndTitle(prevBind, player)) {
				markMprisBind(nextActivityMeta, key, nowMs);
			}

			nextBindings.set(
				key,
				makeBoundRecord(
					prevBind,
					{
						...mprisPayload,
						artLocalPath: resolveStickyArtPath(playerArt, prevBind, player),
						livePlaying: player.playing
					},
					nowMs
				)
			);
			continue;
		}

		// Multiple sibling streams share the same MPRIS bus: check rollback recovery first, then strict matching.
		let owner: AudioStreamInfo | null = null;
		let recoveredFromRollback = false;
		if (player.playing || player.title.trim()) {
			for (const rbStream of bucket) {
				const rbKey = String(rbStream.id);
				const rb = nextRollbacks.get(rbKey);
				if (!rb) continue;
				if (makeTrackKey(rb.replacedBusName, rb.replacedIdentity, rb.replacedTitle) !== pTrackKey) {
					continue;
				}
				const unboundClaimants = bucket.filter(
					(s) =>
						s.id !== rbStream.id &&
						!nextBindings.has(String(s.id)) &&
						s.active &&
						s.audible !== false
				);
				let claimant: AudioStreamInfo | null =
					unboundClaimants.length === 1 ? unboundClaimants[0] : null;
				if (claimant === null && unboundClaimants.length === 0) {
					const onsetClaimants = bucket.filter((s) => {
						if (s.id === rbStream.id || !s.active || s.audible === false) return false;
						const meta = nextActivityMeta.get(String(s.id));
						const onset = streamOnsetMs(s, nextActivityMeta);
						return onset >= rb.replacedAt - 250 && onset > (meta?.lastMprisBindAt ?? 0);
					});
					if (onsetClaimants.length === 1) {
						claimant = onsetClaimants[0];
					}
				}
				if (claimant) {
					touchedStreamKeys.add(rbKey);
					nextBindings.set(
						rbKey,
						makeBoundRecord(
							nextBindings.get(rbKey),
							{ ...rb.binding, livePlaying: rbStream.active && rbStream.audible !== false },
							nowMs
						)
					);
					nextRollbacks.delete(rbKey);
					owner = claimant;
					recoveredFromRollback = true;
					break;
				}
			}
		}

		if (owner === null) {
			owner = pickStrictBucketMprisOwner(
				bucket,
				player,
				nextBindings,
				prev.streamIds,
				nowMs,
				nextActivityMeta,
				Boolean(departed)
			);
		}

		if (owner !== null) {
			const ownerKey = String(owner.id);
			touchedStreamKeys.add(ownerKey);
			const ownerPrev = nextBindings.get(ownerKey);
			if (!recoveredFromRollback && ownerPrev && !matchesPlayerIdentityAndTitle(ownerPrev, player)) {
				nextRollbacks.set(ownerKey, {
					binding: ownerPrev,
					replacedBusName: player.busName,
					replacedIdentity: player.identity,
					replacedTitle: player.title,
					replacedAt: nowMs
				});
			}
			if (!ownerPrev || !matchesPlayerIdentityAndTitle(ownerPrev, player)) {
				markMprisBind(nextActivityMeta, ownerKey, nowMs);
			}
			nextBindings.set(
				ownerKey,
				makeBoundRecord(
					ownerPrev,
					{
						...mprisPayload,
						artLocalPath: resolveStickyArtPath(playerArt, ownerPrev, player),
						livePlaying: player.playing
					},
					nowMs
				)
			);

			for (const other of bucket) {
				if (other.id === owner.id) continue;
				const otherKey = String(other.id);
				const otherPrev = nextBindings.get(otherKey);
				if (matchesPlayerIdentityAndTitle(otherPrev, player)) {
					nextBindings.delete(otherKey);
				}
			}

			if (departed && departed.streamId !== ownerKey && player.playing) {
				nextDeparted.delete(pTrackKey);
			}
		}

		for (const other of bucket) {
			if (owner !== null && other.id === owner.id) continue;
			const otherKey = String(other.id);
			touchedStreamKeys.add(otherKey);
			const existing = nextBindings.get(otherKey);
			if (existing && !matchesPlayerIdentityAndTitle(existing, player)) {
				nextBindings.set(
					otherKey,
					makeBoundRecord(
						existing,
						{
							...existing,
							livePlaying: other.active
								? other.audible !== undefined
									? other.audible === true
									: existing.livePlaying
								: false
						},
						nowMs
					)
				);
			}
		}
	}

	// Preserve remembered bindings on untouched live streams (e.g. when Chromium temporarily clears MPRIS)
	for (const st of streams) {
		const key = String(st.id);
		if (touchedStreamKeys.has(key)) continue;
		const existing = nextBindings.get(key);
		if (existing) {
			nextBindings.set(
				key,
				makeBoundRecord(
					existing,
					{ ...existing, livePlaying: st.active && st.audible !== false },
					nowMs
				)
			);
		}
	}

	return {
		bindings: nextBindings,
		streamIds: liveStreamKeys,
		activityMeta: nextActivityMeta,
		rollbacks: nextRollbacks,
		departedTracks: nextDeparted
	};
}

export function correlateStreamsWithMedia(
	streams: readonly AudioStreamInfo[],
	media: MediaContract | null | undefined,
	prevBindings: ReadonlyMap<string, BoundStreamMedia>,
	prevStreamIds: ReadonlySet<string>,
	nowMs = Date.now(),
	activityMeta?: ReadonlyMap<string, StreamActivityMeta>
): Map<string, BoundStreamMedia> {
	const result = stepStreamCorrelation(
		{
			bindings: prevBindings,
			streamIds: prevStreamIds,
			activityMeta: activityMeta ?? new Map(),
			rollbacks: new Map(),
			departedTracks: new Map()
		},
		streams,
		media,
		nowMs
	);
	return new Map(result.bindings);
}
