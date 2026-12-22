import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function loadMapping() {
	const out = await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/modules/sauce-compositor/mapping.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
		platform: 'node',
		plugins: [
			{
				name: 'stub-sys-fs',
				setup(build) {
					build.onResolve({ filter: /^#sys\/(fs|dbus|socket)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents:
							'export function readTextSync() { return null; }\n' +
							'export function existsSync() { return false; }\n' +
							'export async function listDir() { return []; }\n' +
							'export function listDirSync() { return []; }\n' +
							'export async function writeText() {}\n' +
							'export function createDbusClient() { return null; }\n' +
							'export async function connectUnix() { return null; }\n',
						loader: 'js'
					}));
				}
			}
		]
	});
	const code = out.outputFiles[0].text;
	return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

async function loadSwitcherIndex() {
	const out = await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/modules/window-switcher/index.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
		platform: 'node',
		plugins: [
			{
				name: 'stub-switcher-deps',
				setup(build) {
					build.onResolve({ filter: /\.(svelte\.ts|svelte|css)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export const windowThumbsService = {}; export default {};',
						loader: 'js'
					}));
				}
			}
		]
	});
	const code = out.outputFiles[0].text;
	return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('buildWindowInfos maps parent_id, is_modal, is_popup_like and invalidates cache on change', async () => {
	const { buildWindowInfos } = await loadMapping();
	const wsOutputById = new Map([[1, 'eDP-1']]);
	const rawOutputs = new Map([
		['eDP-1', { name: 'eDP-1', logical: { x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 'Normal' } }]
	]);
	const cache = new Map();

	const rawWindows = new Map([
		[
			10,
			{
				id: 10,
				title: 'Steam',
				app_id: 'steam',
				workspace_id: 1,
				is_focused: true,
				is_floating: false,
				is_urgent: false,
				parent_id: null,
				is_modal: false,
				is_popup_like: false
			}
		],
		[
			11,
			{
				id: 11,
				title: 'Launching game...',
				app_id: 'steam',
				workspace_id: 1,
				is_focused: false,
				is_floating: true,
				is_urgent: false,
				parent_id: 10,
				is_modal: true,
				is_popup_like: true
			}
		]
	]);

	const first = buildWindowInfos(rawWindows, wsOutputById, rawOutputs, cache, () => null);
	assert.equal(first.windows.length, 2);
	const child1 = first.windows.find((w) => w.id === 11);
	assert.equal(child1.parentId, 10);
	assert.equal(child1.isModal, true);
	assert.equal(child1.isPopupLike, true);

	// Unchanged input reuses cached object reference
	const second = buildWindowInfos(rawWindows, wsOutputById, rawOutputs, cache, () => null);
	assert.equal(second.windows.find((w) => w.id === 11), child1);

	// Changing is_modal invalidates cache entry
	rawWindows.set(11, { ...rawWindows.get(11), is_modal: false });
	const third = buildWindowInfos(rawWindows, wsOutputById, rawOutputs, cache, () => null);
	const child3 = third.windows.find((w) => w.id === 11);
	assert.notEqual(child3, child1);
	assert.equal(child3.isModal, false);
});

test('computeColumns excludes child and popup-like windows from tab-bar columns', async () => {
	const { buildWindowInfos, computeColumns } = await loadMapping();
	const rawWorkspaces = new Map([
		[1, { id: 1, idx: 1, name: null, output: 'eDP-1', is_active: true, is_focused: true, is_urgent: false, active_window_id: 10 }]
	]);
	const wsOutputById = new Map([[1, 'eDP-1']]);
	const rawOutputs = new Map([
		['eDP-1', { name: 'eDP-1', logical: { x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 'Normal' } }]
	]);

	const rawWindows = new Map([
		[
			10,
			{
				id: 10,
				title: 'Main',
				app_id: 'steam',
				workspace_id: 1,
				is_focused: true,
				is_floating: false,
				is_urgent: false,
				layout: { column_id: 100, pos_in_scrolling_layout: [1, 1], is_tabbed: true, tab_count: 1 }
			}
		],
		[
			11,
			{
				id: 11,
				title: 'Child Dialog',
				app_id: 'steam',
				workspace_id: 1,
				is_focused: false,
				is_floating: false,
				is_urgent: false,
				parent_id: 10,
				layout: { column_id: 100, pos_in_scrolling_layout: [1, 2], is_tabbed: true, tab_count: 2 }
			}
		],
		[
			12,
			{
				id: 12,
				title: 'Popup-like',
				app_id: 'steam',
				workspace_id: 1,
				is_focused: false,
				is_floating: false,
				is_urgent: false,
				is_popup_like: true,
				layout: { column_id: 100, pos_in_scrolling_layout: [1, 3], is_tabbed: true, tab_count: 3 }
			}
		]
	]);

	const { windows } = buildWindowInfos(rawWindows, wsOutputById, rawOutputs, new Map(), () => null);
	const cols = computeColumns(rawWorkspaces, rawWindows, windows, new Map());
	assert.equal(cols.length, 1);
	assert.deepEqual(
		cols[0].tabs.map((t) => t.id),
		[10]
	);
});

test('orderSwitcherWindows excludes child and popup-like windows', async () => {
	const { orderSwitcherWindows, isTopLevelSwitcherWindow } = await loadSwitcherIndex();
	const compositor = {
		workspaces: [{ id: 1, idx: 1, name: null, output: 'eDP-1', active: true, focused: true, urgent: false, windowCount: 3 }],
		windows: [
			{ id: 1, title: 'Main', appId: 'steam', workspaceId: 1, output: 'eDP-1', focused: true, floating: false, fullscreen: false, urgent: false, parentId: null, isPopupLike: false },
			{ id: 2, title: 'Child', appId: 'steam', workspaceId: 1, output: 'eDP-1', focused: false, floating: true, fullscreen: false, urgent: false, parentId: 1, isPopupLike: false },
			{ id: 3, title: 'Popup', appId: 'steam', workspaceId: 1, output: 'eDP-1', focused: false, floating: true, fullscreen: false, urgent: false, parentId: null, isPopupLike: true }
		]
	};
	assert.equal(isTopLevelSwitcherWindow(compositor.windows[0]), true);
	assert.equal(isTopLevelSwitcherWindow(compositor.windows[1]), false);
	assert.equal(isTopLevelSwitcherWindow(compositor.windows[2]), false);
	assert.deepEqual(
		orderSwitcherWindows(compositor).map((w) => w.id),
		[1]
	);
});
