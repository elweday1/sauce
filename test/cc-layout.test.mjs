import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function makeSlotToRect(fixedWidth = 468, cols = 8, colGap = 6, rowHeight = 56, rowGap = 8) {
	const colW = (fixedWidth - (cols - 1) * colGap) / cols;
	return (slot) => ({
		x: slot.col * (colW + colGap),
		y: slot.row * (rowHeight + rowGap),
		w: slot.colspan * colW + (slot.colspan - 1) * colGap,
		h: rowHeight
	});
}

test('5. Control Center spatial drop solver is idempotent (zero ping-pong) across mixed tile spans', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-cc-grid-'));
	const outFile = path.join(tmpDir, 'cc-grid-math.mjs');
	await esbuild.build({
		entryPoints: [path.resolve('src/modules/control-center/grid-math.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'node'
	});

	try {
		const { computeDropIndex, placeWidgets } = await import(pathToFileURL(outFile).href);
		const slotToRect = makeSlotToRect();

		const baseItems = [
			{ id: 'brightness', span: 8 },
			{ id: 'audioOutput', span: 4 },
			{ id: 'audioInput', span: 4 },
			{ id: 'wifi', span: 4 },
			{ id: 'bluetooth', span: 4 },
			{ id: 'colorPicker', span: 1 },
			{ id: 'screenshot', span: 1 },
			{ id: 'clipboard', span: 1 },
			{ id: 'wallpaper', span: 1 },
			{ id: 'darkMode', span: 1 },
			{ id: 'nightMode', span: 1 },
			{ id: 'idleInhibitor', span: 1 },
			{ id: 'dnd', span: 1 }
		];

		// 1. Idempotency sweep: dragging a 4/8 tile over mixed 8/8, 4/8, and 1/8 tiles NEVER ping-pongs!
		for (const dragId of ['wifi', 'brightness', 'colorPicker']) {
			for (let x = 0; x <= 468; x += 26) {
				for (let y = 0; y <= 280; y += 20) {
					const items = baseItems.map((w) => ({ ...w }));
					const nextIdx = computeDropIndex(items, dragId, x, y, slotToRect, 7);
					const fromIdx = items.findIndex((w) => w.id === dragId);
					if (nextIdx !== fromIdx) {
						const [moved] = items.splice(fromIdx, 1);
						items.splice(nextIdx, 0, moved);
						// Re-evaluating at the exact same pointer coordinate MUST stay at nextIdx!
						const secondIdx = computeDropIndex(items, dragId, x, y, slotToRect, 7);
						assert.equal(
							secondIdx,
							nextIdx,
							`ping-pong detected for ${dragId} at (${x},${y}): ${fromIdx} -> ${nextIdx} -> ${secondIdx}`
						);
					}
				}
			}
		}

		// 2. Dragging a tile below the last row moves it cleanly to the very end
		const bottomIdx = computeDropIndex(baseItems, 'audioOutput', 420, 420, slotToRect, 7);
		assert.equal(bottomIdx, baseItems.length - 1);

		// 3. Dragging a tile onto the second row (both left slot and right slot) works cleanly
		const twoRows = [
			{ id: 'wifi', span: 4 },
			{ id: 'bluetooth', span: 4 },
			{ id: 'battery', span: 4 },
			{ id: 'diskUsage', span: 4 }
		];
		const placedTwo = placeWidgets(twoRows);
		assert.equal(placedTwo[3].row, 1);
		assert.equal(placedTwo[3].col, 4);
		assert.equal(computeDropIndex(twoRows, 'wifi', 115, 92, slotToRect, 7), 2);
		assert.equal(computeDropIndex(twoRows, 'wifi', 360, 92, slotToRect, 7), 3);

		// 4. Dragging a tile into the empty right half of a partially-filled row drops at the end of that row
		const halfRow = [
			{ id: 'wifi', span: 4 },
			{ id: 'bluetooth', span: 4 },
			{ id: 'battery', span: 4 }
		];
		assert.equal(computeDropIndex(halfRow, 'wifi', 360, 92, slotToRect, 7), 2);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
