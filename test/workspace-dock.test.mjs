import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function loadDockLib() {
	const out = await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/modules/applets/workspaces/workspace-dock.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
		platform: 'node'
	});
	const code = out.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function mkWin(id, app_id, workspace_id, opts = {}) {
	return {
		id,
		title: opts.title ?? `${app_id}-${id}`,
		app_id,
		workspace_id,
		is_focused: Boolean(opts.focused),
		is_floating: Boolean(opts.floating),
		is_urgent: Boolean(opts.urgent),
		layout: opts.col ? { pos_in_scrolling_layout: [opts.col, opts.row ?? 1] } : undefined,
		focus_timestamp: opts.ts ? { secs: opts.ts, nanos: 0 } : undefined
	};
}

function mkWs(id, idx, opts = {}) {
	return {
		id,
		idx,
		name: opts.name ?? null,
		output: 'eDP-1',
		is_urgent: Boolean(opts.urgent),
		is_active: Boolean(opts.active),
		is_focused: Boolean(opts.focused),
		active_window_id: opts.activeWin ?? null
	};
}

test('7. Workspace dock consolidates same-app windows, preserves spatial order, cycles, and enforces smart 3-workspace cap', async () => {
	const lib = await loadDockLib();

	const windows = [
		mkWin(7, 'foot', 1, { col: 3, ts: 12406 }),
		mkWin(4, 'helium', 1, { col: 5, ts: 12401 }),
		mkWin(2, 'foot', 1, { col: 1, ts: 7606 }),
		mkWin(3, 'antigravity', 1, { col: 2, focused: true, ts: 13203 }),
		mkWin(6, 'foot', 1, { col: 4, ts: 12397 }),
		mkWin(9, 'spotify', 1, { floating: true, ts: 9000 })
	];

	const groups = lib.groupWorkspaceWindows(windows);
	// Spatial order: foot (col 1), antigravity (col 2), helium (col 5), spotify (floating at end)
	assert.deepEqual(
		groups.map((g) => [g.key, g.count]),
		[
			['foot', 3],
			['antigravity', 1],
			['helium', 1],
			['spotify', 1]
		]
	);

	// Consolidated foot group picks most-recently-focused window (id=7, ts=12406) as primaryWindow
	const footGroup = groups[0];
	assert.equal(footGroup.primaryWindow.id, 7);
	assert.equal(footGroup.isFocused, false);
	// Windows inside group are sorted spatially: col 1 (id 2), col 3 (id 7), col 4 (id 6)
	assert.deepEqual(
		footGroup.windows.map((w) => w.id),
		[2, 7, 6]
	);

	// Cycling within foot group wraps cleanly
	assert.equal(lib.pickCycledGroupWindow(footGroup, 2, 1).id, 7);
	assert.equal(lib.pickCycledGroupWindow(footGroup, 6, 1).id, 2);
	assert.equal(lib.pickCycledGroupWindow(footGroup, 2, -1).id, 6);

	// Smart workspaces: <= 3 shows all workspaces (including compact empty trailing ws)
	const twoWs = [mkWs(1, 1, { active: true, focused: true, activeWin: 3 }), mkWs(2, 2)];
	const smart2 = lib.selectSmartWorkspaces(twoWs, windows, 3);
	assert.deepEqual(
		smart2.visible.map((w) => w.idx),
		[1, 2]
	);
	assert.equal(smart2.hiddenCount, 0);

	// Smart workspaces: 5 workspaces caps at 3, prioritizing active + urgent + nearest occupied
	const fiveWs = [
		mkWs(1, 1, { urgent: true, activeWin: 3 }),
		mkWs(2, 2),
		mkWs(3, 3, { activeWin: 20 }),
		mkWs(4, 4, { active: true, focused: true, activeWin: 30 }),
		mkWs(5, 5)
	];
	const allWins = [mkWin(3, 'foot', 1), mkWin(20, 'helium', 3), mkWin(30, 'code', 4, { focused: true })];
	const smart5 = lib.selectSmartWorkspaces(fiveWs, allWins, 3);
	assert.deepEqual(
		smart5.visible.map((w) => w.idx),
		[1, 3, 4],
		'must keep urgent (1), nearest occupied (3), and active (4) in ascending idx order'
	);
	assert.equal(smart5.hiddenCount, 2);
	assert.deepEqual(
		smart5.hidden.map((w) => w.idx),
		[2, 5]
	);
});
