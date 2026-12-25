import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'mock-shell-internals',
				setup(build) {
					build.onResolve({ filter: /^#ui\/lib\/(math-eval|emoji-data)(\.ts)?$/ }, (args) => {
						const sub = args.path.replace(/^#ui\//, '').replace(/(\.ts)?$/, '.ts');
						return { path: path.join(root, 'src', 'ui', sub) };
					});
					build.onResolve({ filter: /^#(gtk|host|ui|modules)/ }, (args) => ({
						path: args.path,
						namespace: 'shell-mock'
					}));
					build.onLoad({ filter: /.*/, namespace: 'shell-mock' }, () => ({
						contents: `
							export const getGI = () => null;
							export const isGjsEnvironment = () => false;
							export const execAsync = async () => '';
							export const copyToClipboard = async () => {};
							export const getDbusConnection = () => null;
							export const buildInterfaceXml = () => '<node/>';
							export const packVariant = (_s, v) => v;
							export const unpackVariant = (v) => v;
							export const callDbusMethod = async () => null;
							export const getDbusProperty = async () => null;
							export const setDbusProperty = async () => {};
							export const getAllDbusProperties = async () => ({});
							export const watchDbusName = () => () => {};
							export const watchObjectManager = () => () => {};
							export const createDbusProxy = () => ({});
							export const exportDbusService = () => ({ emitSignal() {}, notifyPropertiesChanged() {}, unexport() {} });
							export const announce = () => {};
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export const getApp = () => null;
							export const getMonitors = () => [];
							export const isReducedMotion = () => false;
							export class MonitorQuery {}
							export const readClipboardText = async () => null;
							export const watchClipboard = () => () => {};
							export const getCacheDir = () => '/tmp';
							export const getConfigDir = () => '/tmp';
							export const getDataDir = () => '/tmp';
							export const getStateDir = () => '/tmp';
							export const getHomeDir = () => '/tmp';
							export const readTextFileSync = () => null;
							export const launchDesktopApp = () => false;
							export const openUriInAppScope = () => false;
							export const spawnInAppScope = () => false;
							export const createSchemaStore = (_id, def = {}) => ({ load: () => def, save() {} });
							export class JsonStore {}
							export class KeyringStore {}
							export const writeJsonAtomicAsync = async () => {};
							export const createShellStore = (_file, def = {}) => ({
								load: () => def,
								save: () => {},
								saveSync: () => {}
							});
						`,
						loader: 'js'
					}));
				}
			}
		]
	});
	const code = out.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('1. Universal View IR flattens ActionPanel & formats shortcuts', async () => {
	const ir = await loadTsModule('src/modules/launcher/ir.ts');
	const panel = {
		title: 'Item Actions',
		items: [
			{ kind: 'action', id: 'a1', title: 'Open' },
			{
				kind: 'section',
				id: 's1',
				title: 'Clipboard',
				items: [
					{ kind: 'action', id: 'a2', title: 'Copy', shortcut: { modifiers: ['ctrl'], key: 'c' } },
					{ kind: 'submenu', id: 'sub1', title: 'More', items: [] }
				]
			}
		]
	};
	const flat = ir.flattenActionPanel(panel);
	assert.equal(flat.length, 2);
	assert.equal(flat[0].id, 'a1');
	assert.equal(flat[1].id, 'a2');
	assert.equal(ir.formatShortcutLabel({ modifiers: ['ctrl', 'shift'], key: 'return' }), 'Ctrl+Shift+↵');
});

test('2. Raycast & Vicinae Icon/Color resolver handles enums, files, URLs, emoji', async () => {
	const icons = await loadTsModule('src/modules/launcher/icons.ts');
	assert.deepEqual(icons.resolveIRIcon('MagnifyingGlass'), {
		kind: 'material',
		value: 'search',
		mask: 'none',
		tintColor: undefined
	});
	assert.equal(icons.resolveIRIcon('https://example.com/a.png').kind, 'url');
	assert.equal(icons.resolveIRIcon('/usr/share/pixmaps/test.png').kind, 'file');
	assert.equal(icons.resolveIRIcon('🔥').kind, 'emoji');
	assert.equal(
		icons.resolveIRIcon({ source: 'icon.png', mask: 'circle', tintColor: 'blue' }, { assetDir: '/ext/assets' }).value,
		'/ext/assets/icon.png'
	);
	assert.equal(icons.resolveIRColor('green'), '#22c55e');

	assert.deepEqual(
		icons.resolveIRIcon('steam_icon_2767030', {
			hasThemeIcon: (n) => n === 'steam_icon_2767030'
		}),
		{
			kind: 'theme',
			value: 'steam_icon_2767030',
			mask: 'none',
			tintColor: undefined
		}
	);
	assert.equal(icons.resolveIRIcon('steam_icon_2767030').kind, 'theme');
	assert.equal(
		icons.resolveIRIcon('custom_app_icon', {
			hasThemeIcon: (n) => n === 'custom_app_icon'
		}).kind,
		'theme'
	);
	assert.deepEqual(
		icons.resolveIRIcon('content_paste', { hasThemeIcon: () => false }),
		{
			kind: 'material',
			value: 'content_paste',
			mask: 'none',
			tintColor: undefined
		}
	);
});

test('3. Markdown parser produces safe Pango blocks with XML escaping', async () => {
	const md = await loadTsModule('src/modules/launcher/markdown.ts');
	const blocks = md.parseMarkdownBlocks(
		'# Hello <script>\n\nThis is **bold** and `a < b` with [link](https://example.com).\n\n```js\nconst x = 1;\n```\n\n- item 1\n- item 2'
	);
	assert.equal(blocks[0].kind, 'heading');
	assert.equal(blocks[0].level, 1);
	assert.ok(blocks[0].pango.includes('&lt;script&gt;'));
	assert.equal(blocks[1].kind, 'paragraph');
	assert.ok(blocks[1].pango.includes('<b>bold</b>'));
	assert.ok(blocks[1].pango.includes('<tt>a &lt; b</tt>'));
	assert.ok(blocks[1].pango.includes('<a href="https://example.com">link</a>'));
	assert.equal(blocks[2].kind, 'code');
	assert.equal(blocks[2].lang, 'js');
	assert.equal(blocks[3].kind, 'list');
	assert.equal(blocks[3].items.length, 2);
});

test('4. JSONC parser strips comments & trailing commas while preserving URLs', async () => {
	const compat = await loadTsModule('src/modules/launcher/vicinae-compat.ts');
	const parsed = compat.parseJsonc(`
		// Leading comment
		{
			"url": "https://vicinae.com/schemas/config.json", /* inline comment */
			"favorites": ["@nasser/web:search",],
		}
	`);
	assert.equal(parsed.url, 'https://vicinae.com/schemas/config.json');
	assert.deepEqual(parsed.favorites, ['@nasser/web:search']);
});

test('5. Raycast Script Command & Rofi Modi parsers decode metadata cleanly', async () => {
	const sc = await loadTsModule('src/modules/launcher/providers/script-commands.ts');
	const meta = sc.parseScriptCommandMetadata(
		'/home/user/scripts/ping.sh',
		`#!/usr/bin/env bash
# @raycast.schemaVersion 1
# @raycast.title Ping Host
# @raycast.mode fullOutput
# @raycast.packageName Network
# @raycast.argument1 { "type": "text", "placeholder": "Hostname" }
ping -c 1 "$1"
`
	);
	assert.equal(meta.title, 'Ping Host');
	assert.equal(meta.mode, 'fullOutput');
	assert.equal(meta.packageName, 'Network');
	assert.equal(meta.arguments.length, 1);
	assert.equal(meta.arguments[0].placeholder, 'Hostname');

	const rofi = await loadTsModule('src/modules/launcher/providers/rofi-modi.ts');
	const parsed = rofi.parseRofiScriptOutput(
		'\x00prompt\x1fBookmarks\n\x00data\x1fstate-1\nGitHub\x00icon\x1fweb-browser\x1finfo\x1fhttps://github.com\nHeader\x00nonselectable\x1ftrue\n'
	);
	assert.equal(parsed.prompt, 'Bookmarks');
	assert.equal(parsed.data, 'state-1');
	assert.equal(parsed.items.length, 2);
	assert.equal(parsed.items[0].icon, 'web-browser');
	assert.equal(parsed.items[0].info, 'https://github.com');
	assert.equal(parsed.items[1].nonselectable, true);
});

test('5b. External Vicinae extensions (clipboard, files, store) load and render via extension-host', async () => {
	const hostPath = path.join(root, 'src', 'modules', 'launcher', 'runtime', 'extension-host.mjs');
	const userExtRoot = path.join(os.homedir(), '.config', 'shell', 'launcher', 'extensions');
	const hasUserExts = await fs
		.access(path.join(userExtRoot, 'clipboard', 'history.js'))
		.then(() => fs.access(path.join(userExtRoot, 'files', 'search.js')))
		.then(() => true)
		.catch(() => false);

	let tmpExtRoot = null;
	const extRoot = hasUserExts
		? userExtRoot
		: (tmpExtRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ext-5b-')));

	if (tmpExtRoot) {
		const clipDir = path.join(tmpExtRoot, 'clipboard');
		const filesDir = path.join(tmpExtRoot, 'files');
		await fs.mkdir(clipDir, { recursive: true });
		await fs.mkdir(filesDir, { recursive: true });
		await fs.writeFile(
			path.join(clipDir, 'package.json'),
			JSON.stringify({ name: 'clipboard', title: 'Clipboard', commands: [{ name: 'history', title: 'History', mode: 'view' }] })
		);
		await fs.writeFile(
			path.join(clipDir, 'history.js'),
			`
const React = require('react');
const { List, Clipboard } = require('@raycast/api');
module.exports.default = function History() {
	const [entries, setEntries] = React.useState([]);
	React.useEffect(() => {
		Clipboard.readHistory().then((res) => setEntries(Array.isArray(res) ? res : (res?.entries ?? [])));
	}, []);
	return React.createElement(
		List,
		{ navigationTitle: 'Clipboard History' },
		entries.map((e) => React.createElement(List.Item, { key: e.id, id: e.id, title: e.text }))
	);
};
`
		);
		await fs.writeFile(
			path.join(filesDir, 'package.json'),
			JSON.stringify({ name: 'files', title: 'Files', commands: [{ name: 'search', title: 'Search', mode: 'view' }] })
		);
		await fs.writeFile(
			path.join(filesDir, 'search.js'),
			`
const React = require('react');
const { List } = require('@raycast/api');
module.exports.default = function SearchFiles() {
	return React.createElement(List, { navigationTitle: 'Search Files' });
};
`
		);
	}

	const proc = spawn('node', [hostPath], { stdio: ['pipe', 'pipe', 'pipe'] });
	const rendered = new Map();
	try {
		await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('External extensions test timed out')), 5000);
			let buf = '';
			proc.stdout.on('data', (chunk) => {
				buf += chunk.toString();
				const lines = buf.split('\n');
				buf = lines.pop() || '';
				for (const line of lines) {
					if (!line.trim()) continue;
					const msg = JSON.parse(line);
					if (msg.type === 'ready') {
						proc.stdin.write(
							JSON.stringify({
								type: 'run',
								sessionId: 'clip-1',
								extensionId: 'clipboard',
								extensionName: 'clipboard',
								extensionDir: path.join(extRoot, 'clipboard'),
								commandFile: path.join(extRoot, 'clipboard', 'history.js'),
								commandName: 'history',
								mode: 'view'
							}) + '\n'
						);
						proc.stdin.write(
							JSON.stringify({
								type: 'run',
								sessionId: 'files-1',
								extensionId: 'files',
								extensionName: 'files',
								extensionDir: path.join(extRoot, 'files'),
								commandFile: path.join(extRoot, 'files', 'search.js'),
								commandName: 'search',
								mode: 'view'
							}) + '\n'
						);
					} else if (msg.type === 'rpc' && msg.method === 'clipboardReadHistory') {
						proc.stdin.write(
							JSON.stringify({
								type: 'rpcReply',
								id: msg.id,
								result: { entries: [{ id: '1', text: 'hello world', timestamp: Date.now() }] }
							}) + '\n'
						);
					} else if (msg.type === 'render') {
						rendered.set(msg.sessionId, msg.view);
						if (
							rendered.get('clip-1')?.sections?.[0]?.items?.length === 1 &&
							rendered.has('files-1')
						) {
							clearTimeout(timer);
							proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n');
							resolve();
						}
					}
				}
			});
			proc.on('error', (err) => {
				clearTimeout(timer);
				reject(err);
			});
		});

		assert.equal(rendered.get('clip-1').type, 'list');
		assert.equal(rendered.get('clip-1').navigationTitle, 'Clipboard History');
		assert.equal(rendered.get('clip-1').sections[0].items[0].title, 'hello world');
		assert.equal(rendered.get('files-1').type, 'list');
		assert.equal(rendered.get('files-1').navigationTitle, 'Search Files');
	} finally {
		try {
			proc.stdin.end();
		} catch {
			// ignore
		}
		try {
			proc.kill('SIGKILL');
		} catch {
			// ignore
		}
		if (tmpExtRoot) {
			await fs.rm(tmpExtRoot, { recursive: true, force: true });
		}
	}
});

test('6. Node.js Raycast/Vicinae extension host renders React List + Detail + Action.Push over NDJSON', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-ext-test-'));
	try {
		await fs.writeFile(
			path.join(tmpDir, 'package.json'),
			JSON.stringify({
				name: 'fixture-ext',
				title: 'Fixture',
				commands: [{ name: 'cmd', title: 'Cmd', mode: 'view' }],
				preferences: [{ name: 'greeting', type: 'textfield', default: 'Hello' }]
			})
		);
		await fs.writeFile(
			path.join(tmpDir, 'cmd.js'),
			`
const React = require('react');
const { List, Detail, ActionPanel, Action, Icon, getPreferenceValues } = require('@raycast/api');

module.exports.default = function Command() {
	const prefs = getPreferenceValues();
	const [count, setCount] = React.useState(0);
	return React.createElement(
		List,
		{ navigationTitle: prefs.greeting + ' #' + count, isShowingDetail: true },
		React.createElement(List.Item, {
			id: 'row-1',
			title: 'Increment',
			icon: Icon.Bolt,
			detail: React.createElement(List.Item.Detail, { markdown: 'Count: **' + count + '**' }),
			actions: React.createElement(
				ActionPanel,
				null,
				React.createElement(Action, { title: 'Bump', onAction: () => setCount((c) => c + 1) }),
				React.createElement(Action.Push, {
					title: 'Open Detail',
					target: React.createElement(Detail, { markdown: '# Pushed Detail' })
				})
			)
		})
	);
};
`
		);

		const hostPath = path.join(root, 'src', 'modules', 'launcher', 'runtime', 'extension-host.mjs');
		const proc = spawn('node', [hostPath], { stdio: ['pipe', 'pipe', 'pipe'] });

		const renders = [];
		try {
			await new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('Extension host test timed out')), 5000);
				let buf = '';
				proc.stdout.on('data', (chunk) => {
					buf += chunk.toString();
					const lines = buf.split('\n');
					buf = lines.pop() || '';
					for (const line of lines) {
						if (!line.trim()) continue;
						const msg = JSON.parse(line);
						if (msg.type === 'ready') {
							proc.stdin.write(
								JSON.stringify({
									type: 'run',
									sessionId: 'test-1',
									extensionId: 'fixture-ext',
									extensionName: 'fixture-ext',
									extensionDir: tmpDir,
									commandFile: path.join(tmpDir, 'cmd.js'),
									commandName: 'cmd',
									mode: 'view'
								}) + '\n'
							);
						} else if (msg.type === 'render') {
							renders.push(msg.view);
							if (renders.length === 1) {
								const bumpId = msg.view.sections[0].items[0].actions.items[0].handlerId;
								proc.stdin.write(
									JSON.stringify({ type: 'event', sessionId: 'test-1', handlerId: bumpId, args: [] }) +
										'\n'
								);
							} else if (renders.length === 2) {
								const pushId = msg.view.sections[0].items[0].actions.items[1].handlerId;
								proc.stdin.write(
									JSON.stringify({ type: 'event', sessionId: 'test-1', handlerId: pushId, args: [] }) +
										'\n'
								);
							} else if (renders.length === 3) {
								clearTimeout(timer);
								proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n');
								resolve();
							}
						}
					}
				});
				proc.on('error', (err) => {
					clearTimeout(timer);
					reject(err);
				});
			});
		} finally {
			try {
				proc.stdin.end();
			} catch {
				// ignore
			}
			try {
				proc.kill('SIGKILL');
			} catch {
				// ignore
			}
		}

		assert.equal(renders[0].type, 'list');
		assert.equal(renders[0].navigationTitle, 'Hello #0');
		assert.equal(renders[0].isShowingDetail, true);
		assert.equal(renders[1].navigationTitle, 'Hello #1');
		assert.equal(renders[1].sections[0].items[0].detail.markdown, 'Count: **1**');
		assert.equal(renders[2].type, 'detail');
		assert.equal(renders[2].markdown, '# Pushed Detail');
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('7. Launcher quick-filter prefixes narrow providers and strip the prefix from query text', async () => {
	const mod = await loadTsModule('src/modules/launcher/unified.svelte.ts');
	const seen = [];
	const mockCtx = { emit: () => {}, useOptional: () => null };
	const svc = mod.createUnifiedLauncher({ ...mockCtx, config: { enableGnomeSearch: false } });
	await svc.start();
	try {
		const unsub = svc.registerProvider({
			id: 'prefix-fixture',
			name: 'Prefix Fixture',
			categories: ['extension'],
			priority: 100,
			search(text, category) {
				seen.push({ text, category });
				return [
					{
						id: 'prefix-fixture:one',
						provider: 'prefix-fixture',
						title: 'Prefix Hit',
						score: 700,
						category: 'extension',
						activate() {}
					}
				];
			}
		});
		const results = await svc.query('ext:gif');
		assert.ok(results.some((r) => r.id === 'prefix-fixture:one'));
		assert.deepEqual(seen.at(-1), { text: 'gif', category: 'extension' });

		seen.length = 0;
		await svc.query('cb:hello');
		assert.ok(seen.every((entry) => entry.category === 'clipboard'));
		assert.ok(seen.every((entry) => entry.text === 'hello'));
		unsub();
	} finally {
		svc.stop();
	}
});

test('7b. Launcher typo tolerance, pinned/recent results, and extension log viewer', async () => {
	const mod = await loadTsModule('src/modules/launcher/unified.svelte.ts');
	assert.ok(mod.fuzzyScore('fooz', 'Foot') > 0, 'expected 1-typo fallback match');
	const mockCtx = {
		emit: () => {},
		useOptional: () => null,
		worker: {
			running: true,
			call: async (_moduleId, method) => {
				if (method === 'extGetLogs') return ['[info] test log line'];
				return null;
			}
		}
	};
	const svc = mod.createUnifiedLauncher({ ...mockCtx, config: { enableGnomeSearch: false } });
	await svc.start();
	try {
		const unsub = svc.registerProvider({
			id: 'pin-fixture',
			name: 'Pin Fixture',
			categories: ['app'],
			priority: 100,
			search: () => [
				{
					id: 'app:pin-fixture',
					provider: 'pin-fixture',
					title: 'Pinned App',
					score: 900,
					category: 'app',
					activate() {}
				}
			]
		});
		await svc.query('pinned');
		assert.ok(svc.getRecentResults().some((r) => r.id === 'app:pin-fixture'));
		assert.equal(svc.togglePin('app:pin-fixture'), true);
		assert.equal(svc.isPinned('app:pin-fixture'), true);
		assert.ok(svc.getPinnedItems().some((r) => r.id === 'app:pin-fixture'));
		assert.equal(svc.togglePin('app:pin-fixture'), false);

		const logRes = await svc.query('extension host logs', 'action');
		const logsItem = logRes.find((r) => r.id === 'action:extension-logs');
		assert.ok(logsItem, 'expected Extension Host Logs shell action');
		assert.equal(typeof logsItem.openView, 'function');
		const view = await logsItem.openView();
		assert.equal(view.type, 'detail');
		assert.match(view.markdown, /test log line/);
		unsub();
	} finally {
		svc.stop();
	}
});

test('8. Launcher calc handles CSS px/rem/em and Unix epoch/date conversions', async () => {
	const mod = await loadTsModule('src/modules/launcher/unified.svelte.ts');
	assert.equal(mod.evaluateMathOrUnit('24px to rem')?.result, '1.5 rem');
	assert.equal(mod.evaluateMathOrUnit('2rem to px')?.result, '32 px');
	assert.equal(mod.evaluateMathOrUnit('1.5em to px')?.result, '24 px');

	const nowEval = mod.evaluateMathOrUnit('unix now');
	assert.ok(nowEval && /^\d{10}$/.test(nowEval.result));

	const tsEval = mod.evaluateMathOrUnit('1733100000 to date');
	assert.equal(tsEval?.result, new Date(1733100000 * 1000).toISOString());

	const tsPrefixEval = mod.evaluateMathOrUnit('epoch 1733100000');
	assert.equal(tsPrefixEval?.result, new Date(1733100000 * 1000).toISOString());
});

test('9. Launcher power-user providers expose ws: jump, w: actions, clipboard actions, and full command palette', async () => {
	const mod = await loadTsModule('src/modules/launcher/unified.svelte.ts');
	const emitted = [];
	const calls = [];
	const mockCtx = {
		emit: (topic, payload) => emitted.push({ topic, payload }),
		useOptional: (cap) => {
			if (cap === 'compositor') {
				return {
					workspaces: [
						{ id: 10, idx: 1, name: 'code', output: 'eDP-1', focused: true, active: true },
						{ id: 11, idx: 2, name: 'dock', output: 'eDP-1', focused: false, active: false }
					],
					windows: [
						{
							id: 42,
							title: 'Shell Terminal',
							appId: 'foot',
							workspaceId: 10,
							output: 'eDP-1',
							focused: true,
							floating: false,
							fullscreen: false,
							urgent: false
						}
					],
					focusWorkspace: async (ref) => calls.push(['focusWorkspace', ref]),
					focusWindow: async (id) => calls.push(['focusWindow', id]),
					toggleWindowFloating: async (id) => calls.push(['toggleFloat', id]),
					toggleWindowFullscreen: async (id) => calls.push(['toggleFs', id]),
					closeWindow: async (id) => calls.push(['closeWindow', id])
				};
			}
			if (cap === 'clipboard') {
				return {
					id: 'clipboard',
					entries: [
						{
							id: 'c1',
							kind: 'text',
							mime: 'text/plain',
							preview: 'hello world',
							text: 'hello world full',
							size: 16,
							timestamp: Date.now(),
							pinned: false
						}
					],
					select: async (id) => calls.push(['clipSelect', id]),
					togglePin: async (id) => calls.push(['clipPin', id]),
					remove: async (id) => calls.push(['clipRemove', id]),
					wipe: async () => {}
				};
			}
			return null;
		}
	};

	const svc = mod.createUnifiedLauncher({ ...mockCtx, config: { enableGnomeSearch: false } });
	await svc.start();
	try {
		// Workspace jump via `ws:` prefix
		const wsRes = await svc.query('ws:dock');
		assert.equal(wsRes[0]?.id, 'ws:11');
		await wsRes[0].activate();
		assert.deepEqual(calls[0], ['focusWorkspace', 'dock']);

		// Open windows via `w:` prefix with workspace subtitle and secondary actions
		const winRes = await svc.query('w:foot');
		assert.equal(winRes[0]?.id, 'win:42');
		assert.ok(winRes[0]?.subtitle?.includes('code'));
		assert.equal(winRes[0]?.actions?.length, 3);
		await winRes[0].actions[0].activate();
		assert.deepEqual(calls[1], ['toggleFloat', 42]);

		// Clipboard entry exposes raw copyValue + Pin/Delete actions
		const clipRes = await svc.query('cb:hello');
		assert.equal(clipRes[0]?.id, 'clip:c1');
		assert.equal(clipRes[0]?.copyValue, 'hello world full');
		assert.equal(clipRes[0]?.actions?.length, 2);
		await clipRes[0].actions[0].activate();
		assert.deepEqual(calls[2], ['clipPin', 'c1']);

		// Expanded shell command palette emits exact host/module events
		const settingsRes = await svc.query('Shell Settings', 'action');
		const settingsItem = settingsRes.find((r) => r.id === 'action:settings');
		assert.ok(settingsItem, 'expected Shell Settings action');
		await settingsItem.activate();
		assert.equal(emitted[0]?.topic, 'host:settings-open');
	} finally {
		svc.stop();
	}
});

function spawnExtensionHostForTest(homeDir) {
	const hostPath = path.join(root, 'src', 'modules', 'launcher', 'runtime', 'extension-host.mjs');
	const proc = spawn('node', [hostPath], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, HOME: homeDir }
	});
	const listeners = new Set();
	let buf = '';
	proc.stdout.on('data', (chunk) => {
		buf += chunk.toString();
		const lines = buf.split('\n');
		buf = lines.pop() || '';
		for (const line of lines) {
			if (!line.trim()) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			for (const fn of [...listeners]) fn(msg);
		}
	});
	return {
		proc,
		onMessage(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		send(msg) {
			proc.stdin.write(JSON.stringify(msg) + '\n');
		},
		close() {
			try {
				proc.kill('SIGKILL');
			} catch {
				// ignore
			}
		}
	};
}

function waitForHostMessage(host, predicate, label = 'host message', timeoutMs = 6000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(new Error(`Timed out waiting for ${label}`));
		}, timeoutMs);
		const off = host.onMessage((msg) => {
			if (!predicate(msg)) return;
			clearTimeout(timer);
			off();
			resolve(msg);
		});
	});
}

test('10. Extension host supports Form validation, Dropdown storeValue, WindowManagement actions, and metadata', async () => {
	const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-ext-host-home-'));
	const extDir = path.join(homeDir, 'fixture-ext');
	await fs.mkdir(extDir, { recursive: true });
	await fs.writeFile(
		path.join(extDir, 'package.json'),
		JSON.stringify({
			name: 'fixture-ext',
			title: 'Fixture',
			commands: [
				{ name: 'cmd', title: 'Command', mode: 'view' },
				{ name: 'form', title: 'Form', mode: 'view' },
				{ name: 'win', title: 'Windows', mode: 'view' }
			]
		})
	);
	await fs.writeFile(
		path.join(extDir, 'cmd.js'),
		`
const React = require('react');
const { List, ActionPanel, Action, Icon, Toast, showToast } = require('@raycast/api');
module.exports.default = function Command() {
	const [suffix, setSuffix] = React.useState('');
	return React.createElement(
		List,
		{
			navigationTitle: 'Metadata & Actions',
			searchBarAccessory: React.createElement(
				List.Dropdown,
				{ id: 'sort', storeValue: true, defaultValue: 'a', tooltip: 'Sort' },
				React.createElement(List.Dropdown.Item, { title: 'Alpha', value: 'a' }),
				React.createElement(List.Dropdown.Item, { title: 'Beta', value: 'b' })
			)
		},
		React.createElement(List.Item, {
			id: 'item-1',
			title: 'Item One' + suffix,
			subtitle: { value: 'Colored subtitle', color: 'orange' },
			accessories: [
				{ tag: { value: 'Tag', color: 'green' } },
				{ text: { value: 'Info', color: 'blue' }, tooltip: 'Info tip' },
				{ date: new Date('2026-01-02T00:00:00Z') }
			],
			detail: React.createElement(
				List.Item.Detail,
				{
					markdown: 'Hello',
					metadata: React.createElement(
						List.Item.Detail.Metadata,
						null,
						React.createElement(List.Item.Detail.Metadata.Label, { title: 'Status', text: { value: 'Ready', color: 'green' } }),
						React.createElement(List.Item.Detail.Metadata.Link, { title: 'Docs', text: 'Open', target: 'https://example.com' }),
						React.createElement(
							List.Item.Detail.Metadata.TagList,
							{ title: 'Tags' },
							React.createElement(List.Item.Detail.Metadata.TagList.Item, { text: 'one', color: 'blue' })
						)
					)
				}
			),
			actions: React.createElement(
				ActionPanel,
				null,
				React.createElement(Action.CopyToClipboard, { title: 'Copy', content: 'copied-text' }),
				React.createElement(Action.OpenInBrowser, { title: 'Open', url: 'https://example.com' }),
				React.createElement(Action.ShowInFinder, { title: 'Show', path: '/tmp/example.txt' }),
				React.createElement(Action.ToggleQuickLook, { title: 'Preview', path: '/tmp/example.txt' }),
				React.createElement(Action, {
					title: 'Toast',
					onAction: () => {
						showToast({
							style: Toast.Style.Success,
							title: 'Toast',
							primaryAction: { title: 'Undo', onAction: () => setSuffix(' undone') }
						});
					}
				})
			)
		})
	);
};
`
	);
	await fs.writeFile(
		path.join(extDir, 'form.js'),
		`
const React = require('react');
const { List, Form, ActionPanel, Action, Icon } = require('@raycast/api');
module.exports.default = function FormCommand() {
	const [submitted, setSubmitted] = React.useState('');
	if (submitted) {
		return React.createElement(List, { navigationTitle: 'Done' }, React.createElement(List.Item, { title: 'Submitted:' + submitted }));
	}
	return React.createElement(
		Form,
		{
			navigationTitle: 'Fixture Form',
			actions: React.createElement(
				ActionPanel,
				null,
				React.createElement(Action.SubmitForm, {
					title: 'Save',
					onSubmit: (values) => setSubmitted(String(values.name || ''))
				})
			)
		},
		React.createElement(Form.TextField, {
			id: 'name',
			title: 'Name',
			value: '',
			accessory: React.createElement(Form.LinkAccessory, {
				target: 'https://docs.example.com',
				text: 'Docs'
			}),
			validate: async (value) => {
				await Promise.resolve();
				return !String(value || '').trim() ? 'Name is required' : undefined;
			}
		}),
		React.createElement(Form.LinkAccessory, {
			target: 'https://example.com/help',
			text: 'Help'
		}),
		React.createElement(Form.Checkbox, { id: 'enabled', title: 'Enabled', label: 'Enabled', value: true })
	);
};
`
	);
	await fs.writeFile(
		path.join(extDir, 'win.js'),
		`
const React = require('react');
const { List, WindowManagement } = require('@raycast/api');
module.exports.default = function WindowCommand() {
	const [info, setInfo] = React.useState('');
	React.useEffect(() => {
		(async () => {
			const screens = await WindowManagement.getScreens();
			const windows = await WindowManagement.getWindows();
			const bounds = await WindowManagement.getWindowBounds({ id: windows[0]?.id });
			await WindowManagement.focusWindow({ id: windows[0]?.id });
			await WindowManagement.closeWindow({ id: windows[0]?.id });
			await WindowManagement.moveToWorkspace({ id: windows[0]?.id }, { id: 7 });
			await WindowManagement.setWindowBounds({ id: windows[0]?.id }, { x: 10, y: 20, width: 800, height: 600 });
			setInfo(screens[0]?.id + ':' + windows[0]?.title + ':' + bounds?.width);
		})();
	}, []);
	return React.createElement(List, { navigationTitle: 'Windows' }, React.createElement(List.Item, { title: info || 'loading' }));
};
`
	);

	const host = spawnExtensionHostForTest(homeDir);
	const rpcActions = [];
	try {
		await waitForHostMessage(host, (msg) => msg.type === 'ready', 'host ready');

		// List dropdown storeValue + persistence across sessions.
		let ready = waitForHostMessage(host, (msg) => msg.type === 'render' && msg.sessionId === 'list-1', 'list render');
		host.send({
			type: 'run',
			sessionId: 'list-1',
			extensionId: 'fixture',
			extensionName: 'fixture',
			extensionDir: extDir,
			commandFile: path.join(extDir, 'cmd.js'),
			commandName: 'cmd',
			mode: 'view'
		});
		const list1 = (await ready).view;
		assert.equal(list1.type, 'list');
		assert.equal(list1.searchBarAccessory.storeValue, true);
		assert.equal(list1.searchBarAccessory.value, 'a');
		const dropdownHandler = list1.searchBarAccessory.handlerId;
		assert.ok(dropdownHandler);
		host.send({ type: 'event', sessionId: 'list-1', handlerId: dropdownHandler, args: ['b'] });
		await new Promise((r) => setTimeout(r, 80));
		const storageFile = path.join(homeDir, '.local', 'share', 'shell', 'launcher', 'storage', 'fixture.json');
		const storage = JSON.parse(await fs.readFile(storageFile, 'utf8'));
		assert.equal(storage['dropdown:cmd:sort'], 'b');

		ready = waitForHostMessage(host, (msg) => msg.type === 'render' && msg.sessionId === 'list-2', 'list2 render');
		host.send({
			type: 'run',
			sessionId: 'list-2',
			extensionId: 'fixture',
			extensionName: 'fixture',
			extensionDir: extDir,
			commandFile: path.join(extDir, 'cmd.js'),
			commandName: 'cmd',
			mode: 'view'
		});
		const list2 = (await ready).view;
		assert.equal(list2.searchBarAccessory.value, 'b');
		const item = list2.sections[0].items[0];
		assert.equal(item.detail.metadata[0].kind, 'label');
		assert.deepEqual(item.detail.metadata[0].text, { value: 'Ready', color: 'green' });
		assert.equal(item.detail.metadata[1].kind, 'link');
		assert.equal(item.detail.metadata[2].kind, 'tagList');
		assert.equal(item.subtitleColor, 'orange');
		assert.deepEqual(item.accessories[0].tag, { value: 'Tag', color: 'green' });
		assert.deepEqual(item.accessories[1].text, { value: 'Info', color: 'blue' });
		assert.equal(item.accessories[1].tooltip, 'Info tip');
		assert.ok(item.accessories[2].date);
		assert.equal(item.actions.items[0].actionType, 'copyToClipboard');
		assert.equal(item.actions.items[0].content, 'copied-text');
		assert.equal(item.actions.items[1].actionType, 'openInBrowser');
		assert.equal(item.actions.items[1].url, 'https://example.com');
		assert.equal(item.actions.items[2].actionType, 'showInFinder');
		assert.equal(item.actions.items[2].target, '/tmp/example.txt');
		assert.equal(item.actions.items[3].actionType, 'toggleQuickLook');
		assert.equal(item.actions.items[3].target, '/tmp/example.txt');

		// Toast primary action handlers are persistent across rerenders.
		const toastHandler = item.actions.items[4].handlerId;
		const toastPayload = waitForHostMessage(
			host,
			(msg) => msg.type === 'toast' && msg.toast?.title === 'Toast',
			'toast with primary action'
		);
		host.send({ type: 'event', sessionId: 'list-2', handlerId: toastHandler, args: [] });
		const toastMsg = await toastPayload;
		assert.equal(toastMsg.toast.primaryAction.title, 'Undo');
		assert.ok(toastMsg.toast.primaryAction.handlerId);
		const undoneRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'list-2' &&
				msg.view.sections?.[0]?.items?.[0]?.title === 'Item One undone',
			'toast action rerender'
		);
		host.send({
			type: 'event',
			sessionId: 'list-2',
			handlerId: toastMsg.toast.primaryAction.handlerId,
			args: []
		});
		await undoneRender;

		// Form validation + retry.
		ready = waitForHostMessage(host, (msg) => msg.type === 'render' && msg.sessionId === 'form-1', 'form render');
		host.send({
			type: 'run',
			sessionId: 'form-1',
			extensionId: 'fixture',
			extensionName: 'fixture',
			extensionDir: extDir,
			commandFile: path.join(extDir, 'form.js'),
			commandName: 'form',
			mode: 'view'
		});
		const form = (await ready).view;
		assert.equal(form.type, 'form');
		const nameField = form.fields.find((f) => f.id === 'name');
		assert.deepEqual(nameField.accessory, { target: 'https://docs.example.com', text: 'Docs' });
		const standaloneLink = form.fields.find((f) => f.kind === 'linkAccessory');
		assert.equal(standaloneLink.target, 'https://example.com/help');
		assert.equal(standaloneLink.text, 'Help');
		const submitId = form.actions.items[0].handlerId;
		assert.ok(submitId);
		const invalidRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'form-1' &&
				msg.view.type === 'form' &&
				Boolean(msg.view.fields.find((f) => f.id === 'name')?.error),
			'validation error render'
		);
		host.send({ type: 'event', sessionId: 'form-1', handlerId: submitId, args: [{ name: '' }] });
		const invalidForm = (await invalidRender).view;
		assert.equal(invalidForm.fields.find((f) => f.id === 'name').error, 'Name is required');
		const submitIdAfterValidation = invalidForm.actions.items[0].handlerId;
		assert.ok(submitIdAfterValidation);

		const validRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'form-1' &&
				msg.view.type === 'list' &&
				msg.view.sections?.[0]?.items?.[0]?.title === 'Submitted:ok',
			'valid submit render'
		);
		host.send({
			type: 'event',
			sessionId: 'form-1',
			handlerId: submitIdAfterValidation,
			args: [{ name: 'ok', enabled: true }]
		});
		await validRender;

		// WindowManagement RPC actions.
		const rpcOff = host.onMessage((msg) => {
			if (msg.type !== 'rpc') return;
			const reply = (result) => host.send({ type: 'rpcReply', id: msg.id, result });
			if (msg.method === 'getScreens') {
				reply({ screens: [{ id: 'eDP-1', name: 'eDP-1' }] });
			} else if (msg.method === 'getWindows') {
				reply({ windows: [{ id: '42', title: 'Terminal' }] });
			} else if (msg.method === 'windowAction') {
				rpcActions.push(msg.payload);
				if (msg.payload?.action === 'getBounds') {
					reply({ ok: true, bounds: { x: 10, y: 20, width: 800, height: 600 } });
				} else {
					reply({ ok: true });
				}
			} else {
				reply({});
			}
		});
		ready = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'win-1' &&
				msg.view.type === 'list' &&
				msg.view.sections?.[0]?.items?.[0]?.title === 'eDP-1:Terminal:800',
			'window render'
		);
		host.send({
			type: 'run',
			sessionId: 'win-1',
			extensionId: 'fixture',
			extensionName: 'fixture',
			extensionDir: extDir,
			commandFile: path.join(extDir, 'win.js'),
			commandName: 'win',
			mode: 'view'
		});
		await ready;
		rpcOff();
		assert.deepEqual(
			rpcActions.map((p) => p.action),
			['getBounds', 'focus', 'close', 'moveToWorkspace', 'setBounds']
		);
		assert.deepEqual(rpcActions[3].workspaceIdOrIdx, 7);
		assert.deepEqual(rpcActions[4].bounds, { x: 10, y: 20, width: 800, height: 600 });
	} finally {
		host.close();
		await fs.rm(homeDir, { recursive: true, force: true });
	}
});

test('11. Unified Extensions preferences UI merges defaults/settings/overrides, validates, and saves', async () => {
	const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-store-prefs-'));
	const launcherDir = path.join(homeDir, '.config', 'shell', 'launcher');
	const storeDir = path.join(launcherDir, 'extensions', 'store');
	await fs.mkdir(storeDir, { recursive: true });
	for (const name of ['package.json', 'extensions.js', 'shared.js']) {
		await fs.copyFile(
			path.join(root, 'presets', 'launcher-extensions', 'store', name),
			path.join(storeDir, name)
		);
	}
	const fixtureDir = path.join(homeDir, '.local', 'share', 'vicinae', 'extensions', 'fixture-ext');
	await fs.mkdir(fixtureDir, { recursive: true });
	await fs.writeFile(
		path.join(fixtureDir, 'package.json'),
		JSON.stringify({
			name: 'fixture-ext',
			title: 'Fixture Ext',
			author: 'tester',
			commands: [
				{
					name: 'run',
					title: 'Run',
					mode: 'view',
					preferences: [
						{
							name: 'theme',
							type: 'dropdown',
							title: 'Command Theme',
							default: 'dark',
							data: [
								{ title: 'Dark', value: 'dark' },
								{ title: 'Light', value: 'light' }
							]
						}
					]
				}
			],
			preferences: [
				{ name: 'apiKey', type: 'textfield', title: 'API Key', required: true, default: 'default-key' },
				{
					name: 'theme',
					type: 'dropdown',
					title: 'Theme',
					required: true,
					default: 'dark',
					data: [
						{ title: 'Dark', value: 'dark' },
						{ title: 'Light', value: 'light' }
					]
				},
				{ name: 'enabled', type: 'checkbox', title: 'Enabled', default: true },
				{ name: 'rawConfig', type: 'customObject', title: 'Raw Config', default: { mode: 'a' } },
				{ name: 'timeout', type: 'textfield', title: 'Timeout', default: '10' },
				{ name: 'retries', type: 'textfield', title: 'Retries', default: '3' },
				{ name: 'proxy', type: 'textfield', title: 'Proxy', default: '' }
			]
		})
	);
	await fs.mkdir(path.join(homeDir, '.config', 'vicinae'), { recursive: true });
	await fs.writeFile(
		path.join(homeDir, '.config', 'vicinae', 'settings.json'),
		`// merged settings with comments
{
  "providers": {
    "@tester/fixture-ext": {
      "preferences": { "theme": "light" },
    },
  },
}
`
	);
	await fs.writeFile(
		path.join(launcherDir, 'preferences.json'),
		JSON.stringify({ '@tester/fixture-ext': { apiKey: 'old-key' } }, null, 2)
	);

	const host = spawnExtensionHostForTest(homeDir);
	try {
		await waitForHostMessage(host, (msg) => msg.type === 'ready', 'host ready');
		host.send({
			type: 'run',
			sessionId: 'store-1',
			extensionId: 'store',
			extensionName: 'store',
			extensionDir: storeDir,
			commandFile: path.join(storeDir, 'extensions.js'),
			commandName: 'extensions',
			mode: 'view'
		});
		const gridMsg = await waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'grid' &&
				msg.view.sections
					?.flatMap((s) => s.items)
					.some((item) => item.title === 'Fixture Ext'),
			'store grid render'
		);
		const fixtureItem = gridMsg.view.sections
			.flatMap((s) => s.items)
			.find((item) => item.title === 'Fixture Ext');
		const prefsAction = fixtureItem.actions.items.find(
			(action) => action.title === 'Configure Preferences'
		);
		assert.ok(prefsAction, 'expected Configure Preferences action');
		assert.ok(prefsAction.handlerId);

		const formRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'form' &&
				msg.view.navigationTitle === 'Fixture Ext Preferences',
			'preferences form render'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: prefsAction.handlerId,
			args: []
		});
		const initialForm = (await formRender).view;
		const apiField = initialForm.fields.find((f) => f.id === 'apiKey');
		const themeField = initialForm.fields.find((f) => f.id === 'theme');
		const enabledField = initialForm.fields.find((f) => f.id === 'enabled');
		assert.equal(apiField.value, 'old-key');
		assert.equal(apiField.badge, 'Sauce override');
		assert.equal(themeField.value, 'light');
		assert.equal(themeField.badge, 'Vicinae setting');
		assert.equal(enabledField.value, true);
		assert.equal(enabledField.badge, 'Manifest default');
		const cmdThemeField = initialForm.fields.find((f) => f.id === 'cmd:run:theme');
		assert.ok(cmdThemeField, 'expected command-level preference with duplicate name');
		assert.equal(cmdThemeField.value, 'light');
		assert.equal(cmdThemeField.badge, 'Vicinae setting');
		const rawField = initialForm.fields.find((f) => f.id === 'rawConfig');
		assert.equal(rawField.kind, 'textArea');
		assert.ok(rawField.value.includes('"mode": "a"'));
		const filterField = initialForm.fields.find((f) => f.id === '__filter');
		assert.ok(filterField, 'expected preference filter for forms with many fields');

		const filteredRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'form' &&
				Boolean(msg.view.fields.find((f) => f.id === 'apiKey')) &&
				!msg.view.fields.find((f) => f.id === 'theme'),
			'filtered preferences render'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: filterField.onChangeHandlerId,
			args: ['api']
		});
		const filteredForm = (await filteredRender).view;
		const filteredFilter = filteredForm.fields.find((f) => f.id === '__filter');
		assert.ok(filteredFilter?.onChangeHandlerId);
		const restoredRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'form' &&
				Boolean(msg.view.fields.find((f) => f.id === 'theme')) &&
				Boolean(msg.view.fields.find((f) => f.id === 'rawConfig')),
			'restored preferences render'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: filteredFilter.onChangeHandlerId,
			args: ['']
		});
		const form = (await restoredRender).view;
		const submitId = form.actions.items.find((a) => a.actionType === 'submitForm')?.handlerId;
		assert.ok(submitId);

		const errorRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'form' &&
				Boolean(msg.view.fields.find((f) => f.id === 'apiKey')?.error),
			'preferences validation error'
		);
		const submittedBase = {
			theme: 'dark',
			enabled: false,
			rawConfig: '{"mode":"b"}',
			timeout: '20',
			retries: '5',
			proxy: 'http://proxy.local',
			'cmd:run:theme': 'light'
		};
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: submitId,
			args: [{ ...submittedBase, apiKey: '' }]
		});
		const invalidPrefsForm = (await errorRender).view;
		const submitIdAfterValidation = invalidPrefsForm.actions.items.find(
			(a) => a.actionType === 'submitForm'
		)?.handlerId;
		assert.ok(submitIdAfterValidation);
		const prefsPath = path.join(launcherDir, 'preferences.json');
		const beforeSave = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
		assert.equal(beforeSave['@tester/fixture-ext'].apiKey, 'old-key');

		const savedToast = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'toast' &&
				msg.toast?.style === 'success' &&
				String(msg.toast?.title).includes('Saved Fixture Ext preferences'),
			'preferences saved toast'
		);
		const gridAfterSave = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'grid' &&
				Boolean(
					msg.view.sections
						?.flatMap((s) => s.items)
						.find((item) => item.title === 'Fixture Ext')
				),
			'grid after preferences save'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: submitIdAfterValidation,
			args: [{ ...submittedBase, apiKey: 'new-key' }]
		});
		await savedToast;
		const afterSave = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
		assert.deepEqual(afterSave['@tester/fixture-ext'], {
			apiKey: 'new-key',
			theme: 'dark',
			enabled: false,
			rawConfig: { mode: 'b' },
			timeout: '20',
			retries: '5',
			proxy: 'http://proxy.local',
			$entrypoints: {
				run: { theme: 'light' }
			}
		});

		// Reopen and verify Reset to Defaults writes manifest defaults.
		const gridView = (await gridAfterSave).view;
		const fixtureItemAgain = gridView.sections
			.flatMap((s) => s.items)
			.find((item) => item.title === 'Fixture Ext');
		const prefsActionAgain = fixtureItemAgain.actions.items.find(
			(action) => action.title === 'Configure Preferences'
		);
		const reopenForm = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'store-1' &&
				msg.view.type === 'form' &&
				msg.view.navigationTitle === 'Fixture Ext Preferences',
			'reopened preferences form'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: prefsActionAgain.handlerId,
			args: []
		});
		const reopenedForm = (await reopenForm).view;
		const resetAction = reopenedForm.actions.items.find(
			(action) => action.title === 'Reset to Defaults'
		);
		assert.ok(resetAction?.handlerId, 'expected Reset to Defaults action');
		const resetToast = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'toast' &&
				msg.toast?.style === 'success' &&
				String(msg.toast?.title).includes('Reset Fixture Ext to defaults'),
			'reset defaults toast'
		);
		host.send({
			type: 'event',
			sessionId: 'store-1',
			handlerId: resetAction.handlerId,
			args: []
		});
		await resetToast;
		const afterReset = JSON.parse(await fs.readFile(prefsPath, 'utf8'));
		assert.deepEqual(afterReset['@tester/fixture-ext'], {
			apiKey: 'default-key',
			theme: 'dark',
			enabled: true,
			rawConfig: { mode: 'a' },
			timeout: '10',
			retries: '3',
			proxy: '',
			$entrypoints: {
				run: { theme: 'dark' }
			}
		});
	} finally {
		host.close();
		await fs.rm(homeDir, { recursive: true, force: true });
	}
});

test('12. Extension host deduplicates large repeated render payload strings across items and rerenders', async () => {
	const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-payload-cache-'));
	const extDir = path.join(homeDir, 'payload-ext');
	await fs.mkdir(extDir, { recursive: true });
	await fs.writeFile(
		path.join(extDir, 'package.json'),
		JSON.stringify({
			name: 'payload-ext',
			title: 'Payload',
			commands: [{ name: 'view', title: 'View', mode: 'view' }]
		})
	);
	const longIcon = `data:image/svg+xml;charset=utf-8,${'x'.repeat(120)}`;
	await fs.writeFile(
		path.join(extDir, 'view.js'),
		`
const React = require('react');
const { List, ActionPanel, Action } = require('@raycast/api');
const sharedIcon = ${JSON.stringify(longIcon)};
module.exports.default = function View() {
	const [count, setCount] = React.useState(0);
	return React.createElement(
		List,
		{ navigationTitle: 'Payload ' + count },
		React.createElement(List.Item, {
			id: 'a',
			title: 'A',
			icon: sharedIcon,
			actions: React.createElement(ActionPanel, null, React.createElement(Action, { title: 'Bump', onAction: () => setCount((c) => c + 1) }))
		}),
		React.createElement(List.Item, { id: 'b', title: 'B', icon: sharedIcon })
	);
};
`
	);
	const host = spawnExtensionHostForTest(homeDir);
	const payloads = [];
	const renders = [];
	const off = host.onMessage((msg) => {
		if (msg.type === 'payload') payloads.push(msg);
		if (msg.type === 'render' && msg.sessionId === 'payload-1') renders.push(msg.view);
	});
	try {
		await waitForHostMessage(host, (msg) => msg.type === 'ready', 'host ready');
		host.send({
			type: 'run',
			sessionId: 'payload-1',
			extensionId: 'payload-ext',
			extensionName: 'payload-ext',
			extensionDir: extDir,
			commandFile: path.join(extDir, 'view.js'),
			commandName: 'view',
			mode: 'view'
		});
		await waitForHostMessage(
			host,
			(msg) => msg.type === 'render' && msg.sessionId === 'payload-1',
			'payload render 1'
		);
		assert.equal(payloads.length, 1);
		assert.equal(payloads[0].value, longIcon);
		const firstView = renders[0];
		const iconA = firstView.sections[0].items[0].icon;
		const iconB = firstView.sections[0].items[1].icon;
		assert.equal(iconA, iconB);
		assert.ok(iconA.startsWith('\u0000sauce-payload:'));
		const bumpId = firstView.sections[0].items[0].actions.items[0].handlerId;

		const secondRender = waitForHostMessage(
			host,
			(msg) =>
				msg.type === 'render' &&
				msg.sessionId === 'payload-1' &&
				msg.view.navigationTitle === 'Payload 1',
			'payload render 2'
		);
		host.send({ type: 'event', sessionId: 'payload-1', handlerId: bumpId, args: [] });
		await secondRender;
		assert.equal(payloads.length, 1, 'payload should not be resent on rerender');
		assert.equal(renders[1].sections[0].items[0].icon, iconA);
	} finally {
		off();
		host.close();
		await fs.rm(homeDir, { recursive: true, force: true });
	}
});

test('13. Shipping CLI compatibility shim routes launcher commands to Sauce IPC without spawning the real daemon', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-cli-shim-'));
	const logPath = path.join(tmpDir, 'calls.log');
	const fakeSauce = path.join(tmpDir, 'fake-sauce');
	await fs.writeFile(fakeSauce, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\n`, 'utf8');
	await fs.chmod(fakeSauce, 0o755);
	const shim = path.join(root, 'packaging', 'vicinae');
	const env = { ...process.env, SAUCE_BIN: fakeSauce };
	try {
		for (const args of [
			['--version'],
			['server'],
			['toggle'],
			['vicinae://toggle'],
			['deeplink', 'vicinae://launch/clipboard/history?toggle=true'],
			['cmd', 'launch', '@tester/demo:cmd'],
			['open'],
			['close']
		]) {
			const res = spawnSync(shim, args, { env, encoding: 'utf8' });
			assert.equal(res.status, 0, `shim failed for ${args.join(' ')}: ${res.stderr}`);
		}
		const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n');
		assert.deepEqual(lines, [
			'call launcher toggle',
			'call launcher toggle',
			'call launcher open clipboard',
			'call launcher launchCommand @tester/demo:cmd',
			'call launcher open',
			'call launcher close'
		]);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
