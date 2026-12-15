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

const { extractPidFromBusName, resolvePlayerIdentity } = await loadPlayerIdentity();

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
