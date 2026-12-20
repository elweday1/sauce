import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	HostHooksRunner,
	HostThemeManager,
	ShellHost
} from '../src/host/index.ts';

test('HostThemeManager discovers user CSS themes, variants, swatches, and opaque flags from config dir', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-theme-test-'));
	try {
		const themesDir = path.join(tmpDir, 'themes');
		fs.mkdirSync(themesDir, { recursive: true });
		fs.writeFileSync(
			path.join(themesDir, 'brutalist.css'),
			`/*
 * @theme-label Neo-Brutalist
 * @theme-description Swiss Industrial
 * @theme-opaque
 */
:root {
  --shell-bg: #0f0f11;
  --shell-surface: #141416;
  --shell-surface-card: #212126;
  --shell-fg: #f2f2f0;
  --shell-primary: #ff4d00;
  --shell-secondary: #ff8547;
}
/* @variant light */
:root {
  --shell-bg: #ebe6dc;
  --shell-surface: #f4f1ea;
  --shell-fg: #111114;
  --shell-primary: #c83210;
}
`,
			'utf8'
		);

		const host = new ShellHost();
		const mgr = new HostThemeManager({
			host,
			mode: 'desktop',
			themesDir,
			statePath: path.join(tmpDir, 'state.json')
		});
		await host.start();
		await mgr.start();
		try {
			const snap = mgr.getSnapshot();
			const ids = snap.available.map((t) => t.id);
			assert.deepEqual(ids, ['brutalist']);
			const theme = snap.available.find((t) => t.id === 'brutalist');
			assert.equal(theme?.opaque, true);
			assert.deepEqual(theme?.modes, ['dark', 'light']);
			assert.equal(theme?.isLight, false);
			assert.equal(theme?.swatches?.primary, '#ff4d00');
			assert.equal(theme?.lightSwatches?.primary, '#c83210');

			await mgr.setDarkMode(false, false);
			assert.equal(mgr.style, 'brutalist');
			assert.equal(mgr.isLight, true);
			assert.equal(mgr.getSnapshot().mode, 'light');

			const patched = await mgr.patchActiveManifest({
				shape: { corner: 'sharp', radius: 0 },
				emphasis: { active: 'underline', chromaticBadges: false },
				icons: { family: 'sharp', weight: 600, fill: 'outlined' }
			});
			assert.equal(patched.manifest?.shape?.corner, 'sharp');
			assert.equal(patched.manifest?.emphasis?.active, 'underline');
			assert.equal(patched.manifest?.icons?.family, 'sharp');
			const manifestStructure = host.css.getLayer('theme:manifest:structure')?.css ?? '';
			const manifestVars = host.css.getLayer('theme:manifest:vars')?.css ?? '';
			assert.ok(manifestStructure.includes('Material Symbols Sharp'), 'compiled CSS must drive MatIcon family');
			assert.ok(manifestVars.includes('--shell-surface-1:'), 'compiled CSS must derive OKLCH tonal surfaces');

			// Create a second custom theme inheriting shape from brutalist and delete it cleanly
			const created = await mgr.createTheme('custom-mix', {
				label: 'Custom Mix',
				inherit: { shape: 'brutalist' },
				material: { finish: 'glass', opacity: 0.7 }
			});
			assert.equal(created.id, 'custom-mix');
			assert.equal(mgr.style, 'custom-mix');
			const deleted = await mgr.deleteTheme('custom-mix');
			assert.equal(deleted.deleted, true);
			assert.equal(mgr.style, 'brutalist');
		} finally {
			mgr.dispose();
			await host.stop();
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('Generic events IPC enforces external topic policy and supports request/response', async () => {
	const host = new ShellHost();
	await host.start();
	try {
		// Internal topic rejected
		const denied = await host.ipc.dispatch({
			target: 'events',
			method: 'emit',
			args: ['auth:unlock', '{}']
		});
		assert.equal(denied.ok, false);
		assert.match(String(denied.error), /Security policy/);

		// External topic allowed & request resolves with handler value
		const off = host.on('preview', (_data, ev) => {
			setTimeout(() => ev.resolve({ action: 'open' }), 10);
		});
		const res = await host.ipc.dispatch({
			target: 'events',
			method: 'request',
			args: ['preview', JSON.stringify({ source: 'test-script', title: 'Hello' }), '2000']
		});
		off();
		assert.equal(res.ok, true);
		assert.deepEqual(res.result, { action: 'open' });
	} finally {
		await host.stop();
	}
});

test('HostHooksRunner loads runtime .mjs hooks and bridges sauce.emit / sauce.request', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-hooks-test-'));
	const host = new ShellHost();
	await host.start();
	const runner = new HostHooksRunner({
		host,
		hooksDir: tmpDir,
		watchHooksDir: false
	});
	try {
		fs.writeFileSync(
			path.join(tmpDir, '10-echo.mjs'),
			`export default {
				name: 'echo-test',
				on: 'user:ping',
				async run(payload, sauce) {
					sauce.emit('user:pong', { got: payload.msg });
				}
			};\n`,
			'utf8'
		);

		runner.start();
		const loaded = await runner.reloadJsHooks();
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].name, 'echo-test');

		const gotPong = await new Promise((resolve) => {
			const off = host.on('user:pong', (data) => {
				off();
				resolve(data);
			});
			host.emit('user:ping', { msg: 'hello-hooks' });
		});

		assert.equal(gotPong.got, 'hello-hooks');
	} finally {
		runner.dispose();
		await host.stop();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
