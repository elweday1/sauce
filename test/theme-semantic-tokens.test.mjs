import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const compilerPath = path.resolve('src/host/theme-compiler.ts');
const compilerSrc = fs.readFileSync(compilerPath, 'utf8');

test('theme-compiler always emits semantic status tokens even with custom CSS', () => {
	const ifBlockClose = compilerSrc.indexOf('lines.push(`}`);');
	assert.ok(ifBlockClose > 0, 'Expected closing brace of :root block');

	const requiredTokens = [
		'--shell-error:',
		'--shell-danger:',
		'--shell-danger-bg:',
		'--shell-warning:',
		'--shell-warn-bg:',
		'--shell-success:',
		'--shell-good:',
		'--shell-success-bg:',
		'--shell-info:',
		'--shell-info-bg:'
	];

	for (const tok of requiredTokens) {
		const idx = compilerSrc.indexOf(tok);
		assert.ok(idx > 0, `Missing semantic token ${tok}`);
		const beforeTok = compilerSrc.slice(Math.max(0, idx - 800), idx);
		assert.ok(
			beforeTok.includes('// Always emit semantic status tokens'),
			`Token ${tok} must be emitted unconditionally outside if (!hasCustomCss)`
		);
	}
});

test('theme-compiler emits @define-color shell_primary/secondary/success/primary_container', () => {
	for (const name of ['shell_primary', 'shell_secondary', 'shell_primary_container', 'shell_success']) {
		assert.ok(
			compilerSrc.includes(`@define-color ${name} `),
			`Missing @define-color ${name}`
		);
	}
});

test('surface-material resolver and layer stack exports are wired cleanly', () => {
	const slotsSrc = fs.readFileSync(path.resolve('src/ui/lib/slots.svelte.ts'), 'utf8');
	assert.ok(slotsSrc.includes("'surfaceUnderlay'"), 'Missing surfaceUnderlay primitive slot');
	assert.ok(slotsSrc.includes("'surfaceOverlay'"), 'Missing surfaceOverlay primitive slot');
	assert.ok(slotsSrc.includes('export function resolveLayerStack'), 'Missing resolveLayerStack helper');

	const gskSrc = fs.readFileSync(path.resolve('src/ui/lib/gsk.ts'), 'utf8');
	assert.ok(!gskSrc.includes('surface-material'), 'gsk.ts must stay decoupled from surface-material.ts');
	assert.ok(gskSrc.includes('export function gskStrokeOpposingGradient'), 'Missing pure gskStrokeOpposingGradient helper');
});
