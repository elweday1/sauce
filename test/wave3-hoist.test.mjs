import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import * as svelteCompiler from 'svelte/compiler';

import { hoistStaticGtkProps } from '../src/gtk/renderer/hoist-transform.ts';
import { svelteGjsPlugin } from '../src/gtk/build/esbuild-plugin.ts';
import { compileUserspaceModule } from '../src/host/runtime-compiler.ts';
import {
	SHELL_RUNTIME_ABI_STAMP,
	SHELL_RUNTIME_BRIDGE_VERSION,
	buildRuntimeEsmBridgeCode
} from '../src/host/runtime-bridge.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function hasGjs() {
	const res = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	return res.status === 0;
}

function compileSvelteForGtk(source, options = {}) {
	return svelteCompiler.compile(source, {
		filename: options.filename ?? 'TestComp.svelte',
		generate: 'client',
		dev: options.dev ?? false,
		css: 'external',
		experimental: {
			customRenderer: '#gtk/renderer',
			async: true
		}
	});
}

test('1. Pure static Svelte 5 templates & direct createElement calls hoist frozen props/classes cleanly', async () => {
	const src = `
<vbox spacing={8} hexpand class="card active">
	<label label="Hello" xalign={0} ellipsize="end" wrap max-width-chars={24} class="title" />
	<button label="Press" has-frame={false} class="pill" />
</vbox>
`;
	for (const dev of [false, true]) {
		const compiled = compileSvelteForGtk(src, { dev });
		const hoisted = hoistStaticGtkProps(compiled.js.code);

		assert.equal(hoisted.includes('$.from_tree'), false, `dev=${dev}: $.from_tree must be rewritten`);
		assert.match(hoisted, /const _p\d+ = Object\.freeze\(\{[^}]*hexpand: true[^}]*spacing: 8/);
		assert.match(hoisted, /const _p\d+ = Object\.freeze\(\{[^}]*ellipsize: "end"[^}]*label: "Hello"[^}]*max_width_chars: 24[^}]*wrap: true[^}]*xalign: 0/);
		assert.match(hoisted, /const _p\d+ = Object\.freeze\(\{[^}]*has_frame: false[^}]*label: "Press"/);
		assert.match(hoisted, /const _c\d+ = Object\.freeze\(\["card","active"\]\)/);
		assert.match(hoisted, /createStaticElement/);
		assert.equal(hoisted.includes('$.set_attribute'), false, `dev=${dev}: static set_attribute must be folded`);
		if (dev) {
			assert.match(hoisted, /\$\.add_locations/);
		}

		// Verify hoisted JS parses cleanly as valid ESM
		await esbuild.transform(hoisted, { loader: 'js', format: 'esm' });
	}

	// Idempotency
	const compiledProd = compileSvelteForGtk(src, { dev: false });
	const once = hoistStaticGtkProps(compiledProd.js.code);
	assert.equal(hoistStaticGtkProps(once), once);

	// Direct createElement + setAttribute form
	const directInput = `
import { createElement, setAttribute, insert } from '#gtk/renderer';
function buildRow() {
	const row = createElement('box');
	setAttribute(row, 'orientation', 'horizontal');
	setAttribute(row, 'spacing', 12);
	setAttribute(row, 'hexpand', true);
	setAttribute(row, 'class', 'row primary');
	return row;
}
`;
	const directHoisted = hoistStaticGtkProps(directInput);
	assert.match(directHoisted, /import \{ createElement, setAttribute, insert, createStaticElement \} from '#gtk\/renderer'/);
	assert.match(directHoisted, /const _p0 = Object\.freeze\(\{ hexpand: true, orientation: "horizontal", spacing: 12 \}\);/);
	assert.match(directHoisted, /const _c0 = Object\.freeze\(\["row","primary"\]\);/);
	assert.match(directHoisted, /const row = createStaticElement\("box", _p0, _c0\);/);
	assert.equal(directHoisted.includes('setAttribute(row'), false);
	await esbuild.transform(directHoisted, { loader: 'js', format: 'esm' });
});

test('2. Mixed static + dynamic {val}, event handlers, {@attach}, style, and identifier collision avoidance', async () => {
	const src = `
<script>
	const _p0 = 'user-prop-sentinel';
	const _c0 = 'user-class-sentinel';
	const _ce = 'user-ce-sentinel';
	let { count = 0 } = $props();
	const attachFn = () => {};
	void _p0;
	void _c0;
	void _ce;
</script>
<box
	orientation="vertical"
	spacing={8}
	width-request={count * 10}
	class="row-card"
	style="color: red"
	onclick={() => count++}
	{@attach attachFn}
>
	<label label="StaticLabel" />
	<label>{count}</label>
</box>
`;
	const compiled = compileSvelteForGtk(src);
	const hoisted = hoistStaticGtkProps(compiled.js.code);

	// Collision avoidance: must NOT shadow user's _p0, _c0, _ce
	assert.equal(hoisted.includes('const _p0 = Object.freeze'), false);
	assert.equal(hoisted.includes('const _c0 = Object.freeze'), false);
	assert.equal(hoisted.includes('const _ce = $renderer'), false);
	assert.match(hoisted, /const _ce1 = \$renderer\.createStaticElement/);
	assert.match(hoisted, /const _p1 = Object\.freeze\(\{ orientation: "vertical", spacing: 8 \}\)/);
	assert.match(hoisted, /const _c1 = Object\.freeze\(\["row-card"\]\)/);
	assert.match(hoisted, /const _p2 = Object\.freeze\(\{ label: "StaticLabel" \}\)/);

	// Dynamic props, style, event, and attach MUST remain intact
	assert.match(hoisted, /\$\.set_attribute\(box, 'width-request', count\(\) \* 10\)/);
	assert.match(hoisted, /setAttribute\([^,]+, "style", "color: red"\)/);
	assert.match(hoisted, /\$\.attach\(box, \(\) => attachFn\)/);
	assert.match(hoisted, /\$\.event\('click', box/);
	assert.match(hoisted, /\$\.set_text\(/);
	await esbuild.transform(hoisted, { loader: 'js', format: 'esm' });

	// Direct createElement + dynamic/mount boundary test
	const directMixed = `
function make(dynWidth, onClick, att) {
	const el = createElement('box');
	setAttribute(el, 'spacing', 6);
	setAttribute(el, 'width-request', dynWidth);
	setAttribute(el, 'hexpand', true);
	insert(parent, el, null);
	setAttribute(el, 'vexpand', true);
	attach(el, att);
	addEventListener(el, 'click', onClick);
	return el;
}
`;
	const directOut = hoistStaticGtkProps(directMixed);
	// Only 'spacing' (before dynamic 'width-request') may be hoisted
	assert.match(directOut, /const _p0 = Object\.freeze\(\{ spacing: 6 \}\);/);
	assert.match(directOut, /const el = createStaticElement\("box", _p0, null\);/);
	assert.match(directOut, /setAttribute\(el, 'width-request', dynWidth\);/);
	assert.match(directOut, /setAttribute\(el, 'hexpand', true\);/);
	assert.match(directOut, /setAttribute\(el, 'vexpand', true\);/);
});

test('3. Whitespace, class token dedupe, margin shorthand canonicalization, and constant pool dedupe', () => {
	const src = `
<box class="   card   active   card  " margin-x={12} margin-y={6} />
<box class="card active" margin-start={12} margin-end={12} margin-top={6} margin-bottom={6} />
<box class="   " />
<box class={"  solo   "} />
`;
	const compiled = compileSvelteForGtk(src);
	const hoisted = hoistStaticGtkProps(compiled.js.code);

	const propDecls = hoisted.match(/const _p\d+ = Object\.freeze\([^\n]+\);/g) ?? [];
	const classDecls = hoisted.match(/const _c\d+ = Object\.freeze\([^\n]+\);/g) ?? [];

	assert.equal(propDecls.length, 1, `Expected deduplicated _p0 across equivalent margin props, got: ${propDecls.join('\n')}`);
	assert.equal(
		propDecls[0],
		'const _p0 = Object.freeze({ margin_bottom: 6, margin_end: 12, margin_start: 12, margin_top: 6 });'
	);

	assert.equal(classDecls.length, 2, `Expected 2 unique class arrays (card+active and solo), got: ${classDecls.join('\n')}`);
	assert.equal(classDecls[0], 'const _c0 = Object.freeze(["card","active"]);');
	assert.equal(classDecls[1], 'const _c1 = Object.freeze(["solo"]);');
	assert.equal(hoisted.includes('$.set_class'), false);
});

test('4. Strict whitelist leaves deferred, layout-slot, ARIA, tooltip, cursor, and non-ctor props unhoisted', async () => {
	const src = `
<grid column-spacing={4} row-spacing={6}>
	<box
		type="start"
		area="main"
		place="end"
		child-type="header"
		col={1}
		row={2}
		colspan={2}
		rowspan={1}
		grid-width={2}
		grid-height={1}
		stack-name="home"
		stack-title="Home"
		stack-icon="go-home-symbolic"
		tab-title="HomeTab"
		tab-label="TabLabel"
		icon="custom-icon"
		tooltip="Helpful tip"
		tooltip-text="Extra tip"
		cursor="pointer"
		accessible-role="button"
		aria-label="Action Box"
		dir="ltr"
		style="padding: 4px"
		spacing={10}
		class="slot-box"
	/>
	<revealer transition-type="slide-down" transition-duration={0} reveal-child>
		<adw-actionrow title="Audio & Video" subtitle="Stereo & Mono" hexpand />
	</revealer>
	<gsk-canvas class="meter" hexpand height-request={14} />
	<window class="popup" layer="overlay" decorated={false} width-request={320} />
</grid>
`;
	const compiled = compileSvelteForGtk(src);
	const hoisted = hoistStaticGtkProps(compiled.js.code);

	// Whitelisted props ARE hoisted
	assert.match(hoisted, /column_spacing: 4, row_spacing: 6/);
	assert.match(hoisted, /Object\.freeze\(\{ spacing: 10 \}\)/);
	assert.match(hoisted, /Object\.freeze\(\{ reveal_child: true, transition_duration: 1 \}\)/);
	assert.match(hoisted, /Object\.freeze\(\["slot-box"\]\)/);
	assert.match(hoisted, /Object\.freeze\(\["meter"\]\)/);
	assert.match(hoisted, /Object\.freeze\(\["popup"\]\)/);

	// Forbidden keys MUST NEVER appear inside any Object.freeze({...}) prop bag
	const frozenPropLines = hoisted.match(/const _p\d+ = Object\.freeze\(\{[^\n]+\}\);/g) ?? [];
	const combinedFrozenProps = frozenPropLines.join('\n');
	for (const forbidden of [
		'type',
		'area',
		'place',
		'child_type',
		'child-type',
		'col',
		'row',
		'colspan',
		'rowspan',
		'grid_width',
		'grid_height',
		'stack_name',
		'stack_title',
		'stack_icon',
		'tab_title',
		'tab_label',
		'icon',
		'tooltip',
		'tooltip_text',
		'cursor',
		'accessible_role',
		'aria_label',
		'dir',
		'style',
		'transition_type',
		'title',
		'subtitle',
		'layer',
		'decorated'
	]) {
		assert.equal(
			new RegExp(`\\b${forbidden}\\s*:`).test(combinedFrozenProps),
			false,
			`Forbidden prop "${forbidden}" was hoisted into ${combinedFrozenProps}`
		);
	}

	// Non-ctor props on <gsk-canvas> and <window> must NOT be hoisted
	assert.match(hoisted, /setAttribute\([^,]+,\s*"hexpand",\s*""\)/);
	assert.match(hoisted, /\$\.set_attribute\([^,]+,\s*'height-request',\s*14\)/);
	assert.match(hoisted, /\$\.set_attribute\([^,]+,\s*'width-request',\s*320\)/);
	assert.match(hoisted, /setAttribute\([^,]+,\s*"tooltip",\s*"Helpful tip"\)/);
	assert.match(hoisted, /setAttribute\([^,]+,\s*"cursor",\s*"pointer"\)/);
	assert.match(hoisted, /setAttribute\([^,]+,\s*"accessible-role",\s*"button"\)/);
	assert.match(hoisted, /setAttribute\([^,]+,\s*"title",\s*"Audio & Video"\)/);
	assert.match(hoisted, /\$\.set_attribute\([^,]+,\s*'col',\s*1\)/);

	await esbuild.transform(hoisted, { loader: 'js', format: 'esm' });
});

test('5. Build (esbuild-plugin.ts) vs HMR (runtime-compiler.ts) parity & #gtk/renderer bridge export', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-wave3-parity-'));
	const modDir = path.join(tmpDir, 'mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const compPath = path.join(modDir, 'Card.svelte');

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'parity-mod', apiVersion: 1 })
		);
		const svelteSrc = `<script>
	let { labelText = 'Item' } = $props();
</script>
<box orientation="vertical" spacing={8} hexpand class="card active">
	<label label="Title" xalign={0} wrap class="title" />
	<button has-frame={false} tooltip="Click me">{labelText}</button>
</box>
`;
		await fs.writeFile(compPath, svelteSrc, 'utf8');
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			`import Card from './Card.svelte';\nexport default { Card };\n`
		);

		// 1. Run esbuild-plugin.ts onLoad handler directly (raw compiled JS before bundling)
		let capturedOnLoad = null;
		const plugin = svelteGjsPlugin({ dev: false, injectCss: false });
		plugin.setup({
			onResolve() {},
			onLoad(opts, fn) {
				if (String(opts.filter) === String(/\.svelte$/)) {
					capturedOnLoad = fn;
				}
			}
		});
		assert.ok(capturedOnLoad, 'svelteGjsPlugin must register .svelte onLoad handler');
		const buildLoaded = await capturedOnLoad({ path: compPath });

		// 2. Run runtime-compiler.ts compileUserspaceModule on the exact same component
		const runtimeRes = await compileUserspaceModule({
			moduleId: 'parity-mod',
			moduleDir: modDir,
			cacheDir,
			dev: false,
			loadCompiler: async () => svelteCompiler
		});
		assert.equal(runtimeRes.compiled, true);
		const runtimeCompiled = await fs.readFile(path.join(modDir, '..', 'cache', 'parity-mod', 'Card.svelte.mjs'), 'utf8');

		// Strip specifier rewrites from runtimeCompiled so the hoisted body can be compared byte-for-byte
		const runtimeNormalized = runtimeCompiled
			.replace(/"\.\.\/_bridge\/__gtk__renderer\.mjs"/g, `'#gtk/renderer'`)
			.replace(/"\.\.\/_bridge\/svelte__internal__flags__custom-renderer\.mjs"/g, `'svelte/internal/flags/custom-renderer'`)
			.replace(/"\.\.\/_bridge\/svelte__internal__disclose-version\.mjs"/g, `'svelte/internal/disclose-version'`)
			.replace(/"\.\.\/_bridge\/svelte__internal__flags__legacy\.mjs"/g, `'svelte/internal/flags/legacy'`)
			.replace(/"\.\.\/_bridge\/svelte__internal__client\.mjs"/g, `'svelte/internal/client'`);

		assert.equal(
			buildLoaded.contents,
			runtimeNormalized,
			'esbuild-plugin.ts and runtime-compiler.ts must produce byte-identical hoisted output'
		);

		// 3. Verify runtime-bridge exposes createStaticElement and assignStaticNodes when #gtk/renderer exports them
		const bridgeCode = buildRuntimeEsmBridgeCode('#gtk/renderer', [
			'default',
			'renderer',
			'createStaticElement',
			'assignStaticNodes',
			'createRootNode'
		]);
		assert.match(bridgeCode, /export\s+\{\s*__exp_\d+\s+as\s+createStaticElement\s*\};/);
		assert.match(bridgeCode, /export\s+\{\s*__exp_\d+\s+as\s+assignStaticNodes\s*\};/);

		// 4. Verify src/gtk/renderer/index.ts & src/gtk/index.ts both re-export createStaticElement and assignStaticNodes
		const rendererIndexSrc = await fs.readFile(path.join(root, 'src/gtk/renderer/index.ts'), 'utf8');
		const gtkIndexSrc = await fs.readFile(path.join(root, 'src/gtk/index.ts'), 'utf8');
		assert.match(rendererIndexSrc, /\bcreateStaticElement\b/);
		assert.match(rendererIndexSrc, /\bassignStaticNodes\b/);
		assert.match(gtkIndexSrc, /\bcreateStaticElement\b/);
		assert.match(gtkIndexSrc, /\bassignStaticNodes\b/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('6. Real GJS (gjs -m) GTK4 widget parity & 12,000-widget mount benchmark', async (t) => {
	if (!hasGjs()) {
		t.skip('gjs binary not available in environment');
		return;
	}

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-wave3-gjs-'));
	const bundlePath = path.join(tmpDir, 'renderer-and-svelte.mjs');
	const svelteCompPath = path.join(tmpDir, 'StaticRow.svelte');
	const compiledCompPath = path.join(tmpDir, 'StaticRow.compiled.mjs');
	const unhoistedCompPath = path.join(tmpDir, 'StaticRow.unhoisted.mjs');
	const driverPath = path.join(tmpDir, 'bench-driver.mjs');

	try {
		// Compile a real Svelte 5 component through hoistStaticGtkProps to verify end-to-end Svelte mounting in GJS
		const rowSource = `<script>
	let { title = 'Row', tip = 'Details' } = $props();
</script>
<box orientation="horizontal" spacing={8} hexpand valign="center" margin-x={12} class="  row-card  active  row-card ">
	<image icon-name="audio-volume-high-symbolic" pixel-size={16} class="row-icon" />
	<label label={title} xalign={0} ellipsize="end" wrap max-width-chars={24} class="row-label" />
	<button label="Go" has-frame={false} tooltip={tip} class="row-btn" />
</box>
`;
		const compiledRow = compileSvelteForGtk(rowSource, { filename: svelteCompPath });
		const hoistedRowJs = hoistStaticGtkProps(compiledRow.js.code);
		await fs.writeFile(unhoistedCompPath, compiledRow.js.code, 'utf8');
		await fs.writeFile(compiledCompPath, hoistedRowJs, 'utf8');

		// Bundle GTK renderer + Svelte 5 runtime + compiled component into a GJS ESM bundle
		await esbuild.build({
			stdin: {
				contents: `
					import '../src/gtk/runtime/polyfills.ts';
					export * from '../src/gtk/index.ts';
					export * as svelteClient from 'svelte/internal/client';
					export { default as StaticRow } from ${JSON.stringify(compiledCompPath)};
					export { default as StaticRowUnhoisted } from ${JSON.stringify(unhoistedCompPath)};
				`,
				resolveDir: path.join(root, 'test'),
				loader: 'ts',
				sourcefile: path.join(tmpDir, '__entry__.ts')
			},
			outfile: bundlePath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['svelte', 'module', 'main'],
			conditions: ['svelte-custom-renderer', 'browser', 'module', 'import', 'default'],
			external: ['gi://*', 'system', 'cairo', 'gettext'],
			plugins: [
				{
					name: 'alias-gtk-renderer',
					setup(build) {
						build.onResolve({ filter: /^svelte(\/.*)?$/ }, async (args) => {
							if (args.pluginData?.svelteDeduped) return null;
							const resolved = await build.resolve(args.path, {
								resolveDir: root,
								kind: args.kind,
								pluginData: { svelteDeduped: true }
							});
							return resolved.errors.length === 0 ? { path: resolved.path } : null;
						});
						build.onResolve({ filter: /^#gtk\/renderer$/ }, () => ({
							path: path.join(root, 'src/gtk/renderer/index.ts')
						}));
						build.onResolve({ filter: /^#gtk\/css$/ }, () => ({
							path: path.join(root, 'src/gtk/css/index.ts')
						}));
						build.onResolve({ filter: /^#gtk$/ }, () => ({
							path: path.join(root, 'src/gtk/index.ts')
						}));
					}
				}
			]
		});

		const driverCode = `
import system from 'system';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import Adw from 'gi://Adw?version=1';

import {
	registerGINamespace,
	renderer,
	createStaticElement,
	createRootNode,
	mountGtk,
	setBackend,
	resetBackend,
	StaticRow,
	StaticRowUnhoisted
} from ${JSON.stringify(pathToFileURL(bundlePath).href)};

registerGINamespace('Gtk', Gtk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('GLib', GLib);
registerGINamespace('GObject', GObject);
registerGINamespace('Gio', Gio);
registerGINamespace('Pango', Pango);
registerGINamespace('Adw', Adw);

const hasDisplay = Boolean(GLib.getenv('WAYLAND_DISPLAY') || GLib.getenv('DISPLAY'));
if (!hasDisplay || !Gtk.init_check()) {
	print('BENCH_SKIP:' + JSON.stringify({ reason: 'no-display' }));
	imports.system.exit(0);
}

function assertEq(actual, expected, msg) {
	if (actual !== expected) {
		throw new Error(msg + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
	}
}
function assertArrayEq(actual, expected, msg) {
	const a = Array.from(actual);
	if (a.length !== expected.length || a.some((v, i) => v !== expected[i])) {
		throw new Error(msg + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(a));
	}
}

// 1. Parity check: createElement+setAttribute vs createStaticElement across diverse GTK4 widgets
const hostSlow = renderer.createElement('box');
const hostFast = createStaticElement('box', null, null);

function buildParitySample(makeEl, applyAttr, rootBox) {
	const card = makeEl('vbox', { spacing: 8, hexpand: true, margin_x: 10, margin_y: 4, valign: 'center' }, ['card', 'active']);
	const lbl = makeEl('label', { label: 'Hello', xalign: 0, ellipsize: 'end', wrap: true, max_width_chars: 24 }, ['title']);
	const btn = makeEl('button', { label: 'Click', has_frame: false, disabled: false }, ['pill']);
	const tog = makeEl('togglebutton', { label: 'Tog', checked: true }, null);
	const img = makeEl('image', { icon_name: 'audio-volume-high-symbolic', pixel_size: 16 }, null);
	const rev = makeEl('revealer', { reveal_child: true, transition_duration: 0 }, null);
	const grid = makeEl('grid', { column_spacing: 6, row_spacing: 4 }, null);

	applyAttr(card, 'tooltip', 'Card Tip');
	renderer.insert(card, lbl, null);
	renderer.insert(card, btn, null);
	renderer.insert(card, tog, null);
	renderer.insert(card, img, null);
	renderer.insert(card, rev, null);
	renderer.insert(card, grid, null);
	renderer.insert(rootBox, card, null);
	return { card, lbl, btn, tog, img, rev, grid };
}

const slowRefs = buildParitySample(
	(tag, props, classes) => {
		const el = renderer.createElement(tag);
		if (props) {
			for (const [k, v] of Object.entries(props)) {
				renderer.setAttribute(el, k, v);
			}
		}
		if (classes) {
			renderer.setAttribute(el, 'class', classes.join(' '));
		}
		return el;
	},
	(el, k, v) => renderer.setAttribute(el, k, v),
	hostSlow
);

const pCard = Object.freeze({ spacing: 8, hexpand: true, margin_x: 10, margin_y: 4, valign: 'center' });
const cCard = Object.freeze(['card', 'active']);
const pLbl = Object.freeze({ label: 'Hello', xalign: 0, ellipsize: 'end', wrap: true, max_width_chars: 24 });
const cLbl = Object.freeze(['title']);
const pBtn = Object.freeze({ label: 'Click', has_frame: false, disabled: false });
const cBtn = Object.freeze(['pill']);
const pTog = Object.freeze({ label: 'Tog', checked: true });
const pImg = Object.freeze({ icon_name: 'audio-volume-high-symbolic', pixel_size: 16 });
const pRev = Object.freeze({ reveal_child: true, transition_duration: 0 });
const pGrid = Object.freeze({ column_spacing: 6, row_spacing: 4 });
const staticByTag = new Map([
	['vbox', [pCard, cCard]],
	['label', [pLbl, cLbl]],
	['button', [pBtn, cBtn]],
	['togglebutton', [pTog, null]],
	['image', [pImg, null]],
	['revealer', [pRev, null]],
	['grid', [pGrid, null]]
]);

const fastRefs = buildParitySample(
	(tag) => {
		const [p, c] = staticByTag.get(tag);
		return createStaticElement(tag, p, c);
	},
	(el, k, v) => renderer.setAttribute(el, k, v),
	hostFast
);

// Assert exact GTK4 widget property parity
assertEq(fastRefs.card.widget.get_orientation(), slowRefs.card.widget.get_orientation(), 'vbox orientation');
assertEq(fastRefs.card.widget.get_spacing(), slowRefs.card.widget.get_spacing(), 'vbox spacing');
assertEq(fastRefs.card.widget.get_hexpand(), slowRefs.card.widget.get_hexpand(), 'vbox hexpand');
assertEq(fastRefs.card.widget.get_margin_start(), slowRefs.card.widget.get_margin_start(), 'vbox margin_start');
assertEq(fastRefs.card.widget.get_margin_top(), slowRefs.card.widget.get_margin_top(), 'vbox margin_top');
assertEq(fastRefs.card.widget.get_valign(), slowRefs.card.widget.get_valign(), 'vbox valign');
assertEq(fastRefs.card.widget.get_tooltip_text(), slowRefs.card.widget.get_tooltip_text(), 'vbox tooltip');
assertArrayEq(fastRefs.card.widget.get_css_classes(), slowRefs.card.widget.get_css_classes(), 'vbox classes');

assertEq(fastRefs.lbl.widget.get_label(), slowRefs.lbl.widget.get_label(), 'label text');
assertEq(fastRefs.lbl.widget.get_xalign(), slowRefs.lbl.widget.get_xalign(), 'label xalign');
assertEq(fastRefs.lbl.widget.get_ellipsize(), slowRefs.lbl.widget.get_ellipsize(), 'label ellipsize');
assertEq(fastRefs.lbl.widget.get_wrap(), slowRefs.lbl.widget.get_wrap(), 'label wrap');
assertEq(fastRefs.lbl.widget.get_max_width_chars(), slowRefs.lbl.widget.get_max_width_chars(), 'label max_width_chars');
assertArrayEq(fastRefs.lbl.widget.get_css_classes(), slowRefs.lbl.widget.get_css_classes(), 'label classes');

assertEq(fastRefs.btn.widget.get_label(), slowRefs.btn.widget.get_label(), 'button label');
assertEq(fastRefs.btn.widget.get_has_frame(), slowRefs.btn.widget.get_has_frame(), 'button has_frame');
assertEq(fastRefs.btn.widget.get_sensitive(), slowRefs.btn.widget.get_sensitive(), 'button sensitive');
assertEq(fastRefs.btn.widget.get_cursor()?.get_name(), 'pointer', 'button interactive cursor');
assertArrayEq(fastRefs.btn.widget.get_css_classes(), slowRefs.btn.widget.get_css_classes(), 'button classes');

assertEq(fastRefs.tog.widget.get_active(), slowRefs.tog.widget.get_active(), 'toggle active');
assertEq(fastRefs.img.widget.get_icon_name(), slowRefs.img.widget.get_icon_name(), 'image icon_name');
assertEq(fastRefs.img.widget.get_pixel_size(), slowRefs.img.widget.get_pixel_size(), 'image pixel_size');
assertEq(fastRefs.rev.widget.get_reveal_child(), slowRefs.rev.widget.get_reveal_child(), 'revealer reveal_child');
assertEq(fastRefs.rev.widget.get_transition_duration(), 1, 'revealer duration clamped to 1');
assertEq(fastRefs.grid.widget.get_column_spacing(), slowRefs.grid.widget.get_column_spacing(), 'grid col spacing');
assertEq(fastRefs.grid.widget.get_row_spacing(), slowRefs.grid.widget.get_row_spacing(), 'grid row spacing');

// Verify attribute store & fallback props on createStaticElement
const fallbackEl = createStaticElement('box', { spacing: 14, cursor: 'pointer', 'accessible-role': 'group' }, ['x']);
assertEq(renderer.hasAttribute(fallbackEl, 'spacing'), true, 'hasAttribute static');
assertEq(renderer.getAttribute(fallbackEl, 'spacing'), 14, 'getAttribute static');
assertEq(fallbackEl.widget.get_spacing(), 14, 'fallbackEl spacing');
assertEq(fallbackEl.widget.get_cursor()?.get_name(), 'pointer', 'fallbackEl explicit cursor');

// Verify compiled + hoisted Svelte 5 component mounts cleanly in GJS GTK4
const svelteHost = new Gtk.Box();
const mountedRow = mountGtk(StaticRow, {
	target: svelteHost,
	props: { title: 'Audio Output', tip: 'Select device' }
});
const rowWidget = svelteHost.get_first_child();
assertEq(rowWidget instanceof Gtk.Box, true, 'mounted Svelte StaticRow creates Gtk.Box');
assertEq(rowWidget.get_spacing(), 8, 'mounted Svelte row spacing');
assertEq(rowWidget.get_margin_start(), 12, 'mounted Svelte row margin_x');
assertEq(rowWidget.get_css_classes().includes('row-card'), true, 'mounted Svelte row class row-card');
assertEq(rowWidget.get_css_classes().includes('active'), true, 'mounted Svelte row class active');
const firstChild = rowWidget.get_first_child();
assertEq(firstChild instanceof Gtk.Image, true, 'mounted Svelte child 1 is Gtk.Image');
assertEq(firstChild.get_pixel_size(), 16, 'mounted Svelte child 1 pixel_size');
const secondChild = firstChild.get_next_sibling();
assertEq(secondChild instanceof Gtk.Label, true, 'mounted Svelte child 2 is Gtk.Label');
assertEq(secondChild.get_label(), 'Audio Output', 'mounted Svelte child 2 dynamic label');
assertEq(secondChild.get_xalign(), 0, 'mounted Svelte child 2 static xalign');
const thirdChild = secondChild.get_next_sibling();
assertEq(thirdChild instanceof Gtk.Button, true, 'mounted Svelte child 3 is Gtk.Button');
assertEq(thirdChild.get_tooltip_text(), 'Select device', 'mounted Svelte child 3 unhoisted tooltip');
mountedRow.unmount();

// 2. Benchmark across 12,000 real GTK4 widgets (3,000 rows x 4 widgets)
const ROWS = 3000;
const WIDGETS_PER_ROW = 4;
const TOTAL_WIDGETS = ROWS * WIDGETS_PER_ROW;

const bpBox = Object.freeze({ orientation: 'horizontal', spacing: 8, hexpand: true, valign: 'center', margin_start: 12, margin_end: 12 });
const bcBox = Object.freeze(['row-card', 'active']);
const bpImg = Object.freeze({ icon_name: 'audio-volume-high-symbolic', pixel_size: 16 });
const bcImg = Object.freeze(['row-icon']);
const bpLbl = Object.freeze({ label: 'Static Row Title', xalign: 0, ellipsize: 'end', wrap: false, max_width_chars: 28 });
const bcLbl = Object.freeze(['row-title']);
const bpBtn = Object.freeze({ label: 'Open', has_frame: false });
const bcBtn = Object.freeze(['row-action']);

function runSlowAttach(rows) {
	const parent = renderer.createElement('box');
	for (let i = 0; i < rows; i++) {
		const row = renderer.createElement('box');
		renderer.setAttribute(row, 'orientation', 'horizontal');
		renderer.setAttribute(row, 'spacing', 8);
		renderer.setAttribute(row, 'hexpand', true);
		renderer.setAttribute(row, 'valign', 'center');
		renderer.setAttribute(row, 'margin-x', 12);
		renderer.setAttribute(row, 'class', 'row-card active');

		const img = renderer.createElement('image');
		renderer.setAttribute(img, 'icon-name', 'audio-volume-high-symbolic');
		renderer.setAttribute(img, 'pixel-size', 16);
		renderer.setAttribute(img, 'class', 'row-icon');
		renderer.insert(row, img, null);

		const lbl = renderer.createElement('label');
		renderer.setAttribute(lbl, 'label', 'Static Row Title');
		renderer.setAttribute(lbl, 'xalign', 0);
		renderer.setAttribute(lbl, 'ellipsize', 'end');
		renderer.setAttribute(lbl, 'wrap', false);
		renderer.setAttribute(lbl, 'max-width-chars', 28);
		renderer.setAttribute(lbl, 'class', 'row-title');
		renderer.insert(row, lbl, null);

		const btn = renderer.createElement('button');
		renderer.setAttribute(btn, 'label', 'Open');
		renderer.setAttribute(btn, 'has-frame', false);
		renderer.setAttribute(btn, 'class', 'row-action');
		renderer.insert(row, btn, null);

		renderer.insert(parent, row, null);
	}
	return parent;
}

function runFastAttach(rows) {
	const parent = createStaticElement('box', null, null);
	for (let i = 0; i < rows; i++) {
		const row = createStaticElement('box', bpBox, bcBox);
		const img = createStaticElement('image', bpImg, bcImg);
		renderer.insert(row, img, null);
		const lbl = createStaticElement('label', bpLbl, bcLbl);
		renderer.insert(row, lbl, null);
		const btn = createStaticElement('button', bpBtn, bcBtn);
		renderer.insert(row, btn, null);
		renderer.insert(parent, row, null);
	}
	return parent;
}

function runSlowNodeOnly(rows) {
	let last = null;
	for (let i = 0; i < rows; i++) {
		const row = renderer.createElement('box');
		renderer.setAttribute(row, 'orientation', 'horizontal');
		renderer.setAttribute(row, 'spacing', 8);
		renderer.setAttribute(row, 'hexpand', true);
		renderer.setAttribute(row, 'valign', 'center');
		renderer.setAttribute(row, 'margin-x', 12);
		renderer.setAttribute(row, 'class', 'row-card active');

		const img = renderer.createElement('image');
		renderer.setAttribute(img, 'icon-name', 'audio-volume-high-symbolic');
		renderer.setAttribute(img, 'pixel-size', 16);
		renderer.setAttribute(img, 'class', 'row-icon');

		const lbl = renderer.createElement('label');
		renderer.setAttribute(lbl, 'label', 'Static Row Title');
		renderer.setAttribute(lbl, 'xalign', 0);
		renderer.setAttribute(lbl, 'ellipsize', 'end');
		renderer.setAttribute(lbl, 'wrap', false);
		renderer.setAttribute(lbl, 'max-width-chars', 28);
		renderer.setAttribute(lbl, 'class', 'row-title');

		const btn = renderer.createElement('button');
		renderer.setAttribute(btn, 'label', 'Open');
		renderer.setAttribute(btn, 'has-frame', false);
		renderer.setAttribute(btn, 'class', 'row-action');
		last = btn;
	}
	return last;
}

function runFastNodeOnly(rows) {
	let last = null;
	for (let i = 0; i < rows; i++) {
		createStaticElement('box', bpBox, bcBox);
		createStaticElement('image', bpImg, bcImg);
		createStaticElement('label', bpLbl, bcLbl);
		last = createStaticElement('button', bpBtn, bcBtn);
	}
	return last;
}

// Warmup JIT & GI caches
runSlowAttach(100);
runFastAttach(100);
runSlowNodeOnly(100);
runFastNodeOnly(100);

function median(arr) {
	const sorted = [...arr].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

const slowNodeSamples = [];
const fastNodeSamples = [];
const slowMountSamples = [];
const fastMountSamples = [];

for (let r = 0; r < 3; r++) {
	system.gc();
	const t0NodeSlow = GLib.get_monotonic_time();
	runSlowNodeOnly(ROWS);
	slowNodeSamples.push((GLib.get_monotonic_time() - t0NodeSlow) / 1000);

	system.gc();
	const t0NodeFast = GLib.get_monotonic_time();
	runFastNodeOnly(ROWS);
	fastNodeSamples.push((GLib.get_monotonic_time() - t0NodeFast) / 1000);

	system.gc();
	const t0MountSlow = GLib.get_monotonic_time();
	let pSlow = runSlowAttach(ROWS);
	slowMountSamples.push((GLib.get_monotonic_time() - t0MountSlow) / 1000);
	pSlow = null;

	system.gc();
	const t0MountFast = GLib.get_monotonic_time();
	let pFast = runFastAttach(ROWS);
	fastMountSamples.push((GLib.get_monotonic_time() - t0MountFast) / 1000);
	pFast = null;
}

// Pure-static Svelte component mount benchmark (unhoisted $.from_tree vs hoisted createStaticElement)
function benchSvelteRows(Comp, count) {
	const box = new Gtk.Box();
	const mounted = [];
	for (let i = 0; i < count; i++) {
		mounted.push(mountGtk(Comp, { target: box, props: { title: 'Item', tip: 'Info' } }));
	}
	for (let i = 0; i < mounted.length; i++) mounted[i].unmount();
}
benchSvelteRows(StaticRowUnhoisted, 25);
benchSvelteRows(StaticRow, 25);

const svelteUnhoistedSamples = [];
const svelteHoistedSamples = [];
for (let r = 0; r < 3; r++) {
	system.gc();
	const ts0 = GLib.get_monotonic_time();
	benchSvelteRows(StaticRowUnhoisted, 1000);
	svelteUnhoistedSamples.push((GLib.get_monotonic_time() - ts0) / 1000);

	system.gc();
	const ts1 = GLib.get_monotonic_time();
	benchSvelteRows(StaticRow, 1000);
	svelteHoistedSamples.push((GLib.get_monotonic_time() - ts1) / 1000);
}

const slowNodeMs = median(slowNodeSamples);
const fastNodeMs = median(fastNodeSamples);
const slowMountMs = median(slowMountSamples);
const fastMountMs = median(fastMountSamples);
const svelteUnhoistedMs = median(svelteUnhoistedSamples);
const svelteHoistedMs = median(svelteHoistedSamples);

print('WAVE3_GJS_BENCH:' + JSON.stringify({
	widgets: TOTAL_WIDGETS,
	slowNodeMs: Number(slowNodeMs.toFixed(2)),
	fastNodeMs: Number(fastNodeMs.toFixed(2)),
	nodeSpeedup: Number((slowNodeMs / fastNodeMs).toFixed(2)),
	slowMountMs: Number(slowMountMs.toFixed(2)),
	fastMountMs: Number(fastMountMs.toFixed(2)),
	mountSpeedup: Number((slowMountMs / fastMountMs).toFixed(2)),
	svelteWidgets: 4000,
	svelteUnhoistedMs: Number(svelteUnhoistedMs.toFixed(2)),
	svelteHoistedMs: Number(svelteHoistedMs.toFixed(2)),
	svelteSpeedup: Number((svelteUnhoistedMs / svelteHoistedMs).toFixed(2))
}));
`;
		await fs.writeFile(driverPath, driverCode, 'utf8');

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 30000,
			env: { ...process.env, LD_PRELOAD: '', G_DEBUG: '' }
		});
		assert.equal(
			res.status,
			0,
			`gjs -m exited ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
		);
		assert.doesNotMatch(
			String(res.stderr || ''),
			/(CRITICAL|WARNING \*\*:|assertion .* failed|TypeError|SyntaxError|ReferenceError)/i,
			`Unexpected GLib/GTK/GJS stderr:\n${res.stderr}`
		);

		const skipLine = String(res.stdout || '')
			.split('\n')
			.find((l) => l.startsWith('BENCH_SKIP:'));
		if (skipLine) {
			t.skip(`GTK display unavailable in GJS: ${skipLine}`);
			return;
		}

		const benchLine = String(res.stdout || '')
			.split('\n')
			.find((l) => l.startsWith('WAVE3_GJS_BENCH:'));
		assert.ok(benchLine, `Missing WAVE3_GJS_BENCH marker in stdout:\n${res.stdout}`);

		const metrics = JSON.parse(benchLine.slice('WAVE3_GJS_BENCH:'.length));
		t.diagnostic(
			`GJS 12k benchmark: node-only ${metrics.slowNodeMs}ms -> ${metrics.fastNodeMs}ms (${metrics.nodeSpeedup}x); full GTK4 mount ${metrics.slowMountMs}ms -> ${metrics.fastMountMs}ms (${metrics.mountSpeedup}x); Svelte 4k widgets ${metrics.svelteUnhoistedMs}ms -> ${metrics.svelteHoistedMs}ms (${metrics.svelteSpeedup}x)`
		);
		assert.equal(metrics.widgets, 12000);
		assert.ok(metrics.fastNodeMs < metrics.slowNodeMs, `Expected fastNodeMs (${metrics.fastNodeMs}) < slowNodeMs (${metrics.slowNodeMs})`);
		assert.ok(metrics.fastMountMs < metrics.slowMountMs, `Expected fastMountMs (${metrics.fastMountMs}) < slowMountMs (${metrics.slowMountMs})`);
		assert.ok(metrics.svelteHoistedMs <= metrics.svelteUnhoistedMs, `Expected svelteHoistedMs (${metrics.svelteHoistedMs}) <= svelteUnhoistedMs (${metrics.svelteUnhoistedMs})`);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('7. Frozen ESM bridge active_effect=null detaches replaced {#if} branches cleanly via assignStaticNodes', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-wave3-bridge-nodes-'));
	const modDir = path.join(tmpDir, 'mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const runtimeBundlePath = path.join(tmpDir, 'runtime.mjs');

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'branch-mod', apiVersion: 1 })
		);
		await fs.writeFile(
			path.join(modDir, 'BranchHost.svelte'),
			`<script>
				let ready = $state(false);
				export function setReady(next) {
					ready = next;
				}
			</script>
			{#if ready}
				<box class="live-box">
					<label label="Live Indicator" />
				</box>
			{:else}
				<label label="Loading Privacy Indicators..." />
			{/if}
			{#if ready}
				<label label="First Live" />
				<label label="Second Live" />
			{:else}
				<label label="Fallback A" />
				<label label="Fallback B" />
			{/if}
			`,
			'utf8'
		);
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			`import BranchHost from './BranchHost.svelte';\nexport default BranchHost;\n`,
			'utf8'
		);

		// Bundle the client-mode Svelte 5 runtime + renderer for headless Node execution
		await esbuild.build({
			stdin: {
				contents: `
					import '../src/gtk/runtime/polyfills.ts';
					export * as svelte from 'svelte';
					export * as svelteClient from 'svelte/internal/client';
					export * as svelteDisclose from 'svelte/internal/disclose-version';
					export * as svelteFlagsRenderer from 'svelte/internal/flags/custom-renderer';
					export * as gtk from '../src/gtk/index.ts';
					export * as gtkRenderer from '../src/gtk/renderer/index.ts';
					export * as gtkCss from '../src/gtk/css/index.ts';
				`,
				resolveDir: path.join(root, 'test'),
				loader: 'ts',
				sourcefile: path.join(tmpDir, '__rt_entry__.ts')
			},
			outfile: runtimeBundlePath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['svelte', 'module', 'main'],
			conditions: ['svelte-custom-renderer', 'browser', 'module', 'import', 'default'],
			external: ['gi://*', 'system', 'cairo', 'gettext'],
			plugins: [
				{
					name: 'resolve-svelte-client',
					setup(build) {
						build.onResolve({ filter: /^svelte(\/.*)?$/ }, async (args) => {
							if (args.pluginData?.svelteDeduped) return null;
							const resolved = await build.resolve(args.path, {
								resolveDir: root,
								kind: args.kind,
								pluginData: { svelteDeduped: true }
							});
							return resolved.errors.length === 0 ? { path: resolved.path } : null;
						});
					}
				}
			]
		});

		const rtBundle = await import(pathToFileURL(runtimeBundlePath).href);
		const prevRuntime = globalThis.__SHELL_RUNTIME__;
		globalThis.__SHELL_RUNTIME__ = {
			bridgeVersion: SHELL_RUNTIME_BRIDGE_VERSION,
			abiStamp: SHELL_RUNTIME_ABI_STAMP,
			svelte: rtBundle.svelte,
			'svelte/internal/client': rtBundle.svelteClient,
			'svelte/internal/disclose-version': rtBundle.svelteDisclose,
			'svelte/internal/flags/custom-renderer': rtBundle.svelteFlagsRenderer,
			'#gtk': rtBundle.gtk,
			'#gtk/renderer': rtBundle.gtkRenderer,
			'#gtk/css': rtBundle.gtkCss
		};

		try {
			const res = await compileUserspaceModule({
				moduleId: 'branch-mod',
				moduleDir: modDir,
				cacheDir,
				dev: false,
				loadCompiler: async () => svelteCompiler
			});
			assert.equal(res.compiled, true);

			// Confirm the generated bridge shim actually freezes active_effect to null (reproducing live ESM bridge semantics)
			const clientShimPath = path.join(cacheDir, '_bridge', 'svelte__internal__client.mjs');
			const clientShimCode = await fs.readFile(clientShimPath, 'utf8');
			assert.match(clientShimCode, /const __exp_\d+ = __mod\["active_effect"\];/);
			const clientShimMod = await import(pathToFileURL(clientShimPath).href);
			assert.equal(clientShimMod.active_effect, null);

			const compiledCompMod = await import(pathToFileURL(path.join(cacheDir, 'branch-mod', 'BranchHost.svelte.mjs')).href);
			const BranchHost = compiledCompMod.default;

			const makeMockWidget = (tag) => ({
				_tag: tag,
				label: '',
				children: [],
				classes: []
			});
			const mockBackend = {
				createWidget(tag) {
					return {
						widget: makeMockWidget(tag),
						def: {
							create: () => makeMockWidget(tag),
							container: tag === 'label' ? 'leaf' : 'box',
							textMode: tag === 'label' ? 'label' : 'none'
						}
					};
				},
				createTextLabel(text) {
					const w = makeMockWidget('label');
					w.label = text;
					return w;
				},
				setWidgetText(widget, text) {
					widget.label = text;
				},
				setCssClasses(widget, classes) {
					widget.classes = [...classes];
				},
				setInlineStyle() {},
				setWidgetProperty(node, key, value) {
					if (key === 'label') node.widget.label = String(value ?? '');
				},
				removeWidgetProperty() {},
				addWidgetEventListener() {
					return () => {};
				},
				attachChild(parentNode, _childNode, childWidget) {
					parentNode.widget.children.push(childWidget);
				},
				detachChild(parentNode, _childNode, childWidget) {
					const idx = parentNode.widget.children.indexOf(childWidget);
					if (idx >= 0) parentNode.widget.children.splice(idx, 1);
				},
				reorderChild() {},
				disposeWidget() {}
			};

			const rootWidget = makeMockWidget('box');
			rtBundle.gtkRenderer.setBackend(mockBackend);
			try {
				const mounted = rtBundle.gtk.mountGtk(BranchHost, {
					target: rootWidget,
					container: 'box'
				});
				rtBundle.svelte.flushSync();

				const describeChildren = () =>
					rootWidget.children.map((w) =>
						w._tag === 'box'
							? `box(${w.children.map((c) => c.label).join(',')})`
							: w.label
					);

				assert.deepEqual(describeChildren(), [
					'Loading Privacy Indicators...',
					'Fallback A',
					'Fallback B'
				]);

				mounted.component.setReady(true);
				rtBundle.svelte.flushSync();
				assert.deepEqual(describeChildren(), [
					'box(Live Indicator)',
					'First Live',
					'Second Live'
				]);

				mounted.component.setReady(false);
				rtBundle.svelte.flushSync();
				assert.deepEqual(describeChildren(), [
					'Loading Privacy Indicators...',
					'Fallback A',
					'Fallback B'
				]);

				await mounted.unmount();
				assert.deepEqual(describeChildren(), []);
			} finally {
				rtBundle.gtkRenderer.resetBackend();
			}
		} finally {
			if (prevRuntime === undefined) {
				delete globalThis.__SHELL_RUNTIME__;
			} else {
				globalThis.__SHELL_RUNTIME__ = prevRuntime;
			}
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
