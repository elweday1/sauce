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
const { computeFitRect, renderAnnotationsToCairo } = await import(
	path.join(ROOT, 'src/modules/capture/annotate.ts')
);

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

	// Control Center 8-column exact cell geometry: free integer steps (4x2 -> 3x2 -> 2x2, 4x1 -> 5x1, 6x1 -> 7x1)
	const ccSpanToW = (sp) => sp * 60 - 8;
	const ccRowToH = (rs) => rs * 60 - 8;
	const ccAllSpans = [1, 2, 3, 4, 5, 6, 7, 8];
	const ccAllRows = [1, 2, 3, 4];

	const res3x2 = computeMagneticResize2D({
		rawWidthPx: 175,
		rawHeightPx: 112,
		allowedSpans: ccAllSpans,
		allowedRowSpans: ccAllRows,
		spanToWidth: ccSpanToW,
		rowSpanToHeight: ccRowToH,
		maxWidthPx: 472,
		currentSpan: 4,
		currentRowSpan: 2
	});
	assert.equal(res3x2.snappedSpan, 3);
	assert.equal(res3x2.snappedRowSpan, 2);

	const res2x2 = computeMagneticResize2D({
		rawWidthPx: 114,
		rawHeightPx: 112,
		allowedSpans: ccAllSpans,
		allowedRowSpans: ccAllRows,
		spanToWidth: ccSpanToW,
		rowSpanToHeight: ccRowToH,
		maxWidthPx: 472,
		currentSpan: 3,
		currentRowSpan: 2
	});
	assert.equal(res2x2.snappedSpan, 2);
	assert.equal(res2x2.snappedRowSpan, 2);

	const res5x1 = computeMagneticResize2D({
		rawWidthPx: 294,
		rawHeightPx: 52,
		allowedSpans: ccAllSpans,
		allowedRowSpans: ccAllRows,
		spanToWidth: ccSpanToW,
		rowSpanToHeight: ccRowToH,
		maxWidthPx: 472,
		currentSpan: 4,
		currentRowSpan: 1
	});
	assert.equal(res5x1.snappedSpan, 5);
	assert.equal(res5x1.snappedRowSpan, 1);

	const res7x1 = computeMagneticResize2D({
		rawWidthPx: 414,
		rawHeightPx: 52,
		allowedSpans: ccAllSpans,
		allowedRowSpans: ccAllRows,
		spanToWidth: ccSpanToW,
		rowSpanToHeight: ccRowToH,
		maxWidthPx: 472,
		currentSpan: 6,
		currentRowSpan: 1
	});
	assert.equal(res7x1.snappedSpan, 7);
	assert.equal(res7x1.snappedRowSpan, 1);

	// 2D containment-first drop targeting + zero ping-pong on mixed 8-col Control Center grid
	const ccItems = [
		{ id: 'media', span: 3, rowSpan: 2 },
		{ id: 'wifi', span: 3, rowSpan: 1 },
		{ id: 'audio', span: 1, rowSpan: 3 },
		{ id: 'bt', span: 1, rowSpan: 1 },
		{ id: 'b1', span: 2, rowSpan: 2 },
		{ id: 't1', span: 1, rowSpan: 1 }
	];
	const ccSlotToRect = (slot) => ({
		x: slot.col * 60,
		y: slot.row * 60,
		w: ccSpanToW(slot.colspan),
		h: ccRowToH(slot.rowspan ?? 1)
	});
	const dropIdxTopLeft = computeGridDropIndex(ccItems, 't1', 26, 26, 8, ccSlotToRect, 4);
	assert.equal(dropIdxTopLeft, 0);
	const moved = ccItems.filter((i) => i.id !== 't1');
	moved.splice(dropIdxTopLeft, 0, ccItems[5]);
	assert.equal(computeGridDropIndex(moved, 't1', 26, 26, 8, ccSlotToRect, 4), dropIdxTopLeft);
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

	// Manifest discovery finds ALL modules, black-box entries, setups, and native C helpers inside build blocks
	assert.equal(fs.existsSync(path.join(ROOT, 'schemas/module-manifest.schema.json')), true);
	const { discoverManifests } = await import(path.join(ROOT, 'tools/manifest.mjs'));
	const manifests = await discoverManifests(ROOT);
	assert.equal(manifests.length, 58, `Expected 58 module manifests, found ${manifests.length}`);
	assert.ok(manifests.some((m) => m.entry?.name === 'greeter' && m.setup?.needsRoot === true));
	assert.ok(manifests.some((m) => m.entry?.name === 'lock'));
	assert.equal(manifests.flatMap((m) => m.native).length, 9);

	// src/ui/ is cleanly split into components/ and lib/ (only index.ts at root)
	assert.deepEqual(fs.readdirSync(path.join(ROOT, 'src/ui')).sort(), ['components', 'index.ts', 'lib']);

	// Module-owned libs & optional module setup live inside their owning modules
	assert.equal(fs.existsSync(path.join(ROOT, 'src/host/state-store.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/media/lyrics.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/media/art-accent.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/battery/battery-history.ts')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/greeter/setup.sh')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/modules/greeter/niri.kdl')), true);
});

test('28. Compositor-independence invariants & multi-distro packaging artifacts', async () => {
	assert.equal(fs.existsSync(path.join(ROOT, 'niri')), false, 'top-level niri/ must be under compositors/niri/');
	assert.equal(fs.existsSync(path.join(ROOT, 'compositors/niri/sauce.kdl')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'compositors/hyprland/sauce.conf')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'compositors/strata/sauce.kdl')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'packaging/sauce-session')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'tools/install.sh')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'packaging/rpm/sauce.spec')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'packaging/deb/control')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'flake.nix')), true);
	assert.equal(fs.existsSync(path.join(ROOT, 'docs/ROADMAP.md')), true);

	// Greeter never shells out to `niri` or reads `NIRI_SOCKET` directly
	for (const rel of ['src/modules/greeter/entry.ts', 'src/modules/greeter/GreeterView.svelte', 'src/modules/greeter/greeter-client.ts']) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.equal(/NIRI_SOCKET|['"]niri['"]|niri-session/.test(src), false, `${rel} must not hardcode Niri`);
	}

	// Keyboard applet treats compositor as optional (degrades cleanly to locale1 / wl_keyboard)
	const kbManifest = JSON.parse(
		fs.readFileSync(path.join(ROOT, 'src/modules/applets/keyboard/manifest.json'), 'utf8')
	);
	assert.equal((kbManifest.requires?.capabilities ?? []).includes('compositor'), false);
	assert.equal((kbManifest.optional?.capabilities ?? []).includes('compositor'), true);
});

test('29. Wave 2 hardening: opaque host, local deps.types, shared native/HTTP, zero CLI bloat & portal capture', async () => {
	// 1. Host stays 100% domain-blind: no src/host/contracts/, compile-time conformance test exists
	assert.equal(fs.existsSync(path.join(ROOT, 'src/host/contracts')), false, 'src/host/contracts must not exist');
	assert.equal(fs.existsSync(path.join(ROOT, 'test/capability-conformance.ts')), true);

	// 2. Consolidated native process supervisor in #host/native (no 1031-line duplicate util.ts copies)
	assert.equal(fs.existsSync(path.join(ROOT, 'src/host/native.ts')), true);
	for (const mod of [
		'clipboard-daemon',
		'gamma',
		'logind-idle',
		'niri',
		'rog-z13',
		'standard-linux'
	]) {
		assert.equal(
			fs.existsSync(path.join(ROOT, 'src/modules', mod, 'util.ts')),
			false,
			`Duplicate src/modules/${mod}/util.ts should remain consolidated in src/host/native.ts`
		);
	}

	// 3. Native libsoup HTTP client replaces curl shell-outs
	assert.equal(fs.existsSync(path.join(ROOT, 'src/gtk/runtime/http.ts')), true);
	for (const rel of [
		'src/modules/applets/weather/weather-store.svelte.ts',
		'src/modules/applets/prayer/prayer-store.svelte.ts',
		'src/modules/launcher/views/LauncherIcon.svelte',
		'src/modules/capture/capture-engine.svelte.ts'
	]) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.equal(/['"]curl['"]/.test(src), false, `${rel} must use #gtk libsoup HTTP instead of curl`);
	}

	// 4. Battery history uses native async UPower D-Bus (zero upower/gdbus subprocess forks)
	const batHist = fs.readFileSync(path.join(ROOT, 'src/modules/battery/battery-history.ts'), 'utf8');
	assert.equal(/execAsync\(\s*\[\s*['"](?:upower|gdbus)['"]/.test(batHist), false);

	// 5. Optional capabilities & binaries: displays, privacy, capture
	const displaysManifest = JSON.parse(
		fs.readFileSync(path.join(ROOT, 'src/modules/displays/manifest.json'), 'utf8')
	);
	assert.equal((displaysManifest.requires?.capabilities ?? []).length, 0);
	assert.equal(displaysManifest.provides, 'brightness');

	const privacyManifest = JSON.parse(
		fs.readFileSync(path.join(ROOT, 'src/modules/applets/privacy/manifest.json'), 'utf8')
	);
	assert.equal((privacyManifest.requires?.capabilities ?? []).length, 0);
	assert.equal((privacyManifest.optional?.capabilities ?? []).includes('audio'), true);

	const captureManifest = JSON.parse(
		fs.readFileSync(path.join(ROOT, 'src/modules/capture/manifest.json'), 'utf8')
	);
	assert.equal((captureManifest.requires?.binaries ?? []).some((b) => b.bin === 'grim'), false);
	assert.equal((captureManifest.optional?.binaries ?? []).some((b) => b.bin === 'grim'), true);
	assert.equal((captureManifest.optional?.capabilities ?? []).includes('portal'), true);

	// 6. Layer-1 theme-manager.ts has zero hardcoded third-party app exporters
	const themeMgr = fs.readFileSync(path.join(ROOT, 'src/host/theme-manager.ts'), 'utf8');
	assert.equal(
		/kitty\.conf|ghostty\.conf|foot\.ini|qt6ct\.conf|kdeglobals/.test(themeMgr),
		false,
		'src/host/theme-manager.ts must not hardcode third-party app sync formats'
	);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/host/template-engine.ts')), false);
	assert.equal(fs.existsSync(path.join(ROOT, 'src/styles/themes')), false);
	assert.equal(fs.existsSync(path.join(ROOT, 'presets/style/themes')), true);
});

test('30. Capture annotation fit rect and Cairo renderer support all 7 tools without GTK', () => {
	const fit = computeFitRect(1280, 720, 1920, 1080);
	assert.ok(fit.w > 0 && fit.h > 0 && fit.scale > 0);
	assert.ok(Math.abs(fit.w / fit.h - 16 / 9) < 0.02);
	assert.ok(fit.y >= 36 && fit.y + fit.h <= 720 - 104 + 1);

	const portrait = computeFitRect(900, 1000, 500, 1000);
	assert.ok(Math.abs(portrait.w / portrait.h - 0.5) < 0.02);

	let strokeCount = 0;
	let fillCount = 0;
	let arcCount = 0;
	let clipCount = 0;
	let saveDepth = 0;
	let maxSaveDepth = 0;
	const drawnTexts = [];

	const mockCr = {
		save() {
			saveDepth++;
			if (saveDepth > maxSaveDepth) maxSaveDepth = saveDepth;
		},
		restore() {
			saveDepth--;
		},
		newPath() {},
		newSubPath() {},
		closePath() {},
		moveTo() {},
		lineTo() {},
		rectangle() {},
		translate() {},
		scale() {},
		clip() {
			clipCount++;
		},
		arc() {
			arcCount++;
		},
		setSourceRGBA() {},
		setLineWidth() {},
		setLineCap() {},
		setLineJoin() {},
		stroke() {
			strokeCount++;
		},
		fill() {
			fillCount++;
		}
	};

	const items = [
		{ id: 1, tool: 'arrow', color: [1, 0.2, 0.2, 1], strokeWidth: 5, x1: 40, y1: 40, x2: 200, y2: 140 },
		{
			id: 2,
			tool: 'pen',
			color: [0.2, 0.8, 0.4, 1],
			strokeWidth: 3,
			points: [
				{ x: 10, y: 10 },
				{ x: 30, y: 25 },
				{ x: 55, y: 15 }
			]
		},
		{
			id: 3,
			tool: 'highlighter',
			color: [1, 0.9, 0.1, 1],
			strokeWidth: 5,
			points: [{ x: 100, y: 100 }, { x: 220, y: 100 }]
		},
		{ id: 4, tool: 'rect', color: [0.2, 0.7, 0.9, 1], strokeWidth: 4, x1: 60, y1: 60, x2: 260, y2: 180 },
		{ id: 5, tool: 'ellipse', color: [1, 1, 1, 1], strokeWidth: 4, x1: 300, y1: 80, x2: 460, y2: 220 },
		{ id: 6, tool: 'redact', color: [0, 0, 0, 1], strokeWidth: 5, x1: 80, y1: 240, x2: 240, y2: 320 },
		{ id: 7, tool: 'text', color: [1, 0.6, 0.1, 1], strokeWidth: 5, x1: 120, y1: 360, text: 'LOOK HERE' },
		{ id: 8, tool: 'callout', color: [1, 0.27, 0.23, 1], strokeWidth: 5, x1: 360, y1: 280, calloutNumber: 1 }
	];

	renderAnnotationsToCairo(
		mockCr,
		items,
		800,
		600,
		(_cr, text, x, y) => {
			drawnTexts.push({ text, x, y });
			return { width: text.length * 8, height: 18 };
		},
		(_cr, text) => ({ width: text.length * 8, height: 18 })
	);

	assert.equal(saveDepth, 0);
	assert.ok(maxSaveDepth >= 2);
	assert.ok(clipCount >= 2);
	assert.ok(strokeCount >= 8);
	assert.ok(fillCount >= 5);
	assert.ok(arcCount >= 7);
	assert.equal(drawnTexts.length, 2);
	assert.equal(drawnTexts[0].text, 'LOOK HERE');
	assert.equal(drawnTexts[1].text, '1');
});
