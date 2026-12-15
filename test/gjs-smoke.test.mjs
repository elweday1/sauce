import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function hasGjs() {
	const res = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	return res.status === 0;
}

function runGjsModule(scriptPath, extraEnv = {}) {
	return spawnSync('gjs', ['-m', scriptPath], {
		encoding: 'utf8',
		timeout: 20000,
		env: {
			...process.env,
			...extraEnv
		}
	});
}

test('GJS smoke: real SpiderMonkey imports all built module chunks and enforces GTK4/GJS invariants with zero criticals', async (t) => {
	if (!hasGjs()) {
		t.skip('gjs binary not available in environment');
		return;
	}

	const distShell = path.join(root, 'dist', 'shell.js');
	const chunksDir = path.join(root, 'dist', 'chunks');
	try {
		await fs.access(distShell);
		await fs.access(chunksDir);
	} catch {
		t.skip('dist/ bundle not built yet (run npm run build first)');
		return;
	}

	const chunkFiles = (await fs.readdir(chunksDir))
		.filter((f) => f.endsWith('.js'))
		.sort();
	assert.ok(chunkFiles.length > 0, 'expected code-split GJS chunks in dist/chunks/');

	const svelteCompilerPath = path.join(root, 'dist', 'svelte-compiler.js');
	const extraUrls = fsSync.existsSync(svelteCompilerPath) ? [pathToFileURL(svelteCompilerPath).href] : [];

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-gjs-smoke-'));
	const driverPath = path.join(tmpDir, 'smoke.mjs');

	try {
		const chunkUrls = [...chunkFiles.map((f) => pathToFileURL(path.join(chunksDir, f)).href), ...extraUrls];
		const driverSource = `
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

const chunkUrls = ${JSON.stringify(chunkUrls)};
const results = { imported: 0, gtkInitialized: false, checks: [] };

// 1. Verify every built module & surface chunk parses and evaluates cleanly in real GJS SpiderMonkey
for (const url of chunkUrls) {
	const mod = await import(url);
	if (!mod || typeof mod !== 'object') {
		throw new Error('Chunk exported non-object: ' + url);
	}
	results.imported += 1;
}

// 2. Verify GTK4 AccessibleRole enums for WAI-ARIA role mapping
const expectedRoles = ['OPTION', 'TAB', 'RADIO', 'MENU_ITEM', 'MENU_ITEM_CHECKBOX', 'MENU_ITEM_RADIO', 'LIST_BOX', 'DIALOG'];
for (const role of expectedRoles) {
	if (!(role in Gtk.AccessibleRole)) {
		throw new Error('Missing Gtk.AccessibleRole.' + role);
	}
}
results.checks.push('accessible-roles');

// 3. When a display is present, instantiate real GTK4 widgets & verify zero warnings/criticals
const hasDisplay = Boolean(GLib.getenv('WAYLAND_DISPLAY') || GLib.getenv('DISPLAY'));
if (hasDisplay && Gtk.init_check()) {
	results.gtkInitialized = true;

	// GJS property-shadowing invariant: Gtk.Window.is_active and Gtk.Widget.has_focus are booleans, NOT methods!
	const win = new Gtk.Window();
	if (typeof win.is_active !== 'boolean') {
		throw new Error('Expected Gtk.Window.is_active to be boolean, got ' + typeof win.is_active);
	}
	if (typeof win.has_focus !== 'boolean') {
		throw new Error('Expected Gtk.Widget.has_focus to be boolean, got ' + typeof win.has_focus);
	}
	win.destroy();
	results.checks.push('gobject-shadowed-props');

	// Gtk.Stack safety: get_child_by_name guard avoids "Child name '...' not found in GtkStack"
	const stack = new Gtk.Stack();
	if (stack.get_child_by_name('nonexistent') !== null) {
		throw new Error('Expected null for missing GtkStack child');
	}
	const box = new Gtk.Box();
	stack.add_named(box, 'sysmon');
	if (stack.get_child_by_name('sysmon') !== box) {
		throw new Error('Expected GtkStack child lookup to find sysmon');
	}
	stack.set_visible_child_name('sysmon');
	results.checks.push('gtk-stack-guard');

	// Gtk.Overlay safety: verify parent check before remove_overlay prevents assertion failures
	const overlay = new Gtk.Overlay();
	const child = new Gtk.Box();
	const stray = new Gtk.Box();
	overlay.add_overlay(child);
	if (child.get_parent() === overlay) {
		overlay.remove_overlay(child);
	}
	if (stray.get_parent() === overlay) {
		overlay.remove_overlay(stray);
	}
	results.checks.push('gtk-overlay-guard');
}

print('GJS_SMOKE_OK:' + JSON.stringify(results));
`;

		await fs.writeFile(driverPath, driverSource, 'utf8');
		const res = runGjsModule(driverPath, {
			// Ensure we do NOT preload wayland_blur or touch running shell sockets
			LD_PRELOAD: ''
		});

		assert.equal(
			res.status,
			0,
			`GJS smoke test exited with ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
		);

		const combinedErr = String(res.stderr || '');
		assert.doesNotMatch(
			combinedErr,
			/(CRITICAL|assertion .* failed|not found in GtkStack|TypeError|SyntaxError|ReferenceError)/i,
			`Unexpected GLib/GTK/GJS error on stderr:\n${combinedErr}`
		);

		const okLine = String(res.stdout || '')
			.split('\n')
			.find((l) => l.startsWith('GJS_SMOKE_OK:'));
		assert.ok(okLine, `Missing GJS_SMOKE_OK marker in stdout:\n${res.stdout}`);

		const parsed = JSON.parse(okLine.slice('GJS_SMOKE_OK:'.length));
		assert.equal(parsed.imported, chunkUrls.length);
		assert.ok(parsed.checks.includes('accessible-roles'));
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
