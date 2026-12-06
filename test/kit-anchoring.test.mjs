import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadAnchoring() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/kit/anchoring.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		write: false,
		plugins: [
			{
				name: 'stub-gtk',
				setup(build) {
					build.onResolve({ filter: /^#ui\/surface$/ }, () => ({
						path: path.join(root, 'src/ui/lib/surface.ts')
					}));
					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						contents: `
							export function getGI() { return null; }
							export function getApp() { return null; }
							export function bindProp() { return () => {}; }
							export function ref() { return () => {}; }
							export function setup() { return () => {}; }
							export class SignalScope { connect() {} add() {} dispose() {} }
						`,
						loader: 'js'
					}));
				}
			}
		]
	});

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('computeLayerWindowOrigin handles all 9 Gtk4LayerShell anchor combinations and margins', async () => {
	const { computeLayerWindowOrigin } = await loadAnchoring();
	const mon = { monitorWidth: 1920, monitorHeight: 1080, windowWidth: 400, windowHeight: 50 };
	const m = { top: 8, bottom: 12, left: 10, right: 14 };

	// 1. Center (no anchors)
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: false, left: false, right: false }, margins: m }),
		{ x: 760, y: 515, width: 400, height: 50 }
	);
	// 2. Top-Left
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: true, bottom: false, left: true, right: false }, margins: m }),
		{ x: 10, y: 8, width: 400, height: 50 }
	);
	// 3. Top-Center
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: true, bottom: false, left: false, right: false }, margins: m }),
		{ x: 760, y: 8, width: 400, height: 50 }
	);
	// 4. Top-Right
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: true, bottom: false, left: false, right: true }, margins: m }),
		{ x: 1920 - 14 - 400, y: 8, width: 400, height: 50 }
	);
	// 5. Left-Center
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: false, left: true, right: false }, margins: m }),
		{ x: 10, y: 515, width: 400, height: 50 }
	);
	// 6. Right-Center
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: false, left: false, right: true }, margins: m }),
		{ x: 1920 - 14 - 400, y: 515, width: 400, height: 50 }
	);
	// 7. Bottom-Left
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: true, left: true, right: false }, margins: m }),
		{ x: 10, y: 1080 - 12 - 50, width: 400, height: 50 }
	);
	// 8. Bottom-Center
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: true, left: false, right: false }, margins: m }),
		{ x: 760, y: 1080 - 12 - 50, width: 400, height: 50 }
	);
	// 9. Bottom-Right
	assert.deepEqual(
		computeLayerWindowOrigin({ ...mon, anchors: { top: false, bottom: true, left: false, right: true }, margins: m }),
		{ x: 1920 - 14 - 400, y: 1080 - 12 - 50, width: 400, height: 50 }
	);
	// Full-width top bar
	assert.deepEqual(
		computeLayerWindowOrigin({
			monitorWidth: 1920,
			monitorHeight: 1080,
			windowWidth: 1896,
			windowHeight: 44,
			anchors: { top: true, bottom: false, left: true, right: true },
			margins: m
		}),
		{ x: 10, y: 8, width: 1896, height: 44 }
	);
});

test('computeAnchoredPosition handles edge collisions, bar flips, vertical bars, and tall overflow scroll clamping', async () => {
	const { computeAnchoredPosition } = await loadAnchoring();
	const workarea1080 = { x: 0, y: 0, width: 1920, height: 1080 };

	// 1. Right-edge bar trigger shifts horizontally inside screen padding
	const rightEdge = await computeAnchoredPosition({
		reference: { x: 1860, y: 8, width: 52, height: 42 },
		floatingSize: { width: 320, height: 220 },
		workarea: workarea1080,
		placement: 'bottom-end',
		offsetPx: 8,
		padding: 10
	});
	assert.equal(rightEdge.placement, 'bottom-end');
	assert.equal(rightEdge.flipped, false);
	assert.ok(rightEdge.x + rightEdge.width <= 1920 - 10, `expected right <= 1910, got ${rightEdge.x + rightEdge.width}`);
	assert.equal(rightEdge.y, 8 + 42 + 8);

	// 2. Bottom bar trigger requesting 'bottom' flips to 'top'
	const bottomBar = await computeAnchoredPosition({
		reference: { x: 880, y: 1030, width: 140, height: 42 },
		floatingSize: { width: 320, height: 240 },
		workarea: workarea1080,
		placement: 'bottom',
		offsetPx: 8,
		padding: 10
	});
	assert.equal(bottomBar.flipped, true);
	assert.equal(bottomBar.placement, 'top');
	assert.equal(bottomBar.y + bottomBar.height, 1030 - 8);

	// 3. Left & Right vertical bars
	const leftBar = await computeAnchoredPosition({
		reference: { x: 8, y: 40, width: 52, height: 38 },
		floatingSize: { width: 300, height: 240 },
		workarea: workarea1080,
		placement: 'right-start',
		offsetPx: 8,
		padding: 10
	});
	assert.equal(leftBar.placement, 'right-start');
	assert.equal(leftBar.x, 8 + 52 + 8);

	const rightBar = await computeAnchoredPosition({
		reference: { x: 1860, y: 980, width: 52, height: 42 },
		floatingSize: { width: 300, height: 260 },
		workarea: workarea1080,
		placement: 'right-end',
		offsetPx: 8,
		padding: 10
	});
	assert.equal(rightBar.flipped, true);
	assert.equal(rightBar.placement, 'left-end');
	assert.equal(rightBar.x + rightBar.width, 1860 - 8);
	assert.ok(rightBar.y + rightBar.height <= 1070);

	// 4. Tall 900px overflow list on 720px screen clamps cleanly below top bar without sliding off top
	const tallOverflow = await computeAnchoredPosition({
		reference: { x: 16, y: 8, width: 110, height: 42 },
		floatingSize: { width: 320, height: 900 },
		workarea: { x: 0, y: 0, width: 1280, height: 720 },
		placement: 'bottom-start',
		offsetPx: 8,
		padding: 10
	});
	assert.equal(tallOverflow.flipped, false);
	assert.equal(tallOverflow.placement, 'bottom-start');
	assert.equal(tallOverflow.y, 8 + 42 + 8);
	assert.ok(tallOverflow.maxHeight <= 720 - 58 - 10 + 1);
	assert.ok(tallOverflow.y + tallOverflow.height <= 720 - 10);
});

test('computeAnchoredPosition keeps shadow inset safe across all 4 bar edges with padding 14', async () => {
	const { computeAnchoredPosition } = await loadAnchoring();
	const workarea = { x: 0, y: 0, width: 1707, height: 1067 };
	const edges = [
		{ name: 'top-end', reference: { x: 1610, y: 6, width: 89, height: 44 }, placement: 'bottom-end' },
		{ name: 'bottom-start', reference: { x: 8, y: 1017, width: 110, height: 44 }, placement: 'top-start' },
		{ name: 'left-end', reference: { x: 8, y: 990, width: 54, height: 42 }, placement: 'right-end' },
		{ name: 'right-start', reference: { x: 1645, y: 12, width: 54, height: 42 }, placement: 'left-start' }
	];

	for (const tc of edges) {
		const res = await computeAnchoredPosition({
			reference: tc.reference,
			floatingSize: { width: 340, height: 280 },
			workarea,
			placement: tc.placement,
			offsetPx: 8,
			padding: 14
		});
		assert.ok(res.x >= 14, `${tc.name}: expected x >= 14, got ${res.x}`);
		assert.ok(
			res.x + res.width <= workarea.width - 14,
			`${tc.name}: expected right <= ${workarea.width - 14}, got ${res.x + res.width}`
		);
		assert.ok(res.y >= 14, `${tc.name}: expected y >= 14, got ${res.y}`);
		assert.ok(
			res.y + res.height <= workarea.height - 14,
			`${tc.name}: expected bottom <= ${workarea.height - 14}, got ${res.y + res.height}`
		);
	}
});

test('resolveTriggerRect with hostBarRect expands main-axis bounds to bar rim for clean air gap', async () => {
	const { computeAnchoredPosition, resolveTriggerRect } = await loadAnchoring();
	const workarea = { x: 0, y: 0, width: 1707, height: 1067 };
	const hostBarRect = { x: 8, y: 1017, width: 1691, height: 44 };
	const mockTrigger = {
		compute_bounds() {
			return [true, { origin: { x: 700, y: 6 }, size: { width: 120, height: 32 } }];
		}
	};

	const refRect = resolveTriggerRect(mockTrigger, {}, { layerMode: true, workarea, hostBarRect });
	assert.deepEqual(refRect, { x: 708, y: 1017, width: 120, height: 44 });

	const placed = await computeAnchoredPosition({
		reference: refRect,
		floatingSize: { width: 350, height: 320 },
		workarea,
		placement: 'top',
		offsetPx: 10,
		padding: 16
	});
	assert.equal(placed.y + placed.height, hostBarRect.y - 10);
});

test('computeAnchoredPosition places 1707x1067 bottom-right Inbox popover flush above bar without clipping', async () => {
	const { computeAnchoredPosition } = await loadAnchoring();
	const placed = await computeAnchoredPosition({
		reference: { x: 1592, y: 1009, width: 90, height: 48 },
		floatingSize: { width: 368, height: 560 },
		workarea: { x: 0, y: 0, width: 1707, height: 1067 },
		placement: 'top-end',
		offsetPx: 12,
		padding: 14
	});
	assert.equal(placed.flipped, false);
	assert.equal(placed.placement, 'top-end');
	assert.ok(placed.x + placed.width <= 1693, `expected right <= 1693, got ${placed.x + placed.width}`);
	assert.equal(placed.y + placed.height, 997);
});
