import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discoverManifests } from '../tools/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function walkFiles(dir, exts) {
	const out = [];
	if (!fs.existsSync(dir)) return out;
	const walk = (d) => {
		for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, ent.name);
			if (ent.isDirectory()) walk(full);
			else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
		}
	};
	walk(dir);
	return out;
}

test('19. Accessibility & Svelte component hygiene across src/ui/ and src/modules/', () => {
	const svelteFiles = [
		...walkFiles(path.join(root, 'src', 'ui'), ['.svelte']),
		...walkFiles(path.join(root, 'src', 'modules'), ['.svelte'])
	];
	assert.ok(svelteFiles.length >= 60, `Expected >=60 modular Svelte components, found ${svelteFiles.length}`);

	for (const file of svelteFiles) {
		const rel = path.relative(root, file);
		const raw = fs.readFileSync(file, 'utf8');
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

		assert.equal(
			/<box\b[^>]*\bonclick\s*=/is.test(text),
			false,
			`Keyboard-inaccessible clickable <box onclick> found in ${rel}`
		);

		assert.equal(
			/imports\?\.cairo/.test(text),
			false,
			`Legacy pre-ESM imports?.cairo found in ${rel}`
		);
	}

	const matIcon = fs.readFileSync(path.join(root, 'src', 'ui', 'components', 'Icon.svelte'), 'utf8');
	assert.match(matIcon, /accessible-role/);
	assert.match(matIcon, /presentation/);

	const slider = fs.readFileSync(
		path.join(root, 'src', 'ui', 'components', 'Slider.svelte'),
		'utf8'
	);
	assert.match(slider, /accessible-role="slider"/);
	assert.match(slider, /focusable/);

	const seekbar = fs.readFileSync(
		path.join(root, 'src', 'modules', 'media', 'MediaSeekbar.svelte'),
		'utf8'
	);
	assert.match(seekbar, /accessible-role="slider"/);
	assert.match(seekbar, /cancel/);
});

test('20. Strict clean-architecture layer boundaries & manifest-first 1-concept model (no central catalog)', () => {
	assert.equal(fs.existsSync(path.join(root, 'src', 'providers')), false, 'src/providers/ must be removed');
	assert.equal(fs.existsSync(path.join(root, 'src', 'contracts')), false, 'src/contracts/ must be removed');
	assert.equal(fs.existsSync(path.join(root, 'src', 'entries')), false, 'src/entries/ must be removed');
	assert.equal(fs.existsSync(path.join(root, 'src', 'lib')), false, 'src/lib/ must be removed');
	assert.equal(fs.existsSync(path.join(root, 'src', 'modules', 'index.ts')), false, 'src/modules/index.ts must not exist; modules are discovered per-directory via manifest.json');

	// 1. src/gtk/ NEVER imports upward into host/modules/ui (except build plugin reading runtime-bridge)
	const gtkFiles = walkFiles(path.join(root, 'src', 'gtk'), ['.ts', '.js']).filter(
		(f) => !f.endsWith('esbuild-plugin.ts')
	);
	for (const file of gtkFiles) {
		const rel = path.relative(root, file);
		const raw = fs.readFileSync(file, 'utf8');
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
		assert.equal(
			/from\s+['"](?:#(?:host|providers|modules|ui)|\.\.\/\.\.\/(?:host|providers|modules|ui))/.test(text),
			false,
			`Layer violation: ${rel} imports upward out of src/gtk/`
		);
	}

	// 2. src/host/ NEVER imports from modules (and only boot.ts bridges #ui)
	const hostFiles = walkFiles(path.join(root, 'src', 'host'), ['.ts']);
	for (const file of hostFiles) {
		const rel = path.relative(root, file);
		const raw = fs.readFileSync(file, 'utf8');
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
		const pattern =
			rel === 'src/host/boot.ts'
				? /from\s+['"](?:#(?:providers|modules)|\.\.\/(?:providers|modules))/
				: /from\s+['"](?:#(?:providers|modules|ui)|\.\.\/(?:providers|modules|ui))/;
		assert.equal(pattern.test(text), false, `Layer violation: Layer-1 ${rel} imports desktop modules`);
	}

	// 3. src/ui/ NEVER imports from modules
	const uiFiles = walkFiles(path.join(root, 'src', 'ui'), ['.ts', '.svelte']);
	for (const file of uiFiles) {
		const rel = path.relative(root, file);
		const raw = fs.readFileSync(file, 'utf8');
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
		assert.equal(
			/from\s+['"](?:#(?:providers|modules)|\.\.\/\.\.\/(?:providers|modules))/.test(text),
			false,
			`Layer violation: ${rel} imports from modules`
		);
	}
});

test('21. Complete auto-discovered manifest catalog (59 modules across 26 shared capabilities)', async () => {
	const manifests = await discoverManifests(root);
	const serviceCaps = new Set();
	for (const m of manifests) {
		for (const c of m.provides) serviceCaps.add(c);
		assert.ok(m.behaviorFileAbs, `Module "${m.id}" is missing its behavior index file`);
	}
	assert.equal(serviceCaps.size, 26, `Expected 26 shared capabilities, found ${serviceCaps.size}`);
	assert.equal(
		manifests.length,
		59,
		`Expected 59 manifest-backed modules (including browser, strata, oobe, and osk), found ${manifests.length}`
	);
});
