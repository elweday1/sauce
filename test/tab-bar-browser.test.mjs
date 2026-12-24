import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadTestBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/modules/tab-bar/tab-helpers.ts';
				export * from './src/modules/floating-chrome/helpers.ts';
				export * from './src/modules/tablet-handle/helpers.ts';
				export {
					formatContainerChromeName,
					resolveChromeAnchorBits,
					ContainerChromeAnchor
				} from './src/ui/lib/container-chrome.ts';
				export { DockStore } from './src/modules/dock/dock-store.svelte.ts';
				export {
					registerWindowDecorator,
					resolveWindowDecoration,
					collectWindowMenuItems
				} from './src/ui/lib/window-decorators.svelte.ts';
				export { clipboard } from '#sys/desktop';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__tab_bar_browser_test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'tab-bar-browser-test-harness',
				setup(build) {
					build.onResolve({ filter: /^gi:\/\// }, (args) => ({
						path: args.path,
						namespace: 'stub-gi'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gi' }, () => ({
						contents: 'export default { Variant: { new_uint64: (v) => v, new_uint32: (v) => v } };',
						loader: 'js'
					}));

					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-surface'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surface' }, () => ({
						contents: 'export default {};',
						loader: 'js'
					}));

					build.onResolve(
						{ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types)$/ },
						(args) => ({
							path: path.join(root, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
						})
					);

					build.onResolve({ filter: /^#host\/(state-store|native|env|types)$/ }, (args) => ({
						path: path.join(root, `src/host/${args.path.slice('#host/'.length)}.ts`)
					}));

					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						contents: 'export const HOST_API_VERSION = 1;',
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui$/ }, () => ({
						path: '#ui',
						namespace: 'stub-ui'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
						resolveDir: root,
						contents: `
							export const launchDesktopApp = () => false;
							export {
								registerWindowDecorator,
								resolveWindowDecoration,
								collectWindowMenuItems
							} from './src/ui/lib/window-decorators.svelte.ts';
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						resolveDir: root,
						contents: `
							export { getStateDir, getConfigDir, getDataDir, getCacheDir, JsonStore, KeyringStore, writeJsonAtomicAsync, createSchemaStore } from './src/gtk/storage/index.ts';
							export function getGI() { return null; }
							export async function execAsync() { return { ok: false, code: 1, stdout: '', stderr: '' }; }
							export function isGjsEnvironment() { return false; }
							export function announce() {}
							export function copyToClipboard() {}
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function isReducedMotion() { return false; }
							export class MonitorQuery {}
							export async function readClipboardText() { return null; }
							export function watchClipboard() { return () => {}; }
							export function buildInterfaceXml() { return '<node/>'; }
							export async function callDbusMethod() { return null; }
							export function createDbusProxy() { return {}; }
							export function exportDbusService() { return { emitSignal() {}, notifyPropertiesChanged() {}, unexport() {} }; }
							export async function getAllDbusProperties() { return {}; }
							export function getDbusConnection() { return null; }
							export async function getDbusProperty() { return null; }
							export function packVariant(_s, v) { return v; }
							export async function setDbusProperty() {}
							export function unpackVariant(v) { return v; }
							export function watchDbusName() { return () => {}; }
							export function watchObjectManager() { return () => {}; }
						`,
						loader: 'js'
					}));

					build.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
						const raw = await fs.promises.readFile(args.path, 'utf8');
						const stripped = await esbuild.transform(raw, {
							loader: 'ts',
							sourcefile: args.path,
							tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } }
						});
						const compiled = compileModule(stripped.code, {
							filename: args.path,
							generate: 'client',
							dev: false
						});
						return { contents: compiled.js.code, loader: 'js' };
					});
				}
			}
		]
	});

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

const mod = await loadTestBundle();

function makeColumn(tabs, overrides = {}) {
	return {
		columnId: 1,
		activeWindowId: tabs[0]?.id ?? null,
		isFocusedColumn: true,
		isActiveWorkspace: true,
		isFullscreenColumn: false,
		isTabbed: true,
		isTabLocked: false,
		tabs,
		...overrides
	};
}

function makeWmStub() {
	const calls = [];
	const wm = {
		focusWindow: async (id) => {
			calls.push(['focusWindow', id]);
		},
		toggleWindowTabPin: async (id) => {
			calls.push(['toggleWindowTabPin', id]);
		},
		moveTabLeft: async (id) => {
			calls.push(['moveTabLeft', id]);
		},
		moveTabRight: async (id) => {
			calls.push(['moveTabRight', id]);
		},
		expelWindow: async (id) => {
			calls.push(['expelWindow', id]);
		},
		toggleWindowFloating: async (id) => {
			calls.push(['toggleWindowFloating', id]);
		},
		toggleWindowFullscreen: async (id) => {
			calls.push(['toggleWindowFullscreen', id]);
		},
		toggleColumnTabbedDisplay: async (id) => {
			calls.push(['toggleColumnTabbedDisplay', id]);
		},
		expelAllTabs: async (id) => {
			calls.push(['expelAllTabs', id]);
		},
		toggleColumnTabLock: async (id) => {
			calls.push(['toggleColumnTabLock', id]);
		},
		closeOtherTabs: async (id) => {
			calls.push(['closeOtherTabs', id]);
		},
		closeWindow: async (id) => {
			calls.push(['closeWindow', id]);
		}
	};
	return { wm, calls };
}

test('isValidHexAccent strictly accepts #rrggbb and rejects unsafe/malformed CSS', () => {
	assert.equal(mod.isValidHexAccent('#1a2b3c'), true);
	assert.equal(mod.isValidHexAccent('#ABCDEF'), true);
	assert.equal(mod.isValidHexAccent('#000000'), true);

	assert.equal(mod.isValidHexAccent('#abc'), false);
	assert.equal(mod.isValidHexAccent('#12345g'), false);
	assert.equal(mod.isValidHexAccent('#1234567'), false);
	assert.equal(mod.isValidHexAccent('red'), false);
	assert.equal(mod.isValidHexAccent('rgb(10, 20, 30)'), false);
	assert.equal(mod.isValidHexAccent('#112233; background-image: url(evil)'), false);
	assert.equal(mod.isValidHexAccent(' #112233 '), false);
	assert.equal(mod.isValidHexAccent(''), false);
	assert.equal(mod.isValidHexAccent(null), false);
	assert.equal(mod.isValidHexAccent(undefined), false);
});

test('pickVisibleTabThemeAccent filters out near-achromatic chrome colors and keeps vivid accents', () => {
	assert.equal(mod.pickVisibleTabThemeAccent('#131313'), null);
	assert.equal(mod.pickVisibleTabThemeAccent('#212121'), null);
	assert.equal(mod.pickVisibleTabThemeAccent('#ffffff'), null);
	assert.equal(mod.pickVisibleTabThemeAccent('#000000'), null);
	assert.equal(mod.pickVisibleTabThemeAccent('rgb(20, 20, 20)'), null);

	assert.equal(mod.pickVisibleTabThemeAccent('#7c3aed'), '#7c3aed');
	assert.equal(mod.pickVisibleTabThemeAccent('#E53935'), '#e53935');
	assert.equal(mod.pickVisibleTabThemeAccent('#1db954'), '#1db954');
});

test('resolveDecoratedTabAudioState prefers owned decorator audio, blocks cross-window bleed, and falls back only when unowned', () => {
	const genericHeliumStream = {
		id: 700,
		name: 'Helium',
		appId: 'helium',
		muted: false,
		active: true
	};
	const mutedStream = {
		id: 701,
		name: 'Spotify',
		appId: 'spotify',
		muted: true,
		active: false
	};

	// 1. Audible decorator overrides muted PipeWire stream
	const audibleRes = mod.resolveDecoratedTabAudioState(
		{ owned: true, audible: true, muted: false, label: 'Tab' },
		mutedStream
	);
	assert.equal(audibleRes?.source, 'decorator');
	assert.equal(audibleRes?.audible, true);
	assert.equal(audibleRes?.muted, false);

	// 2. Muted decorator overrides active unmuted PipeWire stream
	const mutedRes = mod.resolveDecoratedTabAudioState(
		{ owned: true, audible: false, muted: true, label: 'Tab' },
		genericHeliumStream
	);
	assert.equal(mutedRes?.source, 'decorator');
	assert.equal(mutedRes?.muted, true);

	// 3. Silent owned decorator must NEVER fall back to generic PipeWire stream
	assert.equal(
		mod.resolveDecoratedTabAudioState(
			{ owned: true, audible: false, muted: false },
			genericHeliumStream
		),
		null
	);

	// 4. Unowned/unmatched window falls back cleanly to PipeWire stream
	assert.deepEqual(mod.resolveDecoratedTabAudioState(null, genericHeliumStream), {
		muted: false,
		audible: true,
		source: 'audio'
	});
	assert.deepEqual(mod.resolveDecoratedTabAudioState(undefined, mutedStream), {
		muted: true,
		audible: false,
		source: 'audio'
	});

	// 5. Inactive unmuted stream or null stream yields null
	assert.equal(
		mod.resolveDecoratedTabAudioState(null, { id: 9, name: 'mpv', muted: false, active: false }),
		null
	);
	assert.equal(mod.resolveDecoratedTabAudioState(null, null), null);
});

test('resolveEffectiveTabIcon uses decorator icon when window icon file is missing', () => {
	const tab = {
		id: 10,
		title: 'GitHub',
		appId: 'helium',
		focused: true,
		pinned: false,
		urgent: false,
		iconName: null
	};

	assert.deepEqual(
		mod.resolveEffectiveTabIcon(tab, '/cache/favicons/github.png', (p) => p === '/cache/favicons/github.png'),
		{ kind: 'file', value: '/cache/favicons/github.png' }
	);

	// Does not use missing path
	const fallbackIcon = mod.resolveEffectiveTabIcon(tab, '/cache/favicons/github.png', () => false);
	assert.notEqual(fallbackIcon.value, '/cache/favicons/github.png');

	// Preserves existing valid window icon file
	const fileTab = { ...tab, iconName: '/existing/window-icon.png' };
	assert.deepEqual(
		mod.resolveEffectiveTabIcon(fileTab, '/cache/favicons/github.png', () => true),
		{ kind: 'file', value: '/existing/window-icon.png' }
	);
});

test('buildTabMenuItems preserves legacy behavior and appends registered window decorator menu items', async () => {
	const tab1 = {
		id: 1,
		title: 'Docs - Helium',
		appId: 'helium',
		focused: true,
		pinned: false,
		urgent: false
	};
	const tab2 = {
		id: 2,
		title: 'Terminal',
		appId: 'kitty',
		focused: false,
		pinned: false,
		urgent: false
	};
	const col = makeColumn([tab1, tab2]);
	const audioCalls = [];
	const audio = {
		streams: [{ id: 55, name: 'Helium', appId: 'helium', muted: false, active: true }],
		toggleStreamMute: async (id) => {
			audioCalls.push(id);
		}
	};

	// Without owned decorator: includes legacy mute-audio
	const legacyWm = makeWmStub();
	const legacyItems = mod.buildTabMenuItems(
		legacyWm.wm,
		col,
		tab1,
		0,
		audio.streams[0],
		audio
	);
	assert.equal(legacyItems.some((i) => i.id === 'hdr-page'), false);
	const legacyMute = legacyItems.find((i) => i.id === 'mute-audio');
	assert.ok(legacyMute);
	assert.equal(legacyMute.label, 'Mute Tab Audio');
	legacyMute.action();
	assert.deepEqual(audioCalls, [55]);

	// With registered window decorator + owned audio: omits legacy mute-audio and appends decorator menu items
	const pageCalls = [];
	const unsub = mod.registerWindowDecorator({
		id: 'test-page-decorator',
		menuItems: (w) =>
			w.id === 1
				? [
						{ id: 'sep-page', label: '', separator: true },
						{ id: 'hdr-page', label: 'Page', section: true },
						{
							id: 'page-reload',
							label: 'Reload',
							icon: 'refresh',
							action: () => pageCalls.push([w.id, 'reload'])
						}
					]
				: []
	});
	try {
		const pageWm = makeWmStub();
		const pageItems = mod.buildTabMenuItems(pageWm.wm, col, tab1, 0, audio.streams[0], audio, {
			owned: true,
			audible: false,
			muted: true,
			label: 'Tab'
		});

		assert.equal(
			pageItems.some((i) => i.id === 'mute-audio'),
			false,
			'must omit duplicate legacy PipeWire mute when owned window decorator audio is active'
		);

		const reloadItem = pageItems.find((i) => i.id === 'page-reload');
		assert.ok(reloadItem && reloadItem.label === 'Reload');
		reloadItem.action();
		assert.deepEqual(pageCalls, [[1, 'reload']]);
	} finally {
		unsub();
	}
});

test('DockStore resolves decorated audio/actions cleanly and skips PipeWire bleed on silent decorated entries', async () => {
	const store = new mod.DockStore();
	const decorCalls = [];
	const audioCalls = [];

	const unsub = mod.registerWindowDecorator({
		id: 'test-dock-decorator',
		decorate(win) {
			if (win.id === 10 || (win.appId === 'helium' && String(win.title).includes('YouTube'))) {
				return {
					audio: {
						owned: true,
						audible: true,
						muted: false,
						label: 'Tab',
						toggleMute: () => {
							decorCalls.push([101, 'mute_toggle']);
						}
					}
				};
			}
			if (win.id === 11 || win.id === 12 || win.appId === 'chrome-svelte.dev__-Default') {
				return {
					audio: {
						owned: true,
						audible: false,
						muted: false,
						label: 'Tab'
					}
				};
			}
			return null;
		}
	});

	const mockAudio = {
		streams: [
			{ id: 1, name: 'Helium', appId: 'helium', muted: false, active: true },
			{ id: 2, name: 'Spotify', appId: 'spotify', muted: false, active: true }
		],
		async toggleStreamMute(id) {
			audioCalls.push(id);
		}
	};

	const mockCtx = {
		id: 'dock',
		config: {},
		useOptional(key) {
			if (key === 'audio') return mockAudio;
			return undefined;
		},
		on() {
			return () => {};
		}
	};

	const compositor = {
		windows: [],
		workspaces: [],
		outputs: [],
		focusedOutput: null,
		focusedWindow: null
	};

	store.configure({}, mockCtx, compositor, null, null, mockAudio);
	try {
		const heliumEntry = {
			key: 'helium',
			appId: 'helium',
			desktopId: 'helium.desktop',
			name: 'Helium',
			iconName: 'helium',
			gicon: null,
			pinned: true,
			windows: [
				{
					id: 10,
					title: 'Live Stream - YouTube - Helium',
					appId: 'helium',
					workspaceId: 1,
					output: 'eDP-1',
					focused: false,
					floating: false,
					fullscreen: false,
					urgent: false
				},
				{
					id: 11,
					title: 'Svelte Docs - Helium',
					appId: 'helium',
					workspaceId: 1,
					output: 'eDP-1',
					focused: true,
					floating: false,
					fullscreen: false,
					urgent: false
				}
			],
			runningCount: 2,
			indicatorDots: 2,
			focused: true,
			urgent: false,
			badgeCount: 0,
			progress: null,
			actions: []
		};

		// Audible window in entry wins for audio badge & mute click
		const heliumAudio = store.resolveEntryAudioState(heliumEntry);
		assert.equal(heliumAudio?.source, 'decorator');
		assert.equal(heliumAudio?.label, 'Tab');
		await store.toggleEntryAudioMute(heliumEntry);
		assert.deepEqual(decorCalls, [[101, 'mute_toggle']]);
		assert.deepEqual(audioCalls, []);

		// Silent entry owned by decorator must NOT inherit generic Helium PipeWire stream
		const silentPwaEntry = {
			...heliumEntry,
			key: 'chrome-svelte.dev__-default',
			appId: 'chrome-svelte.dev__-Default',
			desktopId: null,
			windows: [
				{
					id: 12,
					title: 'Svelte Docs',
					appId: 'chrome-svelte.dev__-Default',
					workspaceId: 1,
					output: 'eDP-1',
					focused: true,
					floating: false,
					fullscreen: false,
					urgent: false
				}
			],
			runningCount: 1
		};
		assert.equal(store.resolveEntryAudioState(silentPwaEntry), null);

		// Undecorated native entry (Spotify) uses PipeWire audio stream
		const spotifyEntry = {
			...heliumEntry,
			key: 'spotify',
			appId: 'spotify',
			desktopId: 'spotify.desktop',
			name: 'Spotify',
			windows: [
				{
					id: 13,
					title: 'Spotify',
					appId: 'spotify',
					workspaceId: 1,
					output: 'eDP-1',
					focused: false,
					floating: false,
					fullscreen: false,
					urgent: false
				}
			],
			runningCount: 1
		};
		assert.equal(store.resolveEntryAudioState(spotifyEntry)?.source, 'audio');
		await store.toggleEntryAudioMute(spotifyEntry);
		assert.deepEqual(audioCalls, [2]);
	} finally {
		unsub();
		store.teardown();
	}
});

test('formatContainerChromeName and parseTabBarConfig encode all 4 chrome modes without title smuggling', async () => {
	const mod = await loadTestBundle();

	assert.equal(
		mod.formatContainerChromeName({
			target: { columnId: 42 },
			anchor: ['top', 'left', 'right'],
			margin: 0,
			exclusive: 32,
			mergeFrame: true,
			zOrder: 0
		}),
		'container-chrome:col:42:13:0:0:0:0:32:1:0'
	);

	assert.equal(
		mod.formatContainerChromeName({
			target: { windowId: 99 },
			anchor: ['bottom', 'right'],
			margin: { right: 8, bottom: 10 },
			exclusive: 0,
			mergeFrame: false,
			zOrder: 15
		}),
		'container-chrome:win:99:10:0:8:10:0:0:0:15'
	);

	// Clamping invariants
	assert.equal(
		mod.formatContainerChromeName({
			target: { columnId: 7 },
			anchor: ['left', 'top', 'bottom'],
			margin: 9999,
			exclusive: 9999,
			mergeFrame: false,
			zOrder: -5000
		}),
		'container-chrome:col:7:7:512:512:512:512:512:0:-1000'
	);

	const docked = mod.parseTabBarConfig(undefined);
	assert.equal(docked.mode, 'docked');
	assert.equal(docked.edge, 'top');
	assert.equal(docked.railSide, 'left');
	assert.equal(docked.railWidth, 44);

	const rail = mod.parseTabBarConfig({ mode: 'rail', railSide: 'right', railWidth: 160, gap: 4 });
	assert.equal(rail.mode, 'rail');
	assert.equal(rail.railSide, 'right');
	assert.equal(rail.railWidth, 160);
	assert.equal(rail.gap, 4);

	const pill = mod.parseTabBarConfig({ mode: 'pill', edge: 'bottom' });
	assert.equal(pill.mode, 'pill');
	assert.equal(pill.edge, 'bottom');

	const corner = mod.parseTabBarConfig({ mode: 'corner' });
	assert.equal(corner.mode, 'corner');
});

test('floating-chrome and tablet-handle filter popups/modals cleanly and resolve adjacent workspaces', async () => {
	const mod = await loadTestBundle();

	const fc = mod.parseFloatingChromeConfig(undefined);
	assert.equal(fc.enabled, true);
	assert.equal(fc.showControls, true);
	assert.equal(fc.showResizeGrip, true);
	assert.equal(fc.autoHide, true);

	assert.equal(mod.isEligibleFloatingWindow({ id: 10, floating: true }), true);
	assert.equal(mod.isEligibleFloatingWindow({ id: 11, floating: false }), false);
	assert.equal(mod.isEligibleFloatingWindow({ id: 12, floating: true, fullscreen: true }), false);
	assert.equal(mod.isEligibleFloatingWindow({ id: 13, floating: true, minimized: true }), false);
	assert.equal(mod.isEligibleFloatingWindow({ id: 14, floating: true, isPopupLike: true }), false);
	assert.equal(mod.isEligibleFloatingWindow({ id: 15, floating: true, isModal: true }), false);
	assert.equal(mod.isEligibleFloatingWindow({ id: 16, floating: true, parentId: 10 }), false);

	const th = mod.parseTabletHandleConfig(undefined);
	assert.equal(th.visibility, 'tablet');
	assert.equal(th.position, 'top');
	const activeWs = new Set([2]);
	assert.equal(mod.isEligibleTabletHandleWindow({ id: 20, workspaceId: 2, floating: false }, th, activeWs), true);
	assert.equal(mod.isEligibleTabletHandleWindow({ id: 21, workspaceId: 1, floating: false }, th, activeWs), false);
	assert.equal(mod.isEligibleTabletHandleWindow({ id: 22, workspaceId: 1, floating: true, sticky: true }, th, activeWs), true);
	assert.equal(mod.isEligibleTabletHandleWindow({ id: 23, workspaceId: 2, parentId: 20 }, th, activeWs), false);

	const wss = [
		{ id: 101, idx: 1, output: 'eDP-1' },
		{ id: 102, idx: 2, output: 'eDP-1' },
		{ id: 103, idx: 3, output: 'eDP-1' }
	];
	assert.equal(mod.findAdjacentWorkspaceId(wss, { id: 20, workspaceId: 102, output: 'eDP-1' }, -1), 101);
	assert.equal(mod.findAdjacentWorkspaceId(wss, { id: 20, workspaceId: 102, output: 'eDP-1' }, 1), 103);
	assert.equal(mod.findAdjacentWorkspaceId(wss, { id: 20, workspaceId: 101, output: 'eDP-1' }, -1), null);
});
