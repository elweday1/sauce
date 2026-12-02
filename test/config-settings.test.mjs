import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	applyCliOverrides,
	createDefaultHostConfig,
	getEnabledRootModuleIds,
	loadHostConfig,
	parseCliArgs,
	parseHostConfig,
	resolveHostProfile,
	serializeHostConfig
} from '../src/host/config.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('8. JSON settings parser, presets, profiles, hooks, serialization & CLI overrides', () => {
	const emptyRes = parseHostConfig('', {
		filePath: '/home/tester/.config/shell/settings.json',
		homeDir: '/home/tester'
	});
	assert.equal(emptyRes.ok, true);
	assert.equal(emptyRes.config.mode, 'desktop');
	assert.deepEqual(emptyRes.config.modules, {});

	const presets = [
		{ file: 'desktop.json', mode: 'desktop', mustInclude: ['bar', 'control-center', 'dash', 'notifications', 'osd', 'polkit', 'wallpaper', 'capture', 'powermenu'] },
		{ file: 'minimal-bar.json', mode: 'minimal', mustInclude: ['bar'] },
		{ file: 'notifications-only.json', mode: 'minimal', mustInclude: ['notifications'] },
		{ file: 'lock-only.json', mode: 'minimal', mustInclude: ['lock'] }
	];

	for (const p of presets) {
		const fullPath = path.join(root, 'presets', p.file);
		const text = fs.readFileSync(fullPath, 'utf8');
		const parsed = parseHostConfig(text, { filePath: fullPath });
		assert.equal(parsed.ok, true, `${p.file} errors: ${JSON.stringify(parsed.errors)}`);
		assert.equal(parsed.warnings.length, 0, `${p.file} warnings: ${JSON.stringify(parsed.warnings)}`);
		assert.equal(parsed.config.mode, p.mode);
		const enabled = getEnabledRootModuleIds(parsed.config);
		for (const id of p.mustInclude) {
			assert.ok(enabled.includes(id), `${p.file} should enable "${id}"`);
		}
	}

	const sample = parseHostConfig(
		{
			schemaVersion: 1,
			mode: 'desktop',
			theme: { style: 'glass', mode: 'light', fontSize: 13, radius: 16, reduceMotion: false },
			modules: {
				bar: { enabled: true, options: { height: 36, floating: true } },
				dock: { enabled: true, options: { iconSize: 44 } }
			},
			profiles: {
				tablet: {
					theme: { fontSize: 15 },
					modules: { bar: { enabled: true, options: { height: 48 } } }
				}
			},
			hooks: {
				'host:theme-changed': [{ commands: [['notify-send', 'Shell', 'Theme updated']], timeoutMs: 5000 }]
			}
		},
		{ filePath: '/home/tester/.config/shell/settings.json', homeDir: '/home/tester' }
	);
	assert.equal(sample.ok, true);
	assert.equal(sample.config.theme.mode, 'light');
	assert.equal(sample.config.modules.bar.options.height, 36);

	// Round-trip serialization
	const roundTripped = parseHostConfig(serializeHostConfig(sample.config));
	assert.equal(roundTripped.ok, true);
	assert.deepEqual(roundTripped.config, sample.config);

	// Profile merge preserves non-overridden options
	const tablet = resolveHostProfile(sample.config, 'tablet');
	assert.equal(tablet.theme.fontSize, 15);
	assert.equal(tablet.theme.radius, 16);
	assert.equal(tablet.modules.bar.options.height, 48);
	assert.equal(tablet.modules.bar.options.floating, true);

	// CLI overrides precedence
	const cli = parseCliArgs(['--profile', 'tablet', '--without', 'dock', '--auto-quit=1500']);
	assert.equal(cli.profile, 'tablet');
	assert.deepEqual(cli.without, ['dock']);
	assert.equal(cli.autoQuitMs, 1500);
	const merged = applyCliOverrides(sample.config, cli);
	assert.equal(merged.modules.dock.enabled, false);
	assert.equal(merged.modules.bar.options.height, 48);

	// `--only` switches to minimal and enables only named modules
	const onlyMerged = applyCliOverrides(sample.config, parseCliArgs(['--only=notifications']));
	assert.equal(onlyMerged.mode, 'minimal');
	assert.deepEqual(getEnabledRootModuleIds(onlyMerged), ['notifications']);
});

test('9. JSON settings validation diagnostics & missing file defaults', () => {
	const missing = loadHostConfig('/nonexistent/settings.json', { readFile: () => null });
	assert.equal(missing.ok, true);
	assert.equal(missing.exists, false);
	assert.deepEqual(missing.config, createDefaultHostConfig('desktop'));

	const badMode = parseHostConfig({ mode: 'turbo' });
	assert.equal(badMode.ok, false);
	assert.ok(badMode.errors.some((e) => e.message.includes('Invalid mode')));

	const badFontSize = parseHostConfig({ theme: { fontSize: 99 } });
	assert.ok(badFontSize.warnings.some((w) => w.message.includes('fontSize')));

	const badSyntax = parseHostConfig('{ broken json');
	assert.equal(badSyntax.ok, false);
	assert.ok(badSyntax.errors.some((e) => e.message.includes('Invalid JSON')));
});
