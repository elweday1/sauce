import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadStreamMedia() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/modules/audio/stream-media.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false
	});
	const tmpFile = path.join(os.tmpdir(), `audio-stream-media-${process.pid}-${Date.now()}.mjs`);
	fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf8');
	try {
		return await import(pathToFileURL(tmpFile).href);
	} finally {
		fs.unlinkSync(tmpFile);
	}
}

const {
	correlateStreamsWithMedia,
	createStreamCorrelationState,
	formatMediaTrackText,
	isBrowserApp,
	isGenericBrowserIdentity,
	isGenericMediaName,
	matchMediaPlayerForApp,
	matchMediaPlayersForApp,
	parseCardProfileSummary,
	resolveSoleActiveStreamId,
	resolveStreamMediaPresentation,
	stepStreamCorrelation,
	updateStreamActivityMeta
} = await loadStreamMedia();

const makeMedia = (players, activePlayer = players[0] ?? null) => ({
	id: 'mpris',
	players,
	activePlayer,
	playing: Boolean(activePlayer?.playing),
	title: activePlayer?.title ?? '',
	artist: activePlayer?.artist ?? '',
	album: activePlayer?.album ?? '',
	artLocalPath: activePlayer?.artLocalPath ?? null
});

test('isGenericMediaName detects Chromium Playback placeholders and keeps real titles', () => {
	assert.equal(isGenericMediaName('Playback', 'Helium'), true);
	assert.equal(isGenericMediaName('Audio Stream', 'Firefox'), true);
	assert.equal(isGenericMediaName('Helium', 'Helium'), true);
	assert.equal(isGenericMediaName('', 'Helium'), true);
	assert.equal(isGenericMediaName(undefined, 'Helium'), true);
	assert.equal(isGenericMediaName('Creepin\' - Metro Boomin', 'Firefox'), false);
	assert.equal(isGenericMediaName('call_recording.wav', 'Audacity'), false);
});

test('formatMediaTrackText formats title and artist cleanly', () => {
	assert.equal(
		formatMediaTrackText({ title: "Creepin'", artist: 'Metro Boomin' }),
		"Creepin' · Metro Boomin"
	);
	assert.equal(formatMediaTrackText({ title: 'Lo-Fi Radio', artist: '' }), 'Lo-Fi Radio');
	assert.equal(formatMediaTrackText({ title: '   ', artist: 'Artist' }), '');
});

test('matchMediaPlayerForApp pairs Chromium/Helium streams with Chromium MPRIS player', () => {
	const ytMusic = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance12792',
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		playing: true,
		title: "Creepin'",
		artist: 'Metro Boomin',
		album: 'HEROES & VILLAINS',
		artLocalPath: null
	};
	const spotify = {
		busName: 'org.mpris.MediaPlayer2.spotify',
		identity: 'Spotify',
		desktopEntry: 'spotify',
		playing: false,
		title: 'Paused Track',
		artist: 'Someone',
		album: '',
		artLocalPath: null
	};
	const media = makeMedia([ytMusic, spotify], ytMusic);

	const heliumMatch = matchMediaPlayerForApp(
		{ name: 'Helium', appId: 'helium', iconName: 'helium' },
		media
	);
	assert.equal(heliumMatch?.busName, ytMusic.busName);

	// Even without desktopEntry, busName base "chromium" matches Helium via Chromium family
	const noDesktopMedia = makeMedia([
		{ ...ytMusic, desktopEntry: undefined }
	]);
	const familyMatch = matchMediaPlayerForApp(
		{ name: 'Helium', appId: 'helium', iconName: 'helium' },
		noDesktopMedia
	);
	assert.equal(familyMatch?.busName, ytMusic.busName);

	const spotifyMatch = matchMediaPlayerForApp(
		{ name: 'Spotify', appId: 'spotify', iconName: 'spotify' },
		media
	);
	assert.equal(spotifyMatch?.busName, spotify.busName);

	const discordMatch = matchMediaPlayerForApp(
		{ name: 'Discord', appId: 'discord', iconName: 'discord' },
		media
	);
	assert.equal(discordMatch, null);
});

test('matchMediaPlayerForApp keeps Gecko and Chromium families isolated', () => {
	const chromiumPlayer = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance12792',
		identity: 'YouTube Music',
		playing: true,
		title: 'Chrome Track',
		artist: 'Artist A',
		album: '',
		artLocalPath: null
	};
	const firefoxPlayer = {
		busName: 'org.mpris.MediaPlayer2.firefox.instance_1_5',
		identity: 'Mozilla Firefox',
		desktopEntry: 'firefox',
		playing: false,
		title: 'Firefox Video',
		artist: 'Channel B',
		album: '',
		artLocalPath: null
	};
	const media = makeMedia([chromiumPlayer, firefoxPlayer], chromiumPlayer);

	const zenMatch = matchMediaPlayerForApp({ name: 'Zen Browser', appId: 'zen', iconName: 'zen' }, media);
	assert.equal(zenMatch?.busName, firefoxPlayer.busName);
	assert.equal(
		matchMediaPlayerForApp({ name: 'Brave', appId: 'brave-browser' }, media)?.busName,
		chromiumPlayer.busName
	);
});

test('resolveSoleActiveStreamId identifies single active stream cleanly', () => {
	const oneActive = [
		{ id: 1, name: 'Helium', active: false, volume: 100, muted: false },
		{ id: 2, name: 'Helium', active: true, volume: 100, muted: false }
	];
	assert.equal(resolveSoleActiveStreamId(oneActive), 2);

	const twoActive = [
		{ id: 1, name: 'Helium', active: true, volume: 100, muted: false },
		{ id: 2, name: 'Helium', active: true, volume: 100, muted: false }
	];
	assert.equal(resolveSoleActiveStreamId(twoActive), null);

	const noneActive = [
		{ id: 1, name: 'Helium', active: false, volume: 100, muted: false }
	];
	assert.equal(resolveSoleActiveStreamId(noneActive), null);
});

test('isGenericBrowserIdentity and isBrowserApp distinguish browsers from native services', () => {
	assert.equal(isGenericBrowserIdentity('Helium'), true);
	assert.equal(isGenericBrowserIdentity('Zen-Browser'), true);
	assert.equal(isGenericBrowserIdentity('YouTube Music'), false);
	assert.equal(isGenericBrowserIdentity(''), false);

	assert.equal(isBrowserApp({ name: 'Helium', appId: 'helium', iconName: 'helium' }), true);
	assert.equal(isBrowserApp({ name: 'Custom App', appId: 'chromium-browser' }), true);
	assert.equal(isBrowserApp({ name: 'Spotify', appId: 'spotify', iconName: 'spotify' }), false);
});

test('resolveStreamMediaPresentation promotes service-first + album art for matched browser streams', () => {
	const heliumApp = { name: 'Helium', appId: 'helium', iconName: 'helium' };

	// 1. Helium + YouTube Music + cover art -> Service-first title, track subtitle, artPath, non-browser iconHint
	const ytPlayer = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance12792',
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		playing: true,
		title: "Creepin'",
		artist: 'Metro Boomin',
		album: 'HEROES & VILLAINS',
		artLocalPath: '/tmp/ytm-art.jpg'
	};
	const servicePres = resolveStreamMediaPresentation(heliumApp, ytPlayer);
	assert.equal(servicePres.title, 'YouTube Music');
	assert.equal(servicePres.trackText, "Creepin' · Metro Boomin");
	assert.equal(servicePres.promotedService, true);
	assert.equal(servicePres.artPath, '/tmp/ytm-art.jpg');
	assert.deepEqual(servicePres.iconHint, {
		name: 'YouTube Music',
		appId: 'YouTube Music',
		iconName: null
	});
	assert.equal(servicePres.tooltip, "YouTube Music — Creepin' · Metro Boomin (Helium)");

	// 2. Helium + unresolved generic identity + track title/artist -> promotes track title without Helium leakage
	const genericPlayer = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance999',
		identity: 'Helium',
		playing: true,
		title: 'Late Night Mix',
		artist: 'DJ Shadow',
		album: '',
		artLocalPath: null
	};
	const trackPres = resolveStreamMediaPresentation(heliumApp, genericPlayer, {
		fallbackArtPath: '/tmp/fallback-art.png'
	});
	assert.equal(trackPres.title, 'Late Night Mix');
	assert.equal(trackPres.trackText, 'DJ Shadow');
	assert.equal(trackPres.promotedService, true);
	assert.equal(trackPres.artPath, '/tmp/fallback-art.png');
	assert.deepEqual(trackPres.iconHint, { name: 'music', appId: undefined, iconName: null });
	assert.equal(trackPres.tooltip, 'Late Night Mix · DJ Shadow (Helium)');

	// 3. Helium with allowPromote: false (2+ simultaneous active streams) -> keeps browser name & iconHint, no art
	const multiPres = resolveStreamMediaPresentation(heliumApp, ytPlayer, { allowPromote: false });
	assert.equal(multiPres.title, 'Helium');
	assert.equal(multiPres.trackText, "Creepin' · Metro Boomin");
	assert.equal(multiPres.promotedService, false);
	assert.equal(multiPres.artPath, null);
	assert.deepEqual(multiPres.iconHint, heliumApp);
	assert.equal(multiPres.tooltip, "YouTube Music — Creepin' · Metro Boomin");

	// 4. Native Spotify + MPRIS -> keeps Spotify identity & native iconHint, surfaces artPath and trackText
	const spotifyApp = { name: 'Spotify', appId: 'spotify', iconName: 'spotify' };
	const spotifyPlayer = {
		busName: 'org.mpris.MediaPlayer2.spotify',
		identity: 'Spotify',
		desktopEntry: 'spotify',
		playing: true,
		title: 'After Hours',
		artist: 'The Weeknd',
		album: 'After Hours',
		artLocalPath: '/tmp/spotify-art.jpg'
	};
	const nativePres = resolveStreamMediaPresentation(spotifyApp, spotifyPlayer);
	assert.equal(nativePres.title, 'Spotify');
	assert.equal(nativePres.trackText, 'After Hours · The Weeknd');
	assert.equal(nativePres.promotedService, false);
	assert.equal(nativePres.artPath, '/tmp/spotify-art.jpg');
	assert.deepEqual(nativePres.iconHint, spotifyApp);

	// 5. Non-MPRIS app -> preserves original name & iconHint, no artPath
	const discordApp = { name: 'Discord', appId: 'discord', iconName: 'discord' };
	const noMediaPres = resolveStreamMediaPresentation(discordApp, null);
	assert.equal(noMediaPres.title, 'Discord');
	assert.equal(noMediaPres.trackText, '');
	assert.equal(noMediaPres.promotedService, false);
	assert.equal(noMediaPres.artPath, null);
	assert.deepEqual(noMediaPres.iconHint, discordApp);
	assert.equal(noMediaPres.tooltip, undefined);
});

test('parseCardProfileSummary extracts codec badges and simplifies verbose BlueZ labels', () => {
	assert.deepEqual(
		parseCardProfileSummary('High Fidelity Playback (A2DP Sink, codec LDAC)'),
		{ label: 'High Fidelity (A2DP)', badge: 'LDAC' }
	);
	assert.deepEqual(
		parseCardProfileSummary('High Fidelity Playback (A2DP Sink, codec SBC-XQ)'),
		{ label: 'High Fidelity (A2DP)', badge: 'SBC-XQ' }
	);
	assert.deepEqual(
		parseCardProfileSummary('Headset Head Unit (HSP/HFP, codec mSBC)'),
		{ label: 'Headset (HSP/HFP)', badge: 'mSBC' }
	);
	assert.deepEqual(
		parseCardProfileSummary('High Fidelity Playback (A2DP Sink)'),
		{ label: 'High Fidelity (A2DP)', badge: 'A2DP' }
	);
	assert.deepEqual(
		parseCardProfileSummary('Analog Stereo Duplex'),
		{ label: 'Analog Stereo Duplex', badge: null }
	);
	assert.deepEqual(parseCardProfileSummary(undefined), { label: 'Default', badge: null });
	assert.deepEqual(parseCardProfileSummary('   '), { label: 'Default', badge: null });
});

test('correlateStreamsWithMedia uses strict MPRIS matching with zero window guessing', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';

	const ytPlayer = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		playing: true,
		title: 'HOW I DIFFED SYPEH ON SUPPORT',
		artist: 'ZackLore',
		album: '',
		artLocalPath: '/cache/yt-thumb.img'
	};

	// 1. Single stream -> binds live MPRIS directly
	const singleMap = correlateStreamsWithMedia(
		[{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true }],
		makeMedia([ytPlayer], ytPlayer),
		new Map(),
		new Set(),
		1000
	);
	assert.equal(singleMap.get('736')?.identity, 'YouTube');
	assert.equal(singleMap.get('736')?.livePlaying, true);
	assert.equal(singleMap.get('736')?.artLocalPath, '/cache/yt-thumb.img');

	// 2. Cold start with 2 paused / silent streams OR 2 simultaneous unbound audible streams -> strictly unbound
	const pausedStartMap = correlateStreamsWithMedia(
		[
			{ id: 721, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: false },
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: false }
		],
		makeMedia([ytPlayer], ytPlayer),
		new Map(),
		new Set(),
		1500
	);
	assert.equal(pausedStartMap.size, 0);

	const twoUnboundAudibleMap = correlateStreamsWithMedia(
		[
			{ id: 721, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true },
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true }
		],
		makeMedia([ytPlayer], ytPlayer),
		new Map(),
		new Set(),
		1600
	);
	assert.equal(twoUnboundAudibleMap.size, 0);

	// 3. Cold start with 1 audible + 1 silent stream -> audible binds to MPRIS, silent sibling stays unbound
	const coldMap = correlateStreamsWithMedia(
		[
			{ id: 721, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: false },
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true }
		],
		makeMedia([ytPlayer], ytPlayer),
		new Map(),
		new Set(),
		2000
	);
	assert.equal(coldMap.get('736')?.identity, 'YouTube');
	assert.equal(coldMap.get('736')?.artLocalPath, '/cache/yt-thumb.img');
	assert.equal(coldMap.get('736')?.livePlaying, true);
	assert.equal(coldMap.has('721'), false);

	// 4. Switch playback: Twitch starts playing on #721, YouTube pauses on #736
	const twitchPlayer = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		playing: true,
		title: 'Live Stream',
		artist: 'mikesaboveu',
		album: '',
		artLocalPath: '/cache/twitch-cover.img'
	};
	const switchedMap = correlateStreamsWithMedia(
		[
			{ id: 721, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true },
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: false }
		],
		makeMedia([twitchPlayer], twitchPlayer),
		coldMap,
		new Set(['721', '736']),
		3000
	);
	assert.equal(switchedMap.get('721')?.identity, 'Twitch');
	assert.equal(switchedMap.get('721')?.artLocalPath, '/cache/twitch-cover.img');
	assert.equal(switchedMap.get('721')?.artist, 'mikesaboveu');
	assert.equal(switchedMap.get('721')?.livePlaying, true);

	// #736 retains its remembered YouTube MPRIS + thumbnail while paused!
	assert.equal(switchedMap.get('736')?.identity, 'YouTube');
	assert.equal(switchedMap.get('736')?.artLocalPath, '/cache/yt-thumb.img');
	assert.equal(switchedMap.get('736')?.livePlaying, false);

	// 5. Simultaneous playback: #736 keeps YouTube and plays alongside new #755 Twitch stream
	const ytmPlayer = {
		busName,
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		playing: true,
		title: 'Time Flies',
		artist: 'Drake',
		album: 'Dark Lane Demo Tapes',
		artLocalPath: '/cache/ytm.img'
	};
	const simultaneousMap = correlateStreamsWithMedia(
		[
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true },
			{ id: 755, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: true }
		],
		makeMedia([ytmPlayer], ytmPlayer),
		new Map([['736', switchedMap.get('736')]]),
		new Set(['736']),
		3500
	);
	assert.equal(simultaneousMap.get('755')?.identity, 'YouTube Music');
	assert.equal(simultaneousMap.get('755')?.livePlaying, true);
	assert.equal(simultaneousMap.get('736')?.identity, 'YouTube');
	assert.equal(simultaneousMap.get('736')?.livePlaying, true);

	// 6. When MPRIS temporarily clears while #736 stays alive -> keep remembered binding as paused,
	//    then garbage-collect once the PipeWire stream actually closes
	const clearedMap = correlateStreamsWithMedia(
		[
			{ id: 736, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 120, muted: false, active: true, audible: false }
		],
		makeMedia([], null),
		simultaneousMap,
		new Set(['736', '755']),
		4000
	);
	assert.equal(clearedMap.size, 1);
	assert.equal(clearedMap.get('736')?.identity, 'YouTube');
	assert.equal(clearedMap.get('736')?.livePlaying, false);

	const closedMap = correlateStreamsWithMedia(
		[],
		makeMedia([], null),
		clearedMap,
		new Set(['736']),
		4500
	);
	assert.equal(closedMap.size, 0);
});

test('matchMediaPlayerForApp pairs multiple same-app native processes 1-to-1 by PID while keeping Chromium AudioService match', () => {
	const mpv1 = {
		busName: 'org.mpris.MediaPlayer2.mpv.instance4001',
		identity: 'mpv',
		desktopEntry: 'mpv',
		pid: 4001,
		playing: false,
		title: 'Movie One.mkv',
		artist: '',
		album: '',
		artLocalPath: null
	};
	const mpv2 = {
		busName: 'org.mpris.MediaPlayer2.mpv.instance4002',
		identity: 'mpv',
		desktopEntry: 'mpv',
		pid: 4002,
		playing: true,
		title: 'Episode Two.mkv',
		artist: '',
		album: '',
		artLocalPath: null
	};
	const chromium = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Live Stream',
		artist: 'TheBurntPeanut',
		album: '',
		artLocalPath: '/tmp/twitch.jpg'
	};
	const media = makeMedia([mpv1, mpv2, chromium], mpv2);

	const streamMpv1 = { id: 10, name: 'mpv', appId: 'mpv', pid: 4001, volume: 100, muted: false, active: true };
	const streamMpv2 = { id: 11, name: 'mpv', appId: 'mpv', pid: 4002, volume: 100, muted: false, active: true };
	const streamHelium = { id: 12, name: 'Helium', appId: 'helium', pid: 34065, volume: 100, muted: false, active: true };

	assert.equal(matchMediaPlayerForApp(streamMpv1, media)?.busName, mpv1.busName);
	assert.equal(matchMediaPlayerForApp(streamMpv2, media)?.busName, mpv2.busName);
	assert.equal(matchMediaPlayerForApp(streamHelium, media)?.busName, chromium.busName);

	const bound = correlateStreamsWithMedia(
		[streamMpv1, streamMpv2],
		media,
		new Map(),
		new Set(),
		1000
	);
	assert.equal(bound.get('10')?.title, 'Movie One.mkv');
	assert.equal(bound.get('11')?.title, 'Episode Two.mkv');
});

test('audible non-MPRIS browser stream does not steal paused MPRIS binding', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';
	const ytPaused = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: false,
		title: 'HOW I DIFFED SYPEH ON SUPPORT',
		artist: 'ZackLore',
		album: '',
		artLocalPath: '/cache/yt.img'
	};

	const prevBindings = new Map([
		[
			'721',
			{
				busName,
				identity: 'YouTube',
				desktopEntry: 'helium',
				title: 'HOW I DIFFED SYPEH ON SUPPORT',
				artist: 'ZackLore',
				album: '',
				artLocalPath: '/cache/yt.img',
				livePlaying: false,
				updatedAt: 1000
			}
		]
	]);

	const nextMap = correlateStreamsWithMedia(
		[
			{ id: 721, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 750, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([ytPaused], ytPaused),
		prevBindings,
		new Set(['721']),
		2000
	);

	assert.equal(nextMap.get('721')?.identity, 'YouTube');
	assert.equal(nextMap.get('721')?.livePlaying, false);
	assert.equal(nextMap.get('721')?.artLocalPath, '/cache/yt.img');
	assert.equal(nextMap.has('750'), false);
});

test('probe warmup race, edge-onset timestamps, and same-service continuity connect multi-stream transitions accurately', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';
	const ytPlayer = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Video Alpha',
		artist: 'CreatorA',
		album: '',
		artLocalPath: '/cache/yt-a.img'
	};
	const twitchA = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Morning Stream',
		artist: 'StreamerA',
		album: '',
		artLocalPath: '/cache/tw-a.img'
	};
	const twitchB = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Evening Stream',
		artist: 'StreamerB',
		album: '',
		artLocalPath: '/cache/tw-b.img'
	};

	// 1. Probe warmup race: #736 already holds YouTube (audible=true), #755 just appeared with audible=undefined
	//    while already in prevStreamIds -> MPRIS switches to Twitch -> #736 must NOT be overwritten during warmup!
	const initialMeta = updateStreamActivityMeta(
		[
			{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 755, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		new Map(),
		1000
	);
	const initialBindings = new Map([
		[
			'736',
			{
				busName,
				identity: 'YouTube',
				desktopEntry: 'helium',
				title: 'Video Alpha',
				artist: 'CreatorA',
				album: '',
				artLocalPath: '/cache/yt-a.img',
				livePlaying: true,
				updatedAt: 1000
			}
		]
	]);
	const warmupMap = correlateStreamsWithMedia(
		[
			{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 755, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([twitchA], twitchA),
		initialBindings,
		new Set(['736', '755']),
		1100,
		initialMeta
	);
	assert.equal(warmupMap.get('736')?.identity, 'YouTube');
	assert.equal(warmupMap.get('736')?.title, 'Video Alpha');
	assert.equal(warmupMap.has('755'), false);

	// Once #755 probe reports audible=true -> #755 immediately binds Twitch A and #736 keeps YouTube!
	const streamsWarmDone = [
		{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
		{ id: 755, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
	];
	const warmDoneMeta = updateStreamActivityMeta(streamsWarmDone, initialMeta, 1250);
	const boundWarmMap = correlateStreamsWithMedia(
		streamsWarmDone,
		makeMedia([twitchA], twitchA),
		warmupMap,
		new Set(['736', '755']),
		1250,
		warmDoneMeta
	);
	assert.equal(boundWarmMap.get('755')?.identity, 'Twitch');
	assert.equal(boundWarmMap.get('755')?.title, 'Morning Stream');
	assert.equal(boundWarmMap.get('736')?.identity, 'YouTube');

	// 2. Edge-onset correlation: #736 (YouTube) continuously audible since t=1000; #721 was previously bound to Twitch A,
	//    paused, and now unmutes at t=20000 when MPRIS switches to Twitch B at t=20200 -> #721 binds Twitch B!
	const edgeBindings = new Map([
		['736', boundWarmMap.get('736')],
		[
			'721',
			{
				busName,
				identity: 'Twitch',
				desktopEntry: 'helium',
				title: 'Morning Stream',
				artist: 'StreamerA',
				album: '',
				artLocalPath: '/cache/tw-a.img',
				livePlaying: false,
				updatedAt: 5000
			}
		]
	]);
	let edgeMeta = updateStreamActivityMeta(
		[
			{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 721, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		new Map(),
		1000
	);
	const streamsUnmuted = [
		{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
		{ id: 721, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
	];
	edgeMeta = updateStreamActivityMeta(streamsUnmuted, edgeMeta, 20000);
	const edgeMap = correlateStreamsWithMedia(
		streamsUnmuted,
		makeMedia([twitchB], twitchB),
		edgeBindings,
		new Set(['736', '721']),
		20200,
		edgeMeta
	);
	assert.equal(edgeMap.get('721')?.identity, 'Twitch');
	assert.equal(edgeMap.get('721')?.title, 'Evening Stream');
	assert.equal(edgeMap.get('721')?.livePlaying, true);
	assert.equal(edgeMap.get('736')?.identity, 'YouTube');
	assert.equal(edgeMap.get('736')?.livePlaying, true);

	// 3. Same-service continuity: both #736 (YouTube) and #721 (Twitch A) continuously audible since t=1000,
	//    MPRIS switches to Twitch B at t=50000 -> #721 updates to Twitch B while #736 keeps YouTube!
	const contBindings = new Map([
		['736', { ...ytPlayer, livePlaying: true, updatedAt: 1000 }],
		['721', { ...twitchA, livePlaying: true, updatedAt: 1000 }]
	]);
	const contStreams = [
		{ id: 736, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
		{ id: 721, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
	];
	const contMeta = updateStreamActivityMeta(contStreams, new Map(), 1000);
	const contMap = correlateStreamsWithMedia(
		contStreams,
		makeMedia([twitchB], twitchB),
		contBindings,
		new Set(['736', '721']),
		50000,
		contMeta
	);
	assert.equal(contMap.get('721')?.identity, 'Twitch');
	assert.equal(contMap.get('721')?.title, 'Evening Stream');
	assert.equal(contMap.get('736')?.identity, 'YouTube');
	assert.equal(contMap.get('736')?.title, 'Video Alpha');
});

test('stepStreamCorrelation handles start/stop races, rollbacks, departed tracks, and same-tab navigation without losing stream info', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';
	const ytA = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Video Alpha',
		artist: 'CreatorA',
		album: '',
		artLocalPath: '/cache/yt-a.img'
	};
	const ytB = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Video Beta',
		artist: 'CreatorB',
		album: '',
		artLocalPath: '/cache/yt-b.img'
	};
	const twitch = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Live Stream',
		artist: 'mikesaboveu',
		album: '',
		artLocalPath: '/cache/twitch.img'
	};

	// 1. Start new stream while 1st stream is paused (MPRIS beats PipeWire by 150ms):
	//    #100 (YouTube, paused) must stay YouTube until #200 spawns and claims Twitch
	let st1 = createStreamCorrelationState();
	st1 = stepStreamCorrelation(
		st1,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([ytA], ytA),
		1000
	);
	st1 = stepStreamCorrelation(
		st1,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }],
		makeMedia([{ ...ytA, playing: false }], { ...ytA, playing: false }),
		1500
	);
	// Chromium fires Twitch MPRIS before PipeWire spawns #200
	st1 = stepStreamCorrelation(
		st1,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }],
		makeMedia([twitch], twitch),
		2000
	);
	assert.equal(st1.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st1.bindings.get('100')?.livePlaying, false);
	// PipeWire spawns #200 150ms later
	st1 = stepStreamCorrelation(
		st1,
		[
			{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 200, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([twitch], twitch),
		2150
	);
	assert.equal(st1.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st1.bindings.get('100')?.artLocalPath, '/cache/yt-a.img');
	assert.equal(st1.bindings.get('200')?.identity, 'Twitch');
	assert.equal(st1.bindings.get('200')?.livePlaying, true);

	// 2. Start new stream while 1st stream is actively playing (MPRIS beats PipeWire by 150ms -> rollback recovery!):
	//    #100 temporarily shows Twitch, stashes rollback, then restores YouTube the moment #200 spawns!
	let st2 = createStreamCorrelationState();
	st2 = stepStreamCorrelation(
		st2,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([ytA], ytA),
		1000
	);
	st2 = stepStreamCorrelation(
		st2,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([twitch], twitch),
		2000
	);
	assert.equal(st2.bindings.get('100')?.identity, 'Twitch');
	assert.equal(st2.rollbacks.has('100'), true);
	st2 = stepStreamCorrelation(
		st2,
		[
			{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 200, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([twitch], twitch),
		2150
	);
	assert.equal(st2.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st2.bindings.get('100')?.title, 'Video Alpha');
	assert.equal(st2.bindings.get('100')?.livePlaying, true);
	assert.equal(st2.bindings.get('200')?.identity, 'Twitch');
	assert.equal(st2.bindings.get('200')?.title, 'Live Stream');
	assert.equal(st2.rollbacks.has('100'), false);

	// 3. Stop/close playing #200 (Twitch) while #100 (YouTube, paused) remains and MPRIS lingers in 2.5s grace then clears:
	//    #100 refuses to be overwritten by #200's departed Twitch track and retains YouTube even after MPRIS clears to []!
	let st3 = st1;
	st3 = stepStreamCorrelation(
		st3,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }],
		makeMedia([twitch], twitch),
		3000
	);
	assert.equal(st3.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st3.bindings.get('100')?.title, 'Video Alpha');
	assert.equal(st3.bindings.get('100')?.livePlaying, false);
	// 2.5s grace expires -> Chromium clears MPRIS to []
	st3 = stepStreamCorrelation(
		st3,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }],
		makeMedia([], null),
		5600
	);
	assert.equal(st3.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st3.bindings.get('100')?.livePlaying, false);
	// Same protection even if #100 was actively playing when #200 closed during grace
	const st3Playing = stepStreamCorrelation(
		st2,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([twitch], twitch),
		3000
	);
	assert.equal(st3Playing.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st3Playing.bindings.get('100')?.livePlaying, true);
	// When #100 itself closes -> cleanly removed
	const stClosed = stepStreamCorrelation(st3, [], makeMedia([], null), 6000);
	assert.equal(stClosed.bindings.size, 0);

	// 4. Same-tab navigation on #100 (YouTube Video A -> Video B, no #200 spawns): updates immediately
	let st4 = createStreamCorrelationState();
	st4 = stepStreamCorrelation(
		st4,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([ytA], ytA),
		1000
	);
	st4 = stepStreamCorrelation(
		st4,
		[{ id: 100, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([ytB], ytB),
		2000
	);
	assert.equal(st4.bindings.get('100')?.identity, 'YouTube');
	assert.equal(st4.bindings.get('100')?.title, 'Video Beta');
	assert.equal(st4.bindings.get('100')?.artLocalPath, '/cache/yt-b.img');
});

test('3-stream rollback recovery, brand-new 3rd stream bind, and cold-start sole silent stream matching work accurately', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';
	const yt = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'I Dropped The HEADSHOT World Record',
		artist: 'Creator',
		album: '',
		artLocalPath: '/cache/yt.img'
	};
	const twitch = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Rank 1 Push',
		artist: 'mikesaboveu',
		album: '',
		artLocalPath: '/cache/twitch.img'
	};
	const ytm = {
		busName,
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Ric Flair Drip',
		artist: 'Offset & Metro Boomin',
		album: 'Without Warning',
		artLocalPath: '/cache/ytm.img'
	};

	// 1. 2 -> 3 rollback recovery: #1996 (YouTube, audible) + #2052 (Twitch, paused)
	//    YouTube Music MPRIS arrives 100ms early -> #1996 stashes rollback -> #2065 spawns ->
	//    #1996 restores YouTube, #2052 keeps Twitch, #2065 binds YouTube Music
	let st1 = {
		bindings: new Map([
			['1996', { ...yt, livePlaying: true, updatedAt: 1000 }],
			['2052', { ...twitch, livePlaying: false, updatedAt: 1000 }]
		]),
		streamIds: new Set(['1996', '2052']),
		activityMeta: new Map(),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
	st1 = stepStreamCorrelation(
		st1,
		[
			{ id: 1996, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2052, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		makeMedia([ytm], ytm),
		2000
	);
	assert.equal(st1.bindings.get('1996')?.identity, 'YouTube Music');
	assert.equal(st1.rollbacks.has('1996'), true);
	assert.equal(st1.bindings.get('2052')?.identity, 'Twitch');

	st1 = stepStreamCorrelation(
		st1,
		[
			{ id: 1996, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2052, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 2065, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([ytm], ytm),
		2150
	);
	assert.equal(st1.bindings.get('1996')?.identity, 'YouTube');
	assert.equal(st1.bindings.get('1996')?.title, 'I Dropped The HEADSHOT World Record');
	assert.equal(st1.bindings.get('2052')?.identity, 'Twitch');
	assert.equal(st1.bindings.get('2065')?.identity, 'YouTube Music');
	assert.equal(st1.bindings.get('2065')?.title, 'Ric Flair Drip');

	// 2. 2 -> 3 simultaneous brand-new bind: #1996 (YouTube, audible) + #2052 (Twitch, audible)
	//    -> #2065 (audible: undefined, brand new) spawns with YouTube Music MPRIS
	let st2 = {
		bindings: new Map([
			['1996', { ...yt, livePlaying: true, updatedAt: 1000 }],
			['2052', { ...twitch, livePlaying: true, updatedAt: 1000 }]
		]),
		streamIds: new Set(['1996', '2052']),
		activityMeta: new Map([
			['1996', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, prevAudible: true }],
			['2052', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, prevAudible: true }]
		]),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
	st2 = stepStreamCorrelation(
		st2,
		[
			{ id: 1996, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2052, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2065, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([ytm], ytm),
		5000
	);
	assert.equal(st2.bindings.get('1996')?.identity, 'YouTube');
	assert.equal(st2.bindings.get('2052')?.identity, 'Twitch');
	assert.equal(st2.bindings.get('2065')?.identity, 'YouTube Music');
	assert.equal(st2.bindings.get('2065')?.title, 'Ric Flair Drip');

	// 3. Cold-start sole silent stream with paused MPRIS: [1996 audible, 2052 audible, 2065 silent]
	//    -> 2065 binds YouTube Music (Paused), 1996 & 2052 stay unbound; 2+ silent stays unbound
	const ytmPaused = { ...ytm, playing: false };
	const stColdSoleSilent = stepStreamCorrelation(
		createStreamCorrelationState(),
		[
			{ id: 1996, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2052, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2065, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		makeMedia([ytmPaused], ytmPaused),
		1000
	);
	assert.equal(stColdSoleSilent.bindings.get('2065')?.identity, 'YouTube Music');
	assert.equal(stColdSoleSilent.bindings.get('2065')?.livePlaying, false);
	assert.equal(stColdSoleSilent.bindings.has('1996'), false);
	assert.equal(stColdSoleSilent.bindings.has('2052'), false);

	const stColdTwoSilent = stepStreamCorrelation(
		createStreamCorrelationState(),
		[
			{ id: 1996, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2052, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 2065, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		makeMedia([ytmPaused], ytmPaused),
		1000
	);
	assert.equal(stColdTwoSilent.bindings.size, 0);
});

test('momentary silence exact-match preservation, corked same-service resume, consumed-onset guard, onset rollback, and corked livePlaying', () => {
	const busName = 'org.mpris.MediaPlayer2.chromium.instance33736';
	const ytPlayer = {
		busName,
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'I Dropped The HEADSHOT World Record In Marvel Rivals...',
		artist: 'Donatello',
		album: '',
		artLocalPath: '/cache/yt.img'
	};
	const twitchPlayer = {
		busName,
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Rank 1 Push',
		artist: 'mikesaboveu',
		album: '',
		artLocalPath: '/cache/twitch.img'
	};
	const ytmSong1 = {
		busName,
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'Ric Flair Drip',
		artist: 'Offset & Metro Boomin',
		album: 'Without Warning',
		artLocalPath: '/cache/ytm1.img'
	};
	const ytmSong2 = {
		busName,
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'No Role Modelz',
		artist: 'J. Cole',
		album: '2014 Forest Hills Drive',
		artLocalPath: '/cache/ytm2.img'
	};
	const xPlayer = {
		busName,
		identity: 'X',
		desktopEntry: 'helium',
		pid: 33736,
		playing: true,
		title: 'clip in motion stays in motion',
		artist: 'creatorx',
		album: '',
		artLocalPath: '/cache/x.img'
	};

	// 1. Momentary silence (audible: false) on an uncorked exact-match stream (#101 YouTube)
	//    while #102 (Twitch) stays audible: true -> YouTube MUST NOT be stolen onto Twitch or wiped!
	let s1 = {
		bindings: new Map([
			['101', { ...ytPlayer, livePlaying: true, updatedAt: 1000 }],
			['102', { ...twitchPlayer, livePlaying: true, updatedAt: 1000 }]
		]),
		streamIds: new Set(['101', '102']),
		activityMeta: new Map([
			['101', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: true, prevActive: true }],
			['102', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: true, prevActive: true }]
		]),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
	s1 = stepStreamCorrelation(
		s1,
		[
			{ id: 101, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 102, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([ytPlayer], ytPlayer),
		1800
	);
	assert.equal(s1.bindings.get('101')?.identity, 'YouTube');
	assert.equal(s1.bindings.get('101')?.title, ytPlayer.title);
	assert.equal(s1.bindings.get('102')?.identity, 'Twitch');
	assert.equal(s1.bindings.get('102')?.title, twitchPlayer.title);

	// 2. Corked resume race: #102 (Twitch, audible: true) + #103 (YouTube Music Song 1, corked active: false)
	//    -> MPRIS advances to YouTube Music Song 2 before PipeWire uncorks #103 -> updates #103 without hijacking #102!
	let s2 = {
		bindings: new Map([
			['102', { ...twitchPlayer, livePlaying: true, updatedAt: 1000 }],
			['103', { ...ytmSong1, livePlaying: false, updatedAt: 1000 }]
		]),
		streamIds: new Set(['102', '103']),
		activityMeta: new Map([
			['102', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: true, prevActive: true }],
			['103', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 1500, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: false, prevActive: false }]
		]),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
	s2 = stepStreamCorrelation(
		s2,
		[
			{ id: 102, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 103, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: false, audible: false }
		],
		makeMedia([ytmSong2], ytmSong2),
		3000
	);
	assert.equal(s2.bindings.get('102')?.identity, 'Twitch');
	assert.equal(s2.bindings.get('103')?.identity, 'YouTube Music');
	assert.equal(s2.bindings.get('103')?.title, 'No Role Modelz');

	// 3. Consumed onset guard:
	//    Stream B (#2392, X) became audible at t=10000 and consumed that onset by binding X at t=10100.
	//    At t=11500 (still <= 3000ms!):
	//    (a) Stream C (#2406, audible: undefined) spawns with Twitch MPRIS -> #2406 gets Twitch, #2392 keeps X!
	//    (b) On another timeline where #2405 (YTM Song 1) and #2392 (X) are both audible and #2405 auto-advances
	//        to YTM Song 2 at t=11500 -> sameService sends Song 2 to #2405; #2392 does NOT re-consume its t=10000 onset!
	let s3 = createStreamCorrelationState();
	s3 = stepStreamCorrelation(
		s3,
		[{ id: 2405, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }],
		makeMedia([ytmSong1], ytmSong1),
		5000
	);
	s3 = stepStreamCorrelation(
		s3,
		[
			{ id: 2405, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2392, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([xPlayer], xPlayer),
		10000
	);
	s3 = stepStreamCorrelation(
		s3,
		[
			{ id: 2405, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2392, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([xPlayer], xPlayer),
		10100
	);
	assert.equal(s3.bindings.get('2392')?.identity, 'X');
	// Case (a): Brand-new #2406 spawns at t=11500 while #2392 onset was only 1500ms ago -> #2392 must NOT overwrite X!
	const s3a = stepStreamCorrelation(
		s3,
		[
			{ id: 2405, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2392, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2406, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: undefined }
		],
		makeMedia([twitchPlayer], twitchPlayer),
		11500
	);
	assert.equal(s3a.bindings.get('2392')?.identity, 'X');
	assert.equal(s3a.bindings.get('2405')?.identity, 'YouTube Music');
	assert.equal(s3a.bindings.get('2406')?.identity, 'Twitch');
	// Case (b): #2405 auto-advances to YTM Song 2 at t=11500 -> sameService routes Song 2 to #2405, #2392 keeps X!
	const s3b = stepStreamCorrelation(
		s3,
		[
			{ id: 2405, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 2392, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([ytmSong2], ytmSong2),
		11500
	);
	assert.equal(s3b.bindings.get('2392')?.identity, 'X');
	assert.equal(s3b.bindings.get('2405')?.identity, 'YouTube Music');
	assert.equal(s3b.bindings.get('2405')?.title, 'No Role Modelz');

	// 4. Rollback recovery for a previously-bound sibling that uncorks/starts audio after an early MPRIS signal:
	//    #301 (YouTube, active: true) + #302 (Twitch, paused corked active: false).
	//    MPRIS emits X 150ms BEFORE #302 uncorks -> #301 temporarily holds X & stashes rollback ->
	//    #302 uncorks at t=2150 -> #301 restores YouTube and #302 takes X!
	let s4 = {
		bindings: new Map([
			['301', { ...ytPlayer, livePlaying: true, updatedAt: 1000 }],
			['302', { ...twitchPlayer, livePlaying: false, updatedAt: 1000 }]
		]),
		streamIds: new Set(['301', '302']),
		activityMeta: new Map([
			['301', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 0, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: true, prevActive: true }],
			['302', { firstSeenAt: 1000, lastAudibleStartAt: 1000, lastAudibleStopAt: 1500, lastUncorkAt: 0, lastMprisBindAt: 1000, prevAudible: false, prevActive: false }]
		]),
		rollbacks: new Map(),
		departedTracks: new Map()
	};
	s4 = stepStreamCorrelation(
		s4,
		[
			{ id: 301, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 302, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: false, audible: false }
		],
		makeMedia([xPlayer], xPlayer),
		2000
	);
	assert.equal(s4.bindings.get('301')?.identity, 'X');
	assert.equal(s4.rollbacks.has('301'), true);
	s4 = stepStreamCorrelation(
		s4,
		[
			{ id: 301, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 302, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([xPlayer], xPlayer),
		2150
	);
	assert.equal(s4.bindings.get('301')?.identity, 'YouTube');
	assert.equal(s4.bindings.get('301')?.title, ytPlayer.title);
	assert.equal(s4.bindings.get('302')?.identity, 'X');
	assert.equal(s4.rollbacks.has('301'), false);

	// 5. Corked sibling flips livePlaying to false even when probe hadn't emitted audible: false yet
	const s5 = stepStreamCorrelation(
		s4,
		[
			{ id: 301, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: false, audible: true },
			{ id: 302, name: 'Helium', appId: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([xPlayer], xPlayer),
		3000
	);
	assert.equal(s5.bindings.get('301')?.identity, 'YouTube');
	assert.equal(s5.bindings.get('301')?.livePlaying, false);
	assert.equal(s5.bindings.get('302')?.livePlaying, true);
});

test('3 simultaneous browser:tab:* players correlate 1-to-1 across 3 Helium PipeWire streams with track change, pause/resume, and close', () => {
	const twitchTab = {
		busName: 'browser:tab:101',
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: null,
		tabId: 101,
		url: 'https://www.twitch.tv/mikesaboveu',
		source: 'browser',
		playing: true,
		title: 'Rank 1 Push',
		artist: 'mikesaboveu',
		album: '',
		artLocalPath: '/cache/twitch-tab.img'
	};
	const ytTabA = {
		busName: 'browser:tab:102',
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: null,
		tabId: 102,
		url: 'https://www.youtube.com/watch?v=aaa',
		source: 'browser',
		playing: false,
		title: 'Video Alpha',
		artist: 'CreatorA',
		album: '',
		artLocalPath: '/cache/yt-a.img'
	};
	const ytmTab = {
		busName: 'browser:tab:103',
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		pid: null,
		tabId: 103,
		url: 'https://music.youtube.com/watch?v=bbb',
		source: 'browser',
		playing: false,
		title: 'Ric Flair Drip',
		artist: 'Offset & Metro Boomin',
		album: 'Without Warning',
		artLocalPath: '/cache/ytm.img'
	};

	const allPlayersForStream = matchMediaPlayersForApp(
		{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true },
		makeMedia([twitchTab, ytTabA, ytmTab], twitchTab)
	);
	assert.equal(allPlayersForStream.length, 3);
	assert.equal(allPlayersForStream[0].busName, 'browser:tab:101');

	// 1. Start Twitch playing (#701 audible) while #702 & #703 are silent paused -> #701 binds Twitch, #702/#703 stay unbound
	let st = createStreamCorrelationState();
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		makeMedia([twitchTab, ytTabA, ytmTab], twitchTab),
		1000
	);
	assert.equal(st.bindings.get('701')?.busName, 'browser:tab:101');
	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('701')?.tabId, 101);
	assert.equal(st.bindings.has('702'), false);
	assert.equal(st.bindings.has('703'), false);

	// 2. YouTube starts playing (#702 becomes audible) -> #702 binds YouTube AND sole remaining silent #703 binds YouTube Music!
	const ytTabAPlaying = { ...ytTabA, playing: true };
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: false }
		],
		makeMedia([twitchTab, ytTabAPlaying, ytmTab], ytTabAPlaying),
		2000
	);
	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('701')?.livePlaying, true);
	assert.equal(st.bindings.get('702')?.identity, 'YouTube');
	assert.equal(st.bindings.get('702')?.tabId, 102);
	assert.equal(st.bindings.get('702')?.livePlaying, true);
	assert.equal(st.bindings.get('703')?.identity, 'YouTube Music');
	assert.equal(st.bindings.get('703')?.tabId, 103);
	assert.equal(st.bindings.get('703')?.livePlaying, false);

	// 3. YouTube Music resumes too -> all 3 playing simultaneously
	const ytmTabPlaying = { ...ytmTab, playing: true };
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchTab, ytTabAPlaying, ytmTabPlaying], ytmTabPlaying),
		3000
	);
	assert.equal(st.bindings.get('701')?.livePlaying, true);
	assert.equal(st.bindings.get('702')?.livePlaying, true);
	assert.equal(st.bindings.get('703')?.livePlaying, true);

	// 4. Independent track change on browser:tab:102 (Video Alpha -> Video Beta)
	const ytTabBPlaying = {
		...ytTabAPlaying,
		url: 'https://www.youtube.com/watch?v=bbb2',
		title: 'Video Beta',
		artist: 'CreatorB',
		artLocalPath: '/cache/yt-b.img'
	};
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchTab, ytTabBPlaying, ytmTabPlaying], ytTabBPlaying),
		4000
	);
	assert.equal(st.bindings.get('701')?.title, 'Rank 1 Push');
	assert.equal(st.bindings.get('702')?.title, 'Video Beta');
	assert.equal(st.bindings.get('702')?.artLocalPath, '/cache/yt-b.img');
	assert.equal(st.bindings.get('703')?.title, 'Ric Flair Drip');

	// 5. Pause & resume Twitch independently without disturbing YouTube or YouTube Music
	const twitchPaused = { ...twitchTab, playing: false };
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: false },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchPaused, ytTabBPlaying, ytmTabPlaying], ytTabBPlaying),
		5000
	);
	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('701')?.livePlaying, false);
	assert.equal(st.bindings.get('702')?.livePlaying, true);
	assert.equal(st.bindings.get('703')?.livePlaying, true);

	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchTab, ytTabBPlaying, ytmTabPlaying], twitchTab),
		6000
	);
	assert.equal(st.bindings.get('701')?.livePlaying, true);
	assert.equal(st.bindings.get('702')?.title, 'Video Beta');
	assert.equal(st.bindings.get('703')?.title, 'Ric Flair Drip');

	// 6. Close YouTube (#702 + browser:tab:102) without disturbing Twitch or YouTube Music
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchTab, ytmTabPlaying], twitchTab),
		7000
	);
	assert.equal(st.bindings.has('702'), false);
	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('701')?.livePlaying, true);
	assert.equal(st.bindings.get('703')?.identity, 'YouTube Music');
	assert.equal(st.bindings.get('703')?.livePlaying, true);
});

test('mixed mode keeps 3 browser:tab:* Chromium players and native mpv/Spotify players isolated', () => {
	const twitchTab = {
		busName: 'browser:tab:201',
		identity: 'Twitch',
		desktopEntry: 'helium',
		pid: null,
		tabId: 201,
		source: 'browser',
		playing: true,
		title: 'Stream One',
		artist: 'Streamer1',
		album: '',
		artLocalPath: '/cache/tw.img'
	};
	const ytTab = {
		busName: 'browser:tab:202',
		identity: 'YouTube',
		desktopEntry: 'helium',
		pid: null,
		tabId: 202,
		source: 'browser',
		playing: true,
		title: 'Video Two',
		artist: 'Creator2',
		album: '',
		artLocalPath: '/cache/yt.img'
	};
	const ytmTab = {
		busName: 'browser:tab:203',
		identity: 'YouTube Music',
		desktopEntry: 'helium',
		pid: null,
		tabId: 203,
		source: 'browser',
		playing: true,
		title: 'Song Three',
		artist: 'Artist3',
		album: 'Album3',
		artLocalPath: '/cache/ytm.img'
	};
	const mpvPlayer = {
		busName: 'org.mpris.MediaPlayer2.mpv.instance5500',
		identity: 'mpv',
		desktopEntry: 'mpv',
		pid: 5500,
		source: 'mpris',
		playing: true,
		title: 'Movie.mkv',
		artist: '',
		album: '',
		artLocalPath: null
	};
	const spotifyPlayer = {
		busName: 'org.mpris.MediaPlayer2.spotify',
		identity: 'Spotify',
		desktopEntry: 'spotify',
		pid: 6600,
		source: 'mpris',
		playing: false,
		title: 'Night Drive',
		artist: 'Kavinsky',
		album: 'OutRun',
		artLocalPath: '/cache/spotify.img'
	};

	let st = {
		bindings: new Map([
			['701', { ...twitchTab, livePlaying: true, updatedAt: 1000 }],
			['702', { ...ytTab, livePlaying: true, updatedAt: 1000 }],
			['703', { ...ytmTab, livePlaying: true, updatedAt: 1000 }]
		]),
		streamIds: new Set(['701', '702', '703']),
		activityMeta: new Map(),
		rollbacks: new Map(),
		departedTracks: new Map()
	};

	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 702, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 801, name: 'mpv', appId: 'mpv', pid: 5500, volume: 100, muted: false, active: true, audible: true },
			{ id: 802, name: 'Spotify', appId: 'spotify', pid: 6600, volume: 100, muted: false, active: false, audible: false }
		],
		makeMedia([twitchTab, ytTab, ytmTab, mpvPlayer, spotifyPlayer], mpvPlayer),
		2000
	);

	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('702')?.identity, 'YouTube');
	assert.equal(st.bindings.get('703')?.identity, 'YouTube Music');
	assert.equal(st.bindings.get('801')?.identity, 'mpv');
	assert.equal(st.bindings.get('801')?.title, 'Movie.mkv');
	assert.equal(st.bindings.get('801')?.livePlaying, true);
	assert.equal(st.bindings.get('802')?.identity, 'Spotify');
	assert.equal(st.bindings.get('802')?.title, 'Night Drive');
	assert.equal(st.bindings.get('802')?.livePlaying, false);

	// Resume Spotify & advance track while closing one browser tab -> zero cross-contamination
	const spotifyNext = { ...spotifyPlayer, playing: true, title: 'Testarossa Autodrive' };
	st = stepStreamCorrelation(
		st,
		[
			{ id: 701, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 703, name: 'Helium', appId: 'helium', iconName: 'helium', volume: 100, muted: false, active: true, audible: true },
			{ id: 801, name: 'mpv', appId: 'mpv', pid: 5500, volume: 100, muted: false, active: true, audible: true },
			{ id: 802, name: 'Spotify', appId: 'spotify', pid: 6600, volume: 100, muted: false, active: true, audible: true }
		],
		makeMedia([twitchTab, ytmTab, mpvPlayer, spotifyNext], spotifyNext),
		3000
	);

	assert.equal(st.bindings.has('702'), false);
	assert.equal(st.bindings.get('701')?.identity, 'Twitch');
	assert.equal(st.bindings.get('703')?.identity, 'YouTube Music');
	assert.equal(st.bindings.get('801')?.title, 'Movie.mkv');
	assert.equal(st.bindings.get('802')?.title, 'Testarossa Autodrive');
	assert.equal(st.bindings.get('802')?.livePlaying, true);
});
