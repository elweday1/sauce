import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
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
	const extRoot = path.join(os.homedir(), '.config', 'shell', 'launcher', 'extensions');
	const proc = spawn('node', [hostPath], { stdio: ['pipe', 'pipe', 'pipe'] });

	const rendered = new Map();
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
		proc.on('error', reject);
	});

	assert.equal(rendered.get('clip-1').type, 'list');
	assert.equal(rendered.get('clip-1').navigationTitle, 'Clipboard History');
	assert.equal(rendered.get('clip-1').sections[0].items[0].title, 'hello world');
	assert.equal(rendered.get('files-1').type, 'list');
	assert.equal(rendered.get('files-1').navigationTitle, 'Search Files');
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
			proc.on('error', reject);
		});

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
