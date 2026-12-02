import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { parseHostConfig } = await import(path.join(ROOT, 'src/host/config.ts'));
const { HostIpcRouter } = await import(path.join(ROOT, 'src/host/ipc-router.ts'));
const { installRuntimeBridge } = await import(path.join(ROOT, 'src/host/module-loader.ts'));
const {
	placeGridItems,
	computeGridDropIndex,
	computeMagneticResize2D
} = await import(path.join(ROOT, 'src/gtk/dnd/layout-math.ts'));

test('22. P0 Lock IPC protection blocks host.disable("lock") and honors strict allowlists', async () => {
	const router = new HostIpcRouter();
	let disableCalls = 0;
	let reloadCalls = 0;

	router.registerHostBuiltins({
		status: () => ({ running: true }),
		modules: () => ['lock', 'bar'],
		doctor: () => ({ ok: true }),
		enable: async () => ({ ok: true }),
		disable: async () => {
			disableCalls++;
			return { ok: true };
		},
		reload: async () => {
			reloadCalls++;
			return { ok: true };
		},
		isModuleProtected: (id) => id === 'lock'
	});
	router.registerTarget('lock', {
		lock: () => ({ ok: true, mode: 'locked' }),
		status: () => ({ locked: true })
	});

	const disableRes = await router.dispatch({ target: 'host', method: 'disable', args: ['lock'] });
	assert.equal(disableRes.ok, false);
	assert.equal(disableRes.code, 'FORBIDDEN');
	assert.equal(disableCalls, 0);

	const reloadRes = await router.dispatch({ target: 'host', method: 'reload', args: ['lock'] });
	assert.equal(reloadRes.ok, false);
	assert.equal(reloadRes.code, 'FORBIDDEN');
	assert.equal(reloadCalls, 0);

	// Strict shell-lock.sock allowlist
	router.setAllowedEndpoints({
		host: ['status', 'modules', 'doctor'],
		lock: ['lock', 'status']
	});
	assert.deepEqual(Object.keys(router.listTargets()).sort(), ['host', 'lock']);

	const blockedEnable = await router.dispatch({ target: 'host', method: 'enable', args: ['bar'] });
	assert.equal(blockedEnable.ok, false);
	assert.equal(blockedEnable.code, 'FORBIDDEN');

	const allowedStatus = await router.dispatch({ target: 'lock', method: 'status' });
	assert.equal(allowedStatus.ok, true);
});

test('23. JSON settings preset parses cleanly with typed options across presets/desktop.json', () => {
	const jsonText = fs.readFileSync(path.join(ROOT, 'presets/desktop.json'), 'utf8');
	const parsed = parseHostConfig(jsonText, { filePath: path.join(ROOT, 'presets/desktop.json') });
	assert.equal(parsed.ok, true, `Parse errors: ${JSON.stringify(parsed.errors)}`);

	const sessionOpts = parsed.config.modules['logind-idle']?.options ?? {};
	assert.equal(sessionOpts.dimTimeout, 240);
	assert.equal(sessionOpts.lockTimeout, 300);
	assert.equal(sessionOpts.dpmsTimeout, 420);
	assert.equal(sessionOpts.suspendTimeout, 900);
	assert.equal(sessionOpts.lockBeforeSuspend, true);

	const captureOpts = parsed.config.modules.capture?.options ?? {};
	assert.equal(captureOpts.screenshotsDir, '~/Pictures/Screenshots');
	assert.equal(captureOpts.recordingsDir, '~/Videos/Recordings');
	assert.equal(captureOpts.ocrLang, 'eng');

	const launcherOpts = parsed.config.modules.launcher?.options ?? {};
	assert.equal(launcherOpts.maxResults, 12);

	const barOpts = parsed.config.modules.bar?.options ?? {};
	assert.equal(barOpts.defloatOnMaximize, true);

	const dockOpts = parsed.config.modules.dock?.options ?? {};
	assert.equal(dockOpts.iconSize, 44);
});

test('24. installRuntimeBridge preserves subpath specifiers and svelte/internal/client', () => {
	const fakeSvelteInternal = { sentinel: 'svelte-internal-client' };
	const fakeDnd = { sentinel: 'gtk-dnd' };
	const fakeUi = { sentinel: 'ui-runtime' };
	const bridge = installRuntimeBridge({
		svelte: { mount: () => {} },
		'svelte/internal/client': fakeSvelteInternal,
		'#gtk/dnd': fakeDnd,
		'#ui': fakeUi
	});
	assert.equal(bridge['svelte/internal/client'], fakeSvelteInternal);
	assert.equal(bridge['#gtk/dnd'], fakeDnd);
	assert.equal(bridge['#ui'], fakeUi);
});

test('25. 2D DnD grid packing, zero-ping-pong drop solver, and 2-axis magnetic resize', () => {
	const items = [
		{ id: 'clock', span: 5, rowSpan: 1 },
		{ id: 'today-summary', span: 3, rowSpan: 1 },
		{ id: 'featured', span: 8, rowSpan: 1 },
		{ id: 'calendar', span: 8, rowSpan: 5 },
		{ id: 'timer', span: 4, rowSpan: 2 },
		{ id: 'stopwatch', span: 4, rowSpan: 2 }
	];
	const placed = placeGridItems(items, 8);
	assert.equal(placed.length, 6);

	// Verify zero overlapping cells
	const occupied = new Set();
	for (const p of placed) {
		assert.ok(p.col >= 0 && p.col + p.colspan <= 8);
		assert.ok(p.row >= 0 && p.rowspan >= 1);
		for (let r = p.row; r < p.row + p.rowspan; r++) {
			for (let c = p.col; c < p.col + p.colspan; c++) {
				const cell = `${c},${r}`;
				assert.equal(occupied.has(cell), false, `Overlap at ${cell} for ${p.id}`);
				occupied.add(cell);
			}
		}
	}

	const slotToRect = (slot) => ({
		x: slot.col * 68,
		y: slot.row * 84,
		w: slot.colspan * 68 - 8,
		h: (slot.rowspan ?? 1) * 84 - 8
	});
	const nextIdx = computeGridDropIndex(items, 'timer', 400, 700, 8, slotToRect);
	assert.ok(nextIdx >= 0 && nextIdx < items.length);

	const resized = computeMagneticResize2D({
		rawWidthPx: 410,
		rawHeightPx: 330,
		allowedSpans: [4, 6, 8],
		allowedRowSpans: [3, 4, 5, 6],
		spanToWidth: (sp) => sp * 68 - 8,
		rowSpanToHeight: (rs) => rs * 84 - 8,
		maxWidthPx: 536,
		currentSpan: 8,
		currentRowSpan: 5
	});
	assert.equal(resized.snappedSpan, 6);
	assert.equal(resized.snappedRowSpan, 4);
});

test('26. Calendar module and Dash module have zero coupling to prayer or weather modules', () => {
	const targets = [
		path.join(ROOT, 'src/modules/calendar/types.ts'),
		path.join(ROOT, 'src/modules/calendar/index.svelte.ts'),
		path.join(ROOT, 'src/modules/dash/CalendarWidget.svelte'),
		path.join(ROOT, 'src/modules/dash/DashPanel.svelte'),
		path.join(ROOT, 'src/modules/dash/dash-grid.svelte.ts'),
		path.join(ROOT, 'src/modules/dash/index.ts')
	];
	for (const file of targets) {
		const content = fs.readFileSync(file, 'utf8');
		assert.equal(
			/applets\/(prayer|weather)|prayer-store|weather-store/i.test(content),
			false,
			`Unexpected prayer/weather coupling found in ${path.relative(ROOT, file)}`
		);
	}
});

test('27. Modular core/ C entrypoint, tools/ toolchain, module-owned native C, opaque manifests & 1-concept model', async () => {
	assert.equal(fs.existsSync(path.join(ROOT, 'src/shell')), false, 'src/shell/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'src/providers')), false, 'src/providers/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'src/contracts')), false, 'src/contracts/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'src/entries')), false, 'src/entries/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'src/lib')), false, 'src/lib/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'native')), false, 'top-level native/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'bin')), false, 'tracked bin/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'scripts')), false, 'legacy scripts/ must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'greeter')), false, 'top-level greeter/ must not exist');

	// Modular C core subproject + GTK Wayland blur live in their rightful homes
	assert.equal(fs.existsSync(path.join(ROOT, 'core/main.c')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'core/ipc.c')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'core/manifest.c')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'core/Makefile')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/gtk/blur/wayland_blur.c')), true);

	// Modular dev toolchain in tools/
	for (const tool of ['manifest.mjs', 'build.mjs', 'install.mjs', 'lint-shell.mjs', 'check.mjs', 'cli.mjs']) {
		assert.equal(fs.existsSync(path.join(ROOT, 'tools', tool)), true, `Missing tools/${tool}`);
	}

	// Manifest discovery finds ALL 62 modules, black-box entries, setups, and native C helpers inside build blocks
	assert.equal(fs.existsSync(path.join(ROOT, 'schemas/module-manifest.schema.json')), true);
	const { discoverManifests } = await import(path.join(ROOT, 'tools/manifest.mjs'));
	const manifests = await discoverManifests(ROOT);
	assert.equal(manifests.length, 63, `Expected 63 module manifests, found ${manifests.length}`);
	assert.ok(manifests.some((m) => m.entry?.name === 'greeter' && m.setup?.needsRoot === true));
	assert.ok(manifests.some((m) => m.entry?.name === 'lock'));
	assert.equal(manifests.flatMap((m) => m.native).length, 9);

	// src/ui/ is cleanly split into components/ and lib/ (only index.ts at root)
	assert.deepEqual(fs.readdirSync(path.join(ROOT, 'src/ui')).sort(), ['components', 'index.ts', 'lib']);

	// Module-owned libs & optional module setup live inside their owning modules
	assert.equal(fs.existsSync(path.join(ROOT, 'src/host/state-store.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/applets/media/lyrics.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/applets/media/art-accent.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/applets/battery/battery-history.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/greeter/setup.sh')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/greeter/niri.kdl')), true);
});
