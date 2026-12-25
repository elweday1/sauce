import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CORE_RULE_META, runCoreLinter } from '../tools/lint-core.mjs';

/**
 * Zero-tolerance core rules: every hit is a hard failure.
 */
const ZERO_TOLERANCE_RULES = Object.entries(CORE_RULE_META)
	.filter(([, meta]) => meta.mode === 'hard')
	.map(([rule]) => rule);

/**
 * Strict ratchet baselines for migration rules across core layers
 * (`src/gtk/`, `src/host/`, `src/sys/`, `src/ui/`, `src/styles/`, `src/HostApp.svelte`).
 * Lower these numbers as legacy sites are migrated; never raise them.
 */
const RATCHET_BASELINES = {
	'core/no-gobject-child-expando': 6,
	'core/no-raw-glib-timers': 13,
	'core/no-raw-js-timers': 83,
	'core/no-unmanaged-connect': 4,
	'core/no-console-or-print': 62
};

test('core-invariants: zero-tolerance GTK4/GJS/Svelte 5 rules have 0 violations across core layers', async () => {
	const res = await runCoreLinter();
	assert.ok(res.stats.codeFiles >= 180, `Expected >=180 core code files, got ${res.stats.codeFiles}`);

	const failures = [];
	for (const rule of ZERO_TOLERANCE_RULES) {
		const hits = res.issues.filter((i) => i.rule === rule);
		if (hits.length > 0) {
			failures.push(
				`${rule} (${hits.length}):\n` +
					hits.map((h) => `  - ${h.file}:${h.line} — ${h.message}`).join('\n')
			);
		}
	}

	assert.equal(
		failures.length,
		0,
		`Core zero-tolerance lint violations found:\n${failures.join('\n')}`
	);
});

test('core-invariants: migration ratchet rules never regress above baseline', async () => {
	const res = await runCoreLinter();

	for (const [rule, maxAllowed] of Object.entries(RATCHET_BASELINES)) {
		const actual = res.counts[rule] ?? 0;
		assert.ok(
			actual <= maxAllowed,
			`Core ratchet regressed for ${rule}: ${actual} > baseline ${maxAllowed}`
		);
	}
});

test('core-invariants: linter detects synthetic violations and honors sauce-lint-allow with reason', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-lint-core-test-'));
	try {
		const badTs = path.join(tmpDir, 'bad.ts');
		await fs.writeFile(
			badTs,
			[
				'declare const GLib: any, widget: any, ctrl: any, proc: any, System: any;',
				'GLib.source_remove(1);',
				'GLib.Source.remove(2);',
				'widget.remove_controller(ctrl);',
				'proc.wait_check(null);',
				'widget.has_focus();',
				'try { widget.show(); } catch {}',
				'widget.run_dispose();',
				'System.gc();',
				'GLib.unix_signal_add(0, 15, () => false);',
				'widget.__shellLeak = 1;',
				'widget.connect("clicked", () => {});',
				'// sauce-lint-allow core/no-raw-glib-source-remove: intentional test exemption',
				'GLib.source_remove(99);',
				'// sauce-lint-allow core/no-empty-catch:',
				'try { widget.hide(); } catch {}'
			].join('\n'),
			'utf8'
		);

		const badCss = path.join(tmpDir, 'bad.css');
		await fs.writeFile(
			badCss,
			[
				'.foo {',
				'  backdrop-filter: blur(8px);',
				'  transition: all 150ms ease;',
				'  outline: none;',
				'}',
				'* { color: red; }'
			].join('\n'),
			'utf8'
		);

		const badSvelte = path.join(tmpDir, 'Bad.svelte');
		await fs.writeFile(
			badSvelte,
			[
				'<script lang="ts">',
				'let count = $state(0);',
				'$effect(() => { count = count + 1; });',
				'</script>'
			].join('\n'),
			'utf8'
		);

		const res = await runCoreLinter([tmpDir]);
		assert.equal(res.counts['core/no-raw-glib-source-remove'], 2, 'Should catch 2 raw removals and allow the 3rd with reason');
		assert.equal(res.counts['core/no-raw-remove-controller'], 1);
		assert.equal(res.counts['core/no-sync-io-or-subprocess'], 1);
		assert.equal(res.counts['core/no-shadowed-gobject-call'], 1);
		assert.equal(res.counts['core/no-empty-catch'], 2, 'Empty reason in sauce-lint-allow must not suppress');
		assert.equal(res.counts['core/no-run-dispose-or-system-gc'], 2);
		assert.equal(res.counts['core/no-deprecated-glib-unix'], 1);
		assert.equal(res.counts['core/no-gobject-child-expando'], 1);
		assert.equal(res.counts['core/no-unmanaged-connect'], 1);
		assert.equal(res.counts['core/gtk-css-footguns'], 4);
		assert.equal(res.counts['core/svelte-lifecycle-hazards'], 1);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
