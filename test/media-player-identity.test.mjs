import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadPlayerIdentity() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/modules/media/player-identity.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false
	});
	const tmpFile = path.join(os.tmpdir(), `player-identity-${process.pid}-${Date.now()}.mjs`);
	fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf8');
	try {
		return await import(pathToFileURL(tmpFile).href);
	} finally {
		fs.unlinkSync(tmpFile);
	}
}

const { extractPidFromBusName, matchTabForMprisPlayer, resolvePlayerIdentity } = await loadPlayerIdentity();

test('extractPidFromBusName parses browser instance PIDs and rejects bare names', () => {
	assert.equal(extractPidFromBusName('org.mpris.MediaPlayer2.chromium.instance6349'), 6349);
	assert.equal(extractPidFromBusName('org.mpris.MediaPlayer2.firefox.instance_42'), 42);
	assert.equal(extractPidFromBusName('org.mpris.MediaPlayer2.spotify'), null);
});

test('Helium live scenario resolves YouTube Music PWA window and ID', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'Raid (Instrumental)',
			artist: 'Madvillain',
			album: 'Madvillainy Instrumentals',
			artUrl: 'file:///tmp/.org.chromium.Chromium.0jc5OO'
		},
		[
			{
				id: 15,
				title: 'Top Wallpapers - wallhaven.cc',
				appId: 'chrome-wallhaven.cc__-Default',
				pid: 6349,
				focused: false
			},
			{
				id: 11,
				title: 'Raid (Instrumental) | YouTube Music',
				appId: 'chrome-music.youtube.com__-Default',
				pid: 6349,
				focused: false
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'YouTube Music',
		matchedWindowId: 11,
		fromMediaHint: true
	});
});

test('PWA on Home view resolves YouTube Music over non-media PWAs with same PID', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'Some Background Track',
			artist: 'Artist',
			album: ''
		},
		[
			{
				id: 15,
				title: 'Top Wallpapers - wallhaven.cc',
				appId: 'chrome-wallhaven.cc__-Default',
				pid: 6349,
				focused: true
			},
			{
				id: 11,
				title: 'YouTube Music',
				appId: 'chrome-music.youtube.com__-Default',
				pid: 6349,
				focused: false
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'YouTube Music',
		matchedWindowId: 11,
		fromMediaHint: true
	});
});

test('Regular browser tab title resolves YouTube', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'MF DOOM - Raid',
			artist: 'MF DOOM',
			album: ''
		},
		[
			{
				id: 22,
				title: 'MF DOOM - Raid - YouTube - Helium',
				appId: 'helium',
				pid: 6349,
				focused: true
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'YouTube',
		matchedWindowId: 22,
		fromMediaHint: true
	});
});

test('Background tab retains remembered identity when browser focuses another tab', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'MF DOOM - Raid',
			artist: 'MF DOOM',
			album: ''
		},
		[
			{
				id: 22,
				title: 'Pull Requests · GitHub - Helium',
				appId: 'helium',
				pid: 6349,
				focused: true
			}
		],
		{
			remembered: {
				identity: 'YouTube',
				matchedWindowId: 22
			}
		}
	);

	assert.deepEqual(resolved, {
		identity: 'YouTube',
		matchedWindowId: 22,
		fromMediaHint: true
	});
});

test('Hash-ID PWA resolves via lookupDesktopAppName', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'Track Title',
			artist: 'Some Artist',
			album: ''
		},
		[
			{
				id: 33,
				title: 'Home',
				appId: 'chrome-abcdef-Default',
				pid: 6349,
				focused: false
			}
		],
		{
			lookupDesktopAppName: (appId) => (appId === 'chrome-abcdef-Default' ? 'YouTube Music' : null)
		}
	);

	assert.deepEqual(resolved, {
		identity: 'YouTube Music',
		matchedWindowId: 33,
		fromMediaHint: true
	});
});

test('xesam:url takes priority and resolves Spotify', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.firefox.instance_900',
			rawIdentity: 'Mozilla Firefox',
			pid: 900,
			title: 'Track Name',
			artist: 'Artist',
			album: '',
			trackUrl: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'
		},
		[
			{
				id: 44,
				title: 'Spotify – Web Player — Mozilla Firefox',
				appId: 'firefox',
				pid: 900,
				focused: false
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'Spotify',
		matchedWindowId: 44,
		fromMediaHint: true
	});
});

test('Art CDN fallback resolves SoundCloud when no matching tab is visible', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'Unreleased Beat',
			artist: 'Producer',
			album: '',
			artUrl: 'https://i1.sndcdn.com/artworks-000123456-abcdef-t500x500.jpg'
		},
		[
			{
				id: 50,
				title: 'New Tab - Helium',
				appId: 'helium',
				pid: 6349,
				focused: true
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'SoundCloud',
		matchedWindowId: 50,
		fromMediaHint: true
	});
});

test('Native players keep exact raw identity unchanged', () => {
	for (const sample of [
		{ busName: 'org.mpris.MediaPlayer2.spotify', rawIdentity: 'Spotify' },
		{ busName: 'org.mpris.MediaPlayer2.vlc', rawIdentity: 'VLC media player' },
		{ busName: 'org.mpris.MediaPlayer2.mpv', rawIdentity: 'mpv' },
		{ busName: 'org.mpris.MediaPlayer2.chromium.instance999', rawIdentity: 'Cider' }
	]) {
		const resolved = resolvePlayerIdentity(
			{
				...sample,
				title: 'Song Name',
				artist: 'Artist',
				album: ''
			},
			[]
		);
		assert.equal(resolved.identity, sample.rawIdentity);
		assert.equal(resolved.fromMediaHint, false);
	}
});

test('Generic suffix guard never misidentifies artist name as site name', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance6349',
			rawIdentity: 'Helium',
			pid: 6349,
			title: 'Raid',
			artist: 'Madvillain',
			album: ''
		},
		[
			{
				id: 77,
				title: 'Raid - Madvillain - Helium',
				appId: 'helium',
				pid: 6349,
				focused: true
			}
		]
	);

	assert.equal(resolved.identity, 'Helium');
	assert.equal(resolved.fromMediaHint, false);
});

test('Twitch PWA with artist/channel name in window title resolves Twitch over background YouTube Music PWA', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'TUESDAY NIGHT PARTY GAMES | LIARS BAR | HUTCH X WINNIE X KONA | #BUNGULATE',
			artist: 'TheBurntPeanut',
			album: '',
			artUrl: 'file:///tmp/.org.chromium.Chromium.0JaN1Z'
		},
		[
			{
				id: 29,
				appId: 'chrome-music.youtube.com__-Default',
				title: 'YouTube Music',
				pid: 33736,
				focused: false
			},
			{
				id: 28,
				appId: 'chrome-www.youtube.com__-Default',
				title: '(387) HOW I DIFFED SYPEH ON SUPPORT - YouTube',
				pid: 33736,
				focused: false
			},
			{
				id: 55,
				appId: 'chrome-twitch.com__-Default',
				title: 'TheBurntPeanut - Twitch',
				pid: 33736,
				focused: true
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'Twitch',
		matchedWindowId: 55,
		fromMediaHint: true
	});
});

test('Focused non-PWA media tab beats unfocused background YouTube Music PWA in Tier 2b', () => {
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'Stream Title Not In Tab',
			artist: 'Some Streamer',
			album: ''
		},
		[
			{
				id: 29,
				appId: 'chrome-music.youtube.com__-Default',
				title: 'YouTube Music',
				pid: 33736,
				focused: false
			},
			{
				id: 31,
				appId: 'chrome-x.com__-Default',
				title: 'Home / X',
				pid: 33736,
				focused: false
			},
			{
				id: 60,
				appId: 'helium',
				title: 'Twitch - Helium',
				pid: 33736,
				focused: true
			}
		]
	);

	assert.deepEqual(resolved, {
		identity: 'Twitch',
		matchedWindowId: 60,
		fromMediaHint: true
	});
});

test('Track-scoped retention prevents focusing another media window from hijacking the currently playing track', () => {
	const windows = [
		{
			id: 29,
			appId: 'chrome-music.youtube.com__-Default',
			title: 'YouTube Music',
			pid: 33736,
			focused: false
		},
		{
			id: 55,
			appId: 'chrome-twitch.com__-Default',
			title: 'Twitch',
			pid: 33736,
			focused: true
		}
	];

	const kept = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'Time Flies',
			artist: 'Drake',
			album: ''
		},
		windows,
		{
			remembered: {
				identity: 'YouTube Music',
				matchedWindowId: 29,
				trackKey: 'time flies|drake'
			}
		}
	);
	assert.deepEqual(kept, {
		identity: 'YouTube Music',
		matchedWindowId: 29,
		fromMediaHint: true
	});

	const switched = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'New Focused Broadcast',
			artist: 'OtherStreamer',
			album: ''
		},
		windows,
		{
			remembered: {
				identity: 'YouTube Music',
				matchedWindowId: 29,
				trackKey: 'time flies|drake'
			}
		}
	);
	assert.deepEqual(switched, {
		identity: 'Twitch',
		matchedWindowId: 55,
		fromMediaHint: true
	});
});

test('Live 3-window scenario resolves album track Ric Flair Drip to YouTube Music even when Twitch appears first or is focused', () => {
	const mprisInput = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
		rawIdentity: 'Helium',
		pid: 33736,
		title: 'Ric Flair Drip',
		artist: 'Offset & Metro Boomin',
		album: 'Without Warning'
	};

	const unfocusedWindows = [
		{
			id: 76,
			appId: 'chrome-twitch.com__-Default',
			title: 'mikesaboveu - Twitch',
			pid: 33736,
			focused: false
		},
		{
			id: 29,
			appId: 'chrome-music.youtube.com__-Default',
			title: 'YouTube Music',
			pid: 33736,
			focused: false
		},
		{
			id: 28,
			appId: 'chrome-www.youtube.com__-Default',
			title: '(387) I Dropped The HEADSHOT World Record In Marvel Rivals... - YouTube',
			pid: 33736,
			focused: false
		}
	];

	assert.deepEqual(resolvePlayerIdentity(mprisInput, unfocusedWindows), {
		identity: 'YouTube Music',
		matchedWindowId: 29,
		fromMediaHint: true
	});

	const focusedTwitchWindows = unfocusedWindows.map((w) =>
		w.id === 76 ? { ...w, focused: true } : w
	);
	assert.deepEqual(resolvePlayerIdentity(mprisInput, focusedTwitchWindows), {
		identity: 'YouTube Music',
		matchedWindowId: 29,
		fromMediaHint: true
	});
});

test('Live 4-window scenario resolves focused hash-ID X video to X while keeping album tracks on YouTube Music', () => {
	const windows = [
		{
			id: 76,
			appId: 'chrome-twitch.com__-Default',
			title: 'mikesaboveu - Twitch',
			pid: 33736,
			focused: false
		},
		{
			id: 84,
			appId: 'chrome-hpgefifdiikpibnhmekfcpdgcpdcoffi-Default',
			title: 'Home / X',
			pid: 33736,
			focused: true
		},
		{
			id: 29,
			appId: 'chrome-music.youtube.com__-Default',
			title: 'YouTube Music',
			pid: 33736,
			focused: false
		},
		{
			id: 28,
			appId: 'chrome-www.youtube.com__-Default',
			title: '(387) I Dropped The HEADSHOT World Record In Marvel Rivals... - YouTube',
			pid: 33736,
			focused: false
		}
	];

	// 1. Non-album video started while focused on hash-ID X PWA ("Home / X") -> resolves to X
	assert.deepEqual(
		resolvePlayerIdentity(
			{
				busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
				rawIdentity: 'Helium',
				pid: 33736,
				title: 'we are witnessing irl that a clip in motion stays in motion',
				artist: 'someuser',
				album: ''
			},
			windows
		),
		{
			identity: 'X',
			matchedWindowId: 84,
			fromMediaHint: true
		}
	);

	// 2. Album track ("Ric Flair Drip" / "Without Warning") auto-advancing while X is focused -> stays YouTube Music
	assert.deepEqual(
		resolvePlayerIdentity(
			{
				busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
				rawIdentity: 'Helium',
				pid: 33736,
				title: 'Ric Flair Drip',
				artist: 'Offset & Metro Boomin',
				album: 'Without Warning'
			},
			windows
		),
		{
			identity: 'YouTube Music',
			matchedWindowId: 29,
			fromMediaHint: true
		}
	);
});

test('Word-boundary artist matching blocks short substring hijacks while truncated X titles resolve to X', () => {
	const windows = [
		{
			id: 28,
			appId: 'chrome-www.youtube.com__-Default',
			title: 'I Dropped The PRO Guide Today - YouTube',
			pid: 33736,
			focused: false
		},
		{
			id: 84,
			appId: 'chrome-hpgefifdiikpibnhmekfcpdgcpdcoffi-Default',
			title:
				'Riley Brown on X: "Announce that google ai studio, antigravity, and gemini app are being merged into one single app with a polished mobile app. put the new gemini agent pinned at the top left of the app and let it coordinate antigravity sessions. Have it be able to seamlessly use nano banana and ve… / X',
			pid: 33736,
			focused: false
		}
	];

	// 1. Artist "pro" / "day" must NOT match "Dropped" / "Today" on unrelated YouTube tab;
	//    meanwhile truncated Riley Brown X tweet matches window 84 via Tier 2a!
	const resolved = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title:
				'Announce that google ai studio, antigravity, and gemini app are being merged into one single app with a polished mobile app. put the new gemini agent pinned at the top left of the app and let it coordinate antigravity sessions. Have it be able to seamlessly use nano banana and veo models directly.',
			artist: 'day',
			album: ''
		},
		windows
	);
	assert.deepEqual(resolved, {
		identity: 'X',
		matchedWindowId: 84,
		fromMediaHint: true
	});

	// Short artist "pro" alone must NOT match "Project Showcase" on an unrelated window
	const noSubHijack = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'Unlisted Audio Clip',
			artist: 'pro',
			album: ''
		},
		[
			{
				id: 91,
				appId: 'helium',
				title: 'Project Showcase - Vimeo - Helium',
				pid: 33736,
				focused: false
			}
		]
	);
	assert.equal(noSubHijack.matchedWindowId, 91); // Falls back cleanly if only window, test two windows:
	const twoWinNoSub = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
			rawIdentity: 'Helium',
			pid: 33736,
			title: 'Unlisted Audio Clip',
			artist: 'pro',
			album: ''
		},
		[
			{
				id: 91,
				appId: 'helium',
				title: 'Project Showcase - Vimeo - Helium',
				pid: 33736,
				focused: false
			},
			{
				id: 92,
				appId: 'chrome-music.youtube.com__-Default',
				title: 'YouTube Music',
				pid: 33736,
				focused: true
			}
		]
	);
	assert.equal(twoWinNoSub.identity, 'YouTube Music');
});

test('Popover focus loss uses focusOrder for X while keeping album tracks on YouTube Music and guarding site-name albums', () => {
	// All windows have focused: false (e.g. Audio Control Center popover has compositor focus)
	const popoverOpenWindows = [
		{
			id: 76,
			appId: 'chrome-twitch.com__-Default',
			title: 'mikesaboveu - Twitch',
			pid: 33736,
			focused: false,
			focusOrder: 2
		},
		{
			id: 28,
			appId: 'chrome-www.youtube.com__-Default',
			title: '(387) I Dropped The HEADSHOT World Record In Marvel Rivals... - YouTube',
			pid: 33736,
			focused: false,
			focusOrder: 1
		},
		{
			id: 29,
			appId: 'chrome-music.youtube.com__-Default',
			title: 'No Role Modelz | YouTube Music',
			pid: 33736,
			focused: false,
			focusOrder: 3
		},
		{
			id: 84,
			appId: 'chrome-hpgefifdiikpibnhmekfcpdgcpdcoffi-Default',
			title: 'Home / X',
			pid: 33736,
			focused: false,
			focusOrder: 4
		}
	];

	// 1. X video started right before opening Control Center popover (all focused=false, X has highest focusOrder)
	assert.deepEqual(
		resolvePlayerIdentity(
			{
				busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
				rawIdentity: 'Helium',
				pid: 33736,
				title: 'some embedded clip on timeline',
				artist: 'someone',
				album: ''
			},
			popoverOpenWindows
		),
		{
			identity: 'X',
			matchedWindowId: 84,
			fromMediaHint: true
		}
	);

	// 2. Site name in album ("X" or "x.com") must NOT falsely boost MUSIC_SITES
	assert.deepEqual(
		resolvePlayerIdentity(
			{
				busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
				rawIdentity: 'Helium',
				pid: 33736,
				title: 'timeline video with site album',
				artist: 'someone',
				album: 'x.com'
			},
			popoverOpenWindows
		),
		{
			identity: 'X',
			matchedWindowId: 84,
			fromMediaHint: true
		}
	);

	// 3. Album track auto-advancing on YouTube Music (even if on home view) still beats recently-focused X
	const ytmHomeWindows = popoverOpenWindows.map((w) =>
		w.id === 29 ? { ...w, title: 'YouTube Music' } : w
	);
	assert.deepEqual(
		resolvePlayerIdentity(
			{
				busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
				rawIdentity: 'Helium',
				pid: 33736,
				title: 'Love Yourz',
				artist: 'J. Cole',
				album: '2014 Forest Hills Drive'
			},
			ytmHomeWindows
		),
		{
			identity: 'YouTube Music',
			matchedWindowId: 29,
			fromMediaHint: true
		}
	);
});

test('browserTabs resolves Chromium MPRIS identity + iconPath from audible background tab before Tier 2b heuristics', () => {
	const windows = [
		{
			id: 10,
			appId: 'helium',
			title: 'Pull Requests · GitHub - Helium',
			pid: 33736,
			focused: true
		},
		{
			id: 29,
			appId: 'chrome-twitch.com__-Default',
			title: 'Twitch',
			pid: 33736,
			focused: false
		}
	];
	const tabs = [
		{
			id: 1,
			windowId: 10,
			title: 'Pull Requests · GitHub',
			url: 'https://github.com/pulls',
			hostname: 'github.com',
			siteName: 'GitHub',
			iconPath: '/cache/favicons/github.png',
			active: true,
			focused: true,
			audible: false,
			muted: false,
			lastAudibleAt: 0,
			lastFocusedAt: 2000
		},
		{
			id: 2,
			windowId: 10,
			title: 'Late Night Beats',
			url: 'https://soundcloud.com/artist/late-night-beats',
			hostname: 'soundcloud.com',
			siteName: 'SoundCloud',
			iconPath: '/cache/favicons/soundcloud.png',
			active: false,
			focused: false,
			audible: true,
			muted: false,
			lastAudibleAt: 3000,
			lastFocusedAt: 1000
		}
	];

	const mprisInput = {
		busName: 'org.mpris.MediaPlayer2.chromium.instance33736',
		rawIdentity: 'Helium',
		pid: 33736,
		title: 'Late Night Beats',
		artist: 'Producer X',
		album: ''
	};

	// Resolves SoundCloud from audible background browser tab instead of unfocused Twitch PWA Tier 2b heuristic
	const resolved = resolvePlayerIdentity(mprisInput, windows, { browserTabs: tabs });
	assert.equal(resolved.identity, 'SoundCloud');
	assert.equal(resolved.fromMediaHint, true);

	const tabMatch = matchTabForMprisPlayer(mprisInput, tabs, windows);
	assert.equal(tabMatch?.tab.id, 2);
	assert.equal(tabMatch?.identity, 'SoundCloud');
	assert.equal(tabMatch?.iconPath, '/cache/favicons/soundcloud.png');

	// Native players ignore browserTabs and retain exact rawIdentity
	const native = resolvePlayerIdentity(
		{
			busName: 'org.mpris.MediaPlayer2.spotify',
			rawIdentity: 'Spotify',
			title: 'Track',
			artist: 'Artist',
			album: ''
		},
		windows,
		{ browserTabs: tabs }
	);
	assert.deepEqual(native, {
		identity: 'Spotify',
		matchedWindowId: null,
		fromMediaHint: false
	});
});
