import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-shape-field-'));

function bundle(entry, outName) {
	const outFile = path.join(TMP_DIR, outName);
	execFileSync('npx', ['esbuild', entry, '--bundle', '--format=esm', '--platform=node', `--outfile=${outFile}`], {
		cwd: ROOT,
		stdio: 'pipe'
	});
	return import(`file://${outFile}`);
}

const sf = await bundle('src/host/shape-field.ts', 'shape-field.mjs');
const ss = await bundle('src/host/theme-shader-sync.ts', 'theme-shader-sync.mjs');

test('createFieldController produces frame-locked uniforms for smooth-union', () => {
	const ctrl = sf.createFieldController({
		compose: 'smooth-union',
		maxNodes: 8,
		merge: { mode: 'travel-bell', radius: 60 }
	});
	ctrl.registerDriver('expansion', { kind: 'spring', stiffness: 220, dampingRatio: 0.7 }, 0);
	ctrl.setDriverTarget('expansion', 1);

	const nodes = [
		{ id: 'play', cx: 100, cy: 50, hw: 64, hh: 48, radii: [48, 48, 48, 48], role: 'accent', merge: 0, press: 0, velocity: 0 },
		{ id: 'prev', cx: 30, cy: 50, hw: 32, hh: 48, radii: [48, 48, 48, 48], role: 'control', merge: 0, press: 0, velocity: 0 }
	];

	// At rest (expansion=0): merge must be 0
	const f0 = ctrl.snapshot(nodes);
	assert.equal(f0.toUniforms().u_merges[0], 0);
	assert.equal(f0.toUniforms().u_compose, 2);

	// Step mid-flight: merge must be > 0 and synced across both nodes
	for (let i = 0; i < 6; i++) ctrl.step(1 / 60);
	const fMid = ctrl.snapshot(nodes);
	const u = fMid.toUniforms();
	assert.equal(u.u_node_count, 2);
	assert.ok(u.u_expansion > 0.1 && u.u_expansion < 0.95, `expected mid-flight expansion, got ${u.u_expansion}`);
	assert.ok(u.u_merges[0] > 10, `expected smooth-union travel merge > 10, got ${u.u_merges[0]}`);
	assert.equal(u.u_roles[0], 2); // accent
	assert.equal(u.u_roles[1], 1); // control
});

test('separate compose mode zeroes merge regardless of travel progress', () => {
	const ctrl = sf.createFieldController({
		compose: 'separate',
		maxNodes: 4,
		merge: { mode: 'travel-bell', radius: 60 }
	});
	ctrl.registerDriver('expansion', { kind: 'linear', durationMs: 100 }, 0);
	ctrl.setDriverTarget('expansion', 1);
	ctrl.step(0.05); // exact midpoint
	const f = ctrl.snapshot([
		{ id: 'a', cx: 0, cy: 0, hw: 20, hh: 20, radii: [0, 0, 0, 0], role: 'control', merge: 25, press: 0, velocity: 0 }
	]);
	assert.equal(f.expansion, 0.5);
	assert.equal(f.toUniforms().u_compose, 0);
	assert.equal(f.toUniforms().u_merges[0], 0);
});

test('instant driver snaps in one step with zero velocity', () => {
	const d = sf.createDriver({ kind: 'instant' }, 0);
	const settled = sf.stepDriver(d, 1, 1 / 60);
	assert.equal(settled, true);
	assert.equal(d.value, 1);
	assert.equal(d.velocity, 0);
});

test('buildThemeShaderSyncPayload resolves relative & home shader paths and returns null when absent', () => {
	assert.equal(ss.buildThemeShaderSyncPayload({}, '/tmp/theme', {}, false), null);

	const rel = ss.buildThemeShaderSyncPayload(
		{
			materialProgram: {
				program: 'shaders/custom.glsl',
				overlay: './shaders/rim.glsl',
				params: { tint_strength: 0.62, glow: [1, 0.5, 0.2, 1] }
			}
		},
		'/home/u/.config/sauce/style/themes/neon',
		{ primaryContainer: '#112233', primary: '#44aaee' },
		false
	);
	assert.equal(rel.program, '/home/u/.config/sauce/style/themes/neon/shaders/custom.glsl');
	assert.equal(rel.overlay, '/home/u/.config/sauce/style/themes/neon/shaders/rim.glsl');
	assert.deepEqual(rel.uniforms.tint_strength, { Float: 0.62 });
	assert.deepEqual(rel.uniforms.glow, { Vec4: [1, 0.5, 0.2, 1] });
	assert.deepEqual(rel.uniforms.light_mode, { Float: 0 });
	assert.ok(rel.uniforms.tint.Vec4[2] > rel.uniforms.tint.Vec4[0]);

	const mgPath = path.join(os.homedir(), '.config/sauce/style/themes/material-glass/theme.json');
	const mg = JSON.parse(fs.readFileSync(mgPath, 'utf8'));
	const mgPayload = ss.buildThemeShaderSyncPayload(mg, path.dirname(mgPath), mg.palette.dark, false);
	assert.equal(mgPayload.program, '~/.config/niri/shaders/material-glass.glsl');
	assert.deepEqual(mgPayload.uniforms.tint_strength, { Float: 0.62 });
});
