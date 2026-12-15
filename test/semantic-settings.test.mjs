import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HOST_API_VERSION,
	defineSettings,
	owned,
	live
} from '../src/host/index.ts';
import {
	SemanticSettingsEngine,
	parseSettingIntent
} from '../src/host/semantic-settings.ts';

function fakeEmbed(texts, mode) {
	// Deterministic 4D topic basis: [bar/floating, night/kelvin, touch/a11y, dnd/notifications]
	return Promise.resolve(
		texts.map((raw) => {
			const t = raw.toLowerCase();
			const v = [0.01, 0.01, 0.01, 0.01];
			if (/bar|float|dock|panel/.test(t)) v[0] += mode === 'document' ? 1.0 : 1.0;
			if (/eye|night|kelvin|warm|blue light/.test(t)) v[1] += 1.0;
			if (/touch|target|button|a11y|bigger|finger/.test(t)) v[2] += 1.0;
			if (/dnd|quiet|disturb|notif|mute/.test(t)) v[3] += 1.0;
			return v;
		})
	);
}

test('parseSettingIntent extracts boolean, numeric, relative, toggle, and reset hints cleanly', () => {
	const stopFloat = parseSettingIntent('stop the bar from floating');
	assert.equal(stopFloat.intent, 'set');
	assert.equal(stopFloat.boolHint, false);

	const enableNight = parseSettingIntent('enable night light');
	assert.equal(enableNight.intent, 'set');
	assert.equal(enableNight.boolHint, true);

	const toggleDnd = parseSettingIntent('toggle do not disturb');
	assert.equal(toggleDnd.intent, 'toggle');

	const resetBar = parseSettingIntent('reset bar height to default');
	assert.equal(resetBar.intent, 'reset');

	const tempNum = parseSettingIntent('set night light temperature to 3500K');
	assert.equal(tempNum.intent, 'set');
	assert.equal(tempNum.numberHint, 3500);
	assert.equal(tempNum.unitHint, 'k');

	const bigger = parseSettingIntent('make touch buttons bigger');
	assert.equal(bigger.intent, 'set');
	assert.equal(bigger.deltaHint, 1);

	const smaller = parseSettingIntent('make the bar smaller');
	assert.equal(smaller.intent, 'set');
	assert.equal(smaller.deltaHint, -1);

	// Word boundary safety: "stopwatch" must NOT trigger "stop" -> boolHint: false
	const stopwatch = parseSettingIntent('open stopwatch timer');
	assert.equal(stopwatch.boolHint, undefined);
});

test('SemanticSettingsEngine ranks semantically, caches document vectors by schema fingerprint, and falls back cleanly', async () => {
	let docEmbedCalls = 0;
	let lastBatchLen = 0;
	const entries = [
		{
			id: 'bar.floating',
			moduleId: 'bar',
			key: 'floating',
			label: 'Floating Glass',
			description: 'Detach the bar into a rounded floating pill with outer margin',
			kind: 'toggle',
			source: 'owned',
			value: true,
			defaultValue: true
		},
		{
			id: 'night-light.kelvin',
			moduleId: 'night-light',
			key: 'kelvin',
			label: 'Color Temperature',
			description: 'Warm display color temperature to reduce blue light eye strain',
			kind: 'slider',
			source: 'owned',
			value: 4500,
			defaultValue: 4500,
			min: 2000,
			max: 6500,
			step: 250,
			unit: 'K'
		},
		{
			id: 'a11y.largeTargets',
			moduleId: 'a11y',
			key: 'largeTargets',
			label: 'Large Touch Targets',
			description: 'Expand interactive button and pill hit areas for touchscreen use',
			kind: 'toggle',
			source: 'owned',
			value: false,
			defaultValue: false
		}
	];

	const engine = new SemanticSettingsEngine(async (texts, mode) => {
		if (mode === 'document') {
			docEmbedCalls++;
			lastBatchLen = texts.length;
		}
		return fakeEmbed(texts, mode);
	});

	const r1 = await engine.ask('stop the bar from floating', entries, 3);
	assert.equal(r1.mode, 'semantic');
	assert.equal(docEmbedCalls, 1);
	assert.equal(lastBatchLen, 3);
	assert.equal(r1.matches[0].id, 'bar.floating');
	assert.equal(r1.proposed?.op, 'set');
	assert.equal(r1.proposed?.value, false);
	assert.equal(r1.proposed?.command, 'sauce set bar.floating false');

	// Value changes alone do not invalidate cached schema embeddings
	const mutatedEntries = [{ ...entries[0], value: false }, entries[1], entries[2]];
	const r2 = await engine.ask('my eyes hurt reduce blue light', mutatedEntries, 3);
	assert.equal(docEmbedCalls, 1);
	assert.equal(r2.matches[0].id, 'night-light.kelvin');

	const r3 = await engine.ask('make touch buttons bigger', mutatedEntries, 3);
	assert.equal(r3.matches[0].id, 'a11y.largeTargets');
	assert.equal(r3.proposed, null);

	const r4 = await engine.ask('enable large touch buttons', mutatedEntries, 3);
	assert.equal(r4.matches[0].id, 'a11y.largeTargets');
	assert.equal(r4.proposed?.value, true);

	// Offline / null embedder degrades cleanly to lexical scoring
	const offlineEngine = new SemanticSettingsEngine(async () => null);
	const lex = await offlineEngine.ask('turn off floating glass', entries, 3);
	assert.equal(lex.mode, 'lexical');
	assert.equal(lex.matches[0].id, 'bar.floating');
	assert.equal(lex.proposed?.value, false);
});

test('settings.ask previews safely by default and mutates only with explicit apply=true through ShellHost IPC', async () => {
	let liveNight = false;
	const loader = new ModuleLoader();
	loader.registerBuiltinModule('bar', {
		manifest: { id: 'bar', apiVersion: HOST_API_VERSION },
		load: async () => ({
			settings: defineSettings({
				moduleId: 'bar',
				pages: [
					{
						id: 'workspace/bar',
						category: 'workspace',
						label: 'Top Bar',
						description: 'Top panel layout',
						icon: 'dock_to_top',
						order: 10
					}
				],
				groups: [
					{
						id: 'layout',
						page: 'workspace/bar',
						title: 'Layout',
						fields: [
							owned.toggle('floating', true, {
								label: 'Floating Glass',
								description: 'Float the top bar panel with margin'
							}),
							owned.slider('height', 36, {
								label: 'Bar Height',
								min: 24,
								max: 64,
								step: 2,
								unit: 'px'
							}),
							live.toggle('nightShield', {
								label: 'Eye Comfort Night Filter',
								description: 'Warm screen to protect eyes at night',
								get: () => liveNight,
								set: (v) => {
									liveNight = v;
								}
							})
						]
					}
				]
			})
		})
	});

	const host = new ShellHost({
		config: {
			mode: 'desktop',
			theme: { style: 'glass' },
			modules: { bar: { enabled: true } },
			profiles: {},
			hooks: {}
		},
		loader,
		css: new HostCssLoader({ applyCss: () => {} }),
		semanticEmbedder: fakeEmbed,
		onWarn: () => {},
		onError: () => {}
	});

	await host.start();
	try {
		// Dry-run never mutates
		const dry = await host.ipc.dispatch({
			target: 'settings',
			fn: 'ask',
			args: ['stop the bar from floating', 'false']
		});
		assert.equal(dry.ok, true);
		assert.equal(dry.result.applied, false);
		assert.equal(dry.result.proposed?.id, 'bar.floating');
		assert.equal(dry.result.proposed?.value, false);
		assert.equal(host.getSetting('bar', 'floating'), undefined);
		assert.equal(host.getSetting('bar', 'floating', true), true);

		// Explicit apply=true mutates & validates
		const applied = await host.ipc.dispatch({
			target: 'settings',
			fn: 'ask',
			args: ['stop the bar from floating', 'true']
		});
		assert.equal(applied.ok, true);
		assert.equal(applied.result.applied, true);
		assert.equal(applied.result.previous, true);
		assert.equal(applied.result.value, false);
		assert.equal(host.getSetting('bar', 'floating'), false);

		// Live field mutation via semantic query
		const nightApplied = await host.ipc.dispatch({
			target: 'settings',
			fn: 'ask',
			args: ['enable my eyes night comfort filter', 'true']
		});
		assert.equal(nightApplied.ok, true);
		assert.equal(liveNight, true);

		// Unclear intent refuses automatic apply safely
		const ambiguous = await host.ipc.dispatch({
			target: 'settings',
			fn: 'ask',
			args: ['bar height', 'true']
		});
		assert.equal(ambiguous.ok, false);
		assert.match(ambiguous.error, /No safe automatic mutation/);
	} finally {
		await host.stop();
	}
});

test('generic "embedder" ServiceRegistry capability powers settings.ask with zero host coupling', async () => {
	const loader = new ModuleLoader();
	loader.registerBuiltinModule('embedder-mod', {
		manifest: { id: 'embedder-mod', provides: 'embedder', apiVersion: HOST_API_VERSION },
		load: async () => ({
			start(ctx) {
				ctx.provide('embedder', { embed: fakeEmbed });
			}
		})
	});
	loader.registerBuiltinModule('bar', {
		manifest: { id: 'bar', apiVersion: HOST_API_VERSION },
		load: async () => ({
			settings: defineSettings({
				moduleId: 'bar',
				pages: [
					{
						id: 'workspace/bar',
						category: 'workspace',
						label: 'Top Bar',
						description: 'Top panel layout',
						icon: 'dock_to_top',
						order: 10
					}
				],
				groups: [
					{
						id: 'layout',
						page: 'workspace/bar',
						title: 'Layout',
						fields: [
							owned.toggle('floating', true, {
								label: 'Floating Glass',
								description: 'Float the top bar panel with margin'
							})
						]
					}
				]
			})
		})
	});

	const host = new ShellHost({
		config: {
			mode: 'desktop',
			theme: { style: 'glass' },
			modules: { 'embedder-mod': { enabled: true }, bar: { enabled: true } },
			profiles: {},
			hooks: {}
		},
		loader,
		css: new HostCssLoader({ applyCss: () => {} }),
		onWarn: () => {},
		onError: () => {}
	});

	await host.start();
	try {
		const res = await host.ipc.dispatch({
			target: 'settings',
			fn: 'ask',
			args: ['stop the bar from floating', 'false']
		});
		assert.equal(res.ok, true);
		assert.equal(res.result.mode, 'semantic');
		assert.equal(res.result.proposed?.id, 'bar.floating');
		assert.equal(res.result.proposed?.value, false);
	} finally {
		await host.stop();
	}
});

test('src/host and core have zero coupling references to external daemons like ShowMe', () => {
	for (const relDir of ['src/host', 'core']) {
		const dir = path.join(ROOT, relDir);
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!ent.isFile()) continue;
			const content = fs.readFileSync(path.join(dir, ent.name), 'utf8');
			assert.equal(
				/showme/i.test(content),
				false,
				`${relDir}/${ent.name} must not contain any ShowMe reference`
			);
		}
	}
});
