import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadBundled(entryRel) {
	const outFile = path.join(
		os.tmpdir(),
		`sauce-test-${path.basename(entryRel, '.ts')}-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`
	);
	await esbuild.build({
		entryPoints: [path.join(root, entryRel)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile
	});
	const mod = await import(pathToFileURL(outFile).href);
	fs.rmSync(outFile, { force: true });
	return mod;
}

const themeCompiler = await loadBundled('src/host/theme-compiler.ts');
const glassGroup = await loadBundled('src/gtk/motion/glass-group.ts');

test('material-glass theme.json resolves all optional tokens cleanly', () => {
	const raw = JSON.parse(
		fs.readFileSync('/home/nasser/.config/sauce/style/themes/material-glass/theme.json', 'utf8')
	);
	const axes = themeCompiler.resolveThemeAxes(raw);
	const tokens = themeCompiler.buildDesignTokenMap(axes);

	assert.equal(tokens.material.tintAlpha, 0.62);
	assert.equal(tokens.material.optics.merge.mode, 'travel-bell');
	assert.equal(tokens.material.optics.merge.travelRadius, 60);
	assert.equal(tokens.motion.press.scale, 1.12);
	assert.equal(tokens.motion.press.neighborShove, true);
	assert.equal(tokens.motion.press.releaseThreshold, 0.75);
	assert.equal(tokens.emphasis.singleColorFamily, true);

	const css = themeCompiler.compileThemeManifestCss(axes, raw.palette.dark, false);
	assert.ok(css.includes('--sauce-merge-travel-radius: 60px;'));
	assert.ok(css.includes('--sauce-press-scale: 1.12;'));
	assert.ok(css.includes('--sauce-expand-stagger-ms: 40ms;'));
});

test('bevel and corner anchor interpolation matches MaterialGlass anchors', () => {
	const bevels = [
		[32, 6, 2.5],
		[40, 8, 3.0],
		[56, 12, 4.0],
		[96, 20, 6.0]
	];
	assert.deepEqual(glassGroup.interpolateBevelAnchor(bevels, 32), [6, 2.5]);
	assert.deepEqual(glassGroup.interpolateBevelAnchor(bevels, 96), [20, 6.0]);
	assert.deepEqual(glassGroup.interpolateBevelAnchor(bevels, 48), [10, 3.5]);
	assert.deepEqual(glassGroup.interpolateBevelAnchor([], 56), [0, 0]);

	const corners = [
		[32, 8],
		[40, 12],
		[56, 16],
		[96, 20],
		[136, 24]
	];
	assert.equal(glassGroup.interpolateCornerAnchor(corners, 32), 8);
	assert.equal(glassGroup.interpolateCornerAnchor(corners, 56), 16);
	assert.equal(glassGroup.interpolateCornerAnchor(corners, 76), 18);
	assert.equal(glassGroup.interpolateCornerAnchor([], 56), null);
});

test('travel merge bell is 0 at rest and peaks mid-flight', () => {
	assert.equal(glassGroup.computeTravelMergeRadius(60, 'travel-bell', 0), 0);
	assert.equal(glassGroup.computeTravelMergeRadius(60, 'travel-bell', 1), 0);
	assert.equal(glassGroup.computeTravelMergeRadius(60, 'travel-bell', 0.5), 60);
	assert.equal(glassGroup.computeTravelMergeRadius(60, 'none', 0.5), 0);
});

test('expansion sub-phase remapping keeps content clear of goo', () => {
	const cfg = { contentFadeFraction: 0.2, shrinkStart: 0.35, widenStart: 0.6 };
	const rest = glassGroup.remapExpansionPhases(1, cfg);
	assert.equal(rest.contentAlpha, 1);
	assert.equal(rest.widen, 1);
	assert.equal(rest.travelBell, 0);

	const mid = glassGroup.remapExpansionPhases(0.5, cfg);
	assert.equal(mid.contentAlpha, 0);
	assert.equal(mid.widen, 0);
	assert.equal(mid.travelBell, 1);

	const collapsed = glassGroup.remapExpansionPhases(0, cfg);
	assert.equal(collapsed.contentAlpha, 0);
	assert.equal(collapsed.shrink, 1);
	assert.equal(collapsed.travelBell, 0);
});

test('solvePressRowLayout keeps total row width constant with neighbor shove', () => {
	const base = [64, 128, 64];
	const gap = 8;
	const expectedTotal = 64 + 128 + 64 + gap * 2;
	const laidOut = glassGroup.solvePressRowLayout(base, gap, [0, 1, 0], [0, 1, 0], 1.12, true);
	const actualTotal = laidOut[laidOut.length - 1].x1 - laidOut[0].x0;
	assert.ok(Math.abs(actualTotal - expectedTotal) <= 1, `expected ~${expectedTotal}, got ${actualTotal}`);
	assert.ok(laidOut[1].width > 128);
	assert.ok(laidOut[0].width < 64);
	assert.ok(laidOut[2].width < 64);
});

test('springFromSpec converts stiffness + dampingRatio cleanly', () => {
	const actor = glassGroup.springFromSpec({ stiffness: 300, dampingRatio: 0.8 });
	assert.equal(actor.stiffness, 300);
	assert.ok(Math.abs(actor.damping - 2 * 0.8 * Math.sqrt(300)) < 1e-6);
});
