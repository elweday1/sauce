import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { compile as compileSvelte } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function readRel(relPath) {
	return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function stripComments(text) {
	return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

test('1. Real GJS (gjs -m) renders gskBuildRoundedRectPath and gskFillRoundedRect to valid GskRenderNodes', async () => {
	let gjsBin;
	try {
		gjsBin = execFileSync('which', ['gjs'], { encoding: 'utf8' }).trim();
	} catch {
		gjsBin = null;
	}
	assert.ok(gjsBin, 'gjs binary must be available for GskRoundedRect test');

	for (const rel of [
		'src/gtk/renderer/gsk-draw.ts',
		'src/gtk/renderer/index.ts',
		'src/gtk/index.ts',
		'src/ui/lib/gsk.ts'
	]) {
		const content = readRel(rel);
		assert.match(content, /\bgskBuildRoundedRectPath\b/, `${rel} must export gskBuildRoundedRectPath`);
		assert.match(content, /\bgskFillRoundedRect\b/, `${rel} must export gskFillRoundedRect`);
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave1-gsk-'));
	try {
		const built = await esbuild.build({
			stdin: {
				contents: `
					export { registerGINamespace } from './src/gtk/runtime/gi.ts';
					export * from './src/gtk/renderer/gsk-surface.ts';
					export * from './src/gtk/renderer/gsk-draw.ts';
				`,
				resolveDir: root,
				loader: 'ts',
				sourcefile: path.join(root, '__wave1_gsk_entry__.ts')
			},
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			external: ['gi://*'],
			write: false
		});

		const bundlePath = path.join(tmpDir, 'gsk-bundle.mjs');
		const driverPath = path.join(tmpDir, 'gsk-driver.mjs');
		fs.writeFileSync(bundlePath, built.outputFiles[0].text, 'utf8');

		const driverCode = `
import Gtk from 'gi://Gtk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Graphene from 'gi://Graphene?version=1.0';
import GObject from 'gi://GObject?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import {
	registerGINamespace,
	gskBuildRoundedRectPath,
	gskFillRoundedRect,
	gskFillSolid,
	gskCreateStroke,
	gskStrokeSolid
} from ${JSON.stringify(pathToFileURL(bundlePath).href)};

registerGINamespace('Gtk', Gtk);
registerGINamespace('Gsk', Gsk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('Graphene', Graphene);
registerGINamespace('GObject', GObject);
registerGINamespace('Pango', Pango);

const roundedPath = gskBuildRoundedRectPath(10, 12, 120, 32, 8);
const clampedPath = gskBuildRoundedRectPath(10, 12, 40, 20, 999);
const sharpPath = gskBuildRoundedRectPath(10, 12, 80, 20, 0);
const invalidPath = gskBuildRoundedRectPath(0, 0, 0, 20, 4);

if (!roundedPath || !clampedPath || !sharpPath) {
	throw new Error('gskBuildRoundedRectPath returned null for valid dimensions');
}
if (invalidPath !== null) {
	throw new Error('gskBuildRoundedRectPath must return null for non-positive dimensions');
}

const snapPath = new Gtk.Snapshot();
gskFillSolid(snapPath, roundedPath, [0.25, 0.55, 0.95], 0.9);
gskStrokeSolid(snapPath, clampedPath, gskCreateStroke(2), [1, 1, 1], 0.8);
gskFillSolid(snapPath, sharpPath, [0.4, 0.8, 0.6], 0.85);
const pathNode = snapPath.to_node();
if (!pathNode || Number(pathNode.get_node_type()) <= 0) {
	throw new Error('Expected non-null GskRenderNode from gskBuildRoundedRectPath snapshot');
}

const snapFillRounded = new Gtk.Snapshot();
gskFillRoundedRect(snapFillRounded, 4, 6, 100, 28, 12, [0.3, 0.7, 1.0], 0.9);
const fillRoundedNode = snapFillRounded.to_node();
if (!fillRoundedNode || Number(fillRoundedNode.get_node_type()) <= 0) {
	throw new Error('Expected non-null GskRenderNode from gskFillRoundedRect(radius=12)');
}

const snapFillSharp = new Gtk.Snapshot();
gskFillRoundedRect(snapFillSharp, 4, 6, 100, 28, 0, [0.8, 0.4, 0.2], 0.95);
const fillSharpNode = snapFillSharp.to_node();
if (!fillSharpNode || Number(fillSharpNode.get_node_type()) <= 0) {
	throw new Error('Expected non-null GskRenderNode from gskFillRoundedRect(radius=0)');
}

const snapFillClamped = new Gtk.Snapshot();
gskFillRoundedRect(snapFillClamped, 0, 0, 30, 14, 999, [0.2, 0.9, 0.5], 0.85);
const fillClampedNode = snapFillClamped.to_node();
if (!fillClampedNode || Number(fillClampedNode.get_node_type()) <= 0) {
	throw new Error('Expected non-null GskRenderNode from gskFillRoundedRect(clamped)');
}

print(JSON.stringify({
	ok: true,
	pathNodeType: Number(pathNode.get_node_type()),
	fillRoundedNodeType: Number(fillRoundedNode.get_node_type()),
	fillSharpNodeType: Number(fillSharpNode.get_node_type()),
	fillClampedNodeType: Number(fillClampedNode.get_node_type())
}));
`;
		fs.writeFileSync(driverPath, driverCode, 'utf8');

		const res = spawnSync(gjsBin, ['-m', driverPath], {
			encoding: 'utf8',
			env: { ...process.env, G_DEBUG: '' }
		});
		assert.equal(
			res.status,
			0,
			`gjs -m failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`
		);
		const lastLine = res.stdout.trim().split(/\r?\n/).pop() ?? '';
		const parsed = JSON.parse(lastLine);
		assert.equal(parsed.ok, true);
		assert.ok(parsed.pathNodeType > 0);
		assert.ok(parsed.fillRoundedNodeType > 0);
		assert.ok(parsed.fillSharpNodeType > 0);
		assert.ok(parsed.fillClampedNodeType > 0);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('2. Migrated Wave 1 controls & media components have zero Cairo, zero <drawingarea>, and zero #gtk in modules', () => {
	const gskMigrated = [
		'src/ui/components/Slider.svelte',
		'src/ui/components/TileFillMeter.svelte',
		'src/ui/components/AudioVisualizer.svelte',
		'src/modules/media/MediaSeekbar.svelte',
		'src/modules/audio/input/AudioInputPanel.svelte'
	];

	for (const rel of gskMigrated) {
		const raw = readRel(rel);
		const text = stripComments(raw);
		assert.equal(
			/\bfrom\s+['"]cairo['"]/.test(text),
			false,
			`${rel} must not import Cairo`
		);
		assert.equal(
			/<drawingarea\b/i.test(text),
			false,
			`${rel} must not use <drawingarea>`
		);
		assert.match(text, /<gsk-canvas\b/, `${rel} must render via <gsk-canvas>`);
		assert.match(
			text,
			/\b(setGskSnapshotFunc|createGskCanvasController)\b/,
			`${rel} must use setGskSnapshotFunc or createGskCanvasController`
		);
	}

	const slider = readRel('src/ui/components/Slider.svelte');
	assert.match(slider, /accessible-role="slider"/);
	assert.match(slider, /\bfocusable\b/);
	assert.match(slider, /aria-valuenow/);

	const moduleFiles = [
		'src/modules/media/MediaVisualizer.svelte',
		'src/modules/media/MediaSeekbar.svelte',
		'src/modules/audio/input/AudioInputPanel.svelte',
		'src/modules/dash/DashPanel.svelte'
	];

	for (const rel of moduleFiles) {
		const text = stripComments(readRel(rel));
		assert.equal(
			/\bfrom\s+['"]#gtk(?:\/[^'"]*)?['"]/.test(text),
			false,
			`${rel} must never import #gtk directly`
		);
		assert.equal(
			/\bfrom\s+['"]gi:\/\//.test(text),
			false,
			`${rel} must never import gi:// directly`
		);
		assert.equal(
			/\bgetGI\s*\(/.test(text),
			false,
			`${rel} must never call getGI(`
		);
	}
});

test('3. ShellBoundary accepts pending prop with worker recovery messaging and DashPanel isolates cards', () => {
	const boundarySrc = readRel('src/ui/components/ShellBoundary.svelte');
	assert.match(boundarySrc, /pending\?:\s*Snippet\b/, 'ShellBoundary must accept optional pending?: Snippet prop');
	assert.match(boundarySrc, /\{#snippet\s+pending\(\)\s*\}/, 'ShellBoundary must forward pending snippet inside <svelte:boundary>');
	assert.match(boundarySrc, /<svelte:boundary\b/, 'ShellBoundary must use <svelte:boundary>');
	assert.match(boundarySrc, /worker/i, 'ShellBoundary must provide worker-recovery retry messaging');

	const compiled = compileSvelte(boundarySrc, {
		filename: 'src/ui/components/ShellBoundary.svelte',
		generate: 'client'
	});
	assert.ok(compiled.js.code.length > 0, 'ShellBoundary.svelte must compile cleanly');

	const dashSrc = readRel('src/modules/dash/DashPanel.svelte');
	assert.match(
		dashSrc,
		/<ShellBoundary\s+variant="card"\s+name=\{[^}]+\}>\s*\{@render\s+renderBentoCard\(/s,
		'DashPanel must wrap built-in grid card bodies in <ShellBoundary variant="card" name={...}>'
	);
});
