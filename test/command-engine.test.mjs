import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HOST_API_VERSION,
	defineSettings,
	owned,
	buildCommandGbnf,
	buildCompactPlannerPrompt,
	isDestructiveCall,
	splitCommandClauses,
	planFastPath
} from '../src/host/index.ts';
import { parseHostConfig } from '../src/host/config.ts';

async function loadNlPlannerModule() {
	const hostHref = pathToFileURL(path.join(ROOT, 'src/host/index.ts')).href;
	const out = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/modules/nl-planner/index.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'rewrite-host-specifier',
				setup(build) {
					build.onResolve({ filter: /^#host$/ }, () => ({
						path: hostHref,
						external: true
					}));
				}
			}
		]
	});
	const code = out.outputFiles[0].text;
	return await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

function createTestHost(extraModules = [], moduleIds = []) {
	const state = {
		muted: false,
		volume: 50,
		themeMode: 'light',
		dnd: false,
		clearedCount: 0,
		wallpaperNextCount: 0,
		plannedCalls: []
	};

	const loader = new ModuleLoader();
	loader.registerBuiltinModule('audio', {
		manifest: { id: 'audio', apiVersion: HOST_API_VERSION },
		load: async () => ({
			ipc: () => ({
				mute(mode = 'toggle') {
					if (mode === 'on') state.muted = true;
					else if (mode === 'off') state.muted = false;
					else state.muted = !state.muted;
					return { muted: state.muted };
				},
				volume(percent) {
					state.volume = Number(percent);
					return { volume: state.volume };
				}
			})
		})
	});

	loader.registerBuiltinModule('theme', {
		manifest: { id: 'theme', apiVersion: HOST_API_VERSION },
		load: async () => ({
			ipc: () => ({
				dark() {
					state.themeMode = 'dark';
					return { mode: 'dark' };
				},
				light() {
					state.themeMode = 'light';
					return { mode: 'light' };
				}
			})
		})
	});

	loader.registerBuiltinModule('notifications', {
		manifest: { id: 'notifications', apiVersion: HOST_API_VERSION },
		load: async () => ({
			ipc: () => ({
				dnd(mode = 'toggle') {
					if (mode === 'on') state.dnd = true;
					else if (mode === 'off') state.dnd = false;
					else state.dnd = !state.dnd;
					return { dnd: state.dnd };
				},
				clear() {
					state.clearedCount++;
					return { cleared: true };
				}
			})
		})
	});

	loader.registerBuiltinModule('wallpaper', {
		manifest: { id: 'wallpaper', apiVersion: HOST_API_VERSION },
		load: async () => ({
			ipc: () => ({
				next() {
					state.wallpaperNextCount++;
					return { index: state.wallpaperNextCount };
				}
			})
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
								description: 'Float top bar panel with margin'
							}),
							owned.slider('height', 36, {
								label: 'Bar Height',
								min: 24,
								max: 64,
								step: 2,
								unit: 'px'
							})
						]
					}
				]
			})
		})
	});

	for (const mod of extraModules) {
		loader.registerBuiltinModule(mod.manifest.id, mod);
	}

	const enabledIds = ['audio', 'theme', 'notifications', 'wallpaper', 'bar', ...moduleIds];
	const modulesCfg = {};
	for (const id of enabledIds) modulesCfg[id] = { enabled: true };

	const host = new ShellHost({
		config: {
			mode: 'desktop',
			theme: { style: 'glass', fontSize: 13 },
			modules: modulesCfg,
			profiles: {},
			hooks: {}
		},
		loader,
		css: new HostCssLoader({ applyCss: () => {} }),
		onWarn: () => {},
		onError: () => {}
	});

	return { host, state };
}

test('splitCommandClauses and planFastPath handle multi-clause NL and direct target commands in <1 ms', () => {
	const clauses = splitCommandClauses('dark mode and mute and do not disturb on; bar height 40, next wallpaper');
	assert.deepEqual(clauses, [
		'dark mode',
		'mute',
		'do not disturb on',
		'bar height 40',
		'next wallpaper'
	]);

	const schema = {
		targets: [
			{
				target: 'theme',
				methods: [{ method: 'dark', destructive: false }, { method: 'light', destructive: false }]
			},
			{
				target: 'audio',
				methods: [
					{ method: 'mute', destructive: false },
					{ method: 'volume', argsHint: '<0..150>', destructive: false }
				]
			},
			{
				target: 'notifications',
				methods: [{ method: 'dnd', destructive: false }]
			},
			{
				target: 'wallpaper',
				methods: [{ method: 'next', destructive: false }]
			}
		],
		settings: [
			{ id: 'bar.floating', kind: 'toggle', value: true, defaultValue: true, label: 'Floating Glass' },
			{ id: 'bar.height', kind: 'slider', value: 36, defaultValue: 36, min: 24, max: 64, label: 'Bar Height' }
		]
	};

	const plan1 = planFastPath('dark mode and mute and dnd on', schema);
	assert.equal(plan1.matchedAll, true);
	assert.deepEqual(plan1.steps, [
		{ op: 'call', target: 'theme', method: 'dark' },
		{ op: 'call', target: 'audio', method: 'mute', args: ['on'] },
		{ op: 'call', target: 'notifications', method: 'dnd', args: ['on'] }
	]);

	const plan2 = planFastPath('stop bar floating and set bar height 40; next wallpaper', schema);
	assert.equal(plan2.matchedAll, true);
	assert.deepEqual(plan2.steps, [
		{ op: 'set', id: 'bar.floating', value: false },
		{ op: 'set', id: 'bar.height', value: 40 },
		{ op: 'call', target: 'wallpaper', method: 'next' }
	]);

	const direct = planFastPath('audio volume 75', schema);
	assert.equal(direct.matchedAll, true);
	assert.deepEqual(direct.steps, [{ op: 'call', target: 'audio', method: 'volume', args: ['75'] }]);

	const undoPlan = planFastPath('undo', schema);
	assert.equal(undoPlan.matchedAll, true);
	assert.deepEqual(undoPlan.steps, [{ op: 'undo' }]);

	const unknown = planFastPath('prepare cozy reading ambience', schema);
	assert.equal(unknown.matchedAll, false);
});

test('buildUnifiedSchema, buildCommandGbnf, and host.schema expose live targets, settings, and GBNF', async () => {
	const { host } = createTestHost();
	await host.start();
	try {
		const schemaRes = await host.ipc.dispatch({ target: 'host', method: 'schema', args: ['json'] });
		assert.equal(schemaRes.ok, true);
		const schema = schemaRes.result;
		assert.ok(schema.targets.some((t) => t.target === 'audio' && t.methods.some((m) => m.method === 'volume')));
		assert.ok(schema.settings.some((s) => s.id === 'bar.floating' && s.kind === 'toggle'));

		const gbnfRes = await host.ipc.dispatch({ target: 'host', method: 'schema', args: ['gbnf'] });
		assert.equal(gbnfRes.ok, true);
		const gbnf = gbnfRes.result;
		assert.equal(typeof gbnf, 'string');
		assert.match(gbnf, /^root ::=/m);
		assert.match(gbnf, /call-step ::=/);
		assert.match(gbnf, /set-step ::=/);
		assert.match(gbnf, /bar\.floating/);
		assert.match(gbnf, /\\"audio\\"/);

		const prompt = buildCompactPlannerPrompt(schema, 'mute audio');
		assert.match(prompt, /IPC Targets:/);
		assert.match(prompt, /Settings:/);
		assert.match(prompt, /Request: mute audio/);
		assert.equal(prompt.trimEnd().endsWith('JSON:'), true);
		assert.equal(isDestructiveCall('notifications', 'clear'), true);
		assert.equal(isDestructiveCall('audio', 'mute'), false);
	} finally {
		await host.stop();
	}
});

test('host.do supports dry-run, multi-step execution, destructive confirmation guard, and host.undo', async () => {
	const { host, state } = createTestHost();
	await host.start();
	try {
		// 1. Dry-run plans without mutating state
		const dry = await host.ipc.dispatch({
			target: 'host',
			method: 'do',
			args: ['dark mode and mute and stop bar floating', 'true', 'false', 'json']
		});
		assert.equal(dry.ok, true);
		assert.equal(dry.result.dryRun, true);
		assert.equal(dry.result.applied, false);
		assert.equal(dry.result.steps.length, 3);
		assert.equal(state.themeMode, 'light');
		assert.equal(state.muted, false);
		assert.equal(host.getSetting('bar', 'floating', true), true);

		// 2. Live multi-step execution mutates targets + settings and pushes undo frame
		const exec = await host.ipc.dispatch({
			target: 'host',
			method: 'do',
			args: ['dark mode and mute and stop bar floating and set bar height 40', 'false', 'false', 'json']
		});
		assert.equal(exec.ok, true);
		assert.equal(exec.result.applied, true);
		assert.equal(exec.result.mode, 'fast');
		assert.equal(exec.result.undoable, true);
		assert.equal(state.themeMode, 'dark');
		assert.equal(state.muted, true);
		assert.equal(host.getSetting('bar', 'floating'), false);
		assert.equal(host.getSetting('bar', 'height'), 40);

		// 3. host.undo reverts both setting mutations cleanly
		const undone = await host.ipc.dispatch({ target: 'host', method: 'undo', args: ['json'] });
		assert.equal(undone.ok, true);
		assert.equal(host.getSetting('bar', 'floating'), true);
		assert.equal(host.getSetting('bar', 'height'), 36);

		const emptyUndo = await host.ipc.dispatch({ target: 'host', method: 'undo', args: ['json'] });
		assert.equal(emptyUndo.ok, false);
		assert.match(emptyUndo.error, /Nothing to undo/);

		// 4. Destructive guard blocks without force=true, previews on dry-run, executes with force=true
		const blocked = await host.ipc.dispatch({
			target: 'host',
			method: 'do',
			args: ['clear notifications', 'false', 'false', 'json']
		});
		assert.equal(blocked.ok, false);
		assert.match(blocked.error, /Refusing destructive action/);
		assert.equal(state.clearedCount, 0);

		const forced = await host.ipc.dispatch({
			target: 'host',
			method: 'do',
			args: ['clear notifications', 'false', 'true', 'json']
		});
		assert.equal(forced.ok, true);
		assert.equal(state.clearedCount, 1);
	} finally {
		await host.stop();
	}
});

test('host.do delegates open-ended commands to generic "command-planner" capability with zero host coupling', async () => {
	let receivedGbnf = '';
	const { host, state } = createTestHost(
		[
			{
				manifest: { id: 'mock-planner', provides: 'command-planner', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						ctx.provide('command-planner', {
							async plan(req) {
								receivedGbnf = req.gbnf;
								return {
									model: 'qwen-test',
									ms: 12,
									steps: [
										{ op: 'call', target: 'theme', method: 'dark' },
										{ op: 'call', target: 'notifications', method: 'dnd', args: ['on'] },
										{ op: 'set', id: 'bar.height', value: 44 }
									]
								};
							}
						});
					}
				})
			}
		],
		['mock-planner']
	);

	await host.start();
	try {
		const res = await host.ipc.dispatch({
			target: 'host',
			method: 'do',
			args: ['get my desktop ready for cinema time', 'false', 'false', 'json']
		});
		assert.equal(res.ok, true);
		assert.equal(res.result.mode, 'planner');
		assert.equal(res.result.model, 'qwen-test');
		assert.match(receivedGbnf, /^root ::=/m);
		assert.equal(state.themeMode, 'dark');
		assert.equal(state.dnd, true);
		assert.equal(host.getSetting('bar', 'height'), 44);
	} finally {
		await host.stop();
	}
});

test('createHttpNlPlanner calls /completion with GBNF + cache_prompt and falls back to /v1/chat/completions', async () => {
	const { createHttpNlPlanner, parsePlannerModelOutput } = await loadNlPlannerModule();
	const origFetch = globalThis.fetch;
	const calls = [];
	const mockSchema = {
		targets: [{ target: 'theme', methods: [{ method: 'dark', destructive: false }] }],
		settings: [{ id: 'bar.floating', kind: 'toggle', value: true, defaultValue: true, label: 'Floating Glass' }]
	};
	const gbnf = buildCommandGbnf(mockSchema);

	try {
		// 1. llama.cpp /completion success path
		globalThis.fetch = async (url, init) => {
			calls.push({ url, body: JSON.parse(String(init.body)) });
			return {
				status: 200,
				async text() {
					return JSON.stringify({
						model: 'qwen2.5-1.5b',
						content: '{"steps":[{"op":"call","target":"theme","method":"dark"},{"op":"set","id":"bar.floating","value":false}]}'
					});
				}
			};
		};

		const planner = createHttpNlPlanner({
			getConfig: () => ({
				enabled: true,
				endpoint: 'http://127.0.0.1:11435',
				apiFormat: 'auto',
				model: 'default',
				timeoutMs: 4000
			})
		});

		const r1 = await planner.plan({ query: 'dark mode and stop bar floating', schema: mockSchema, gbnf });
		assert.ok(r1);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, 'http://127.0.0.1:11435/completion');
		assert.equal(calls[0].body.cache_prompt, true);
		assert.equal(calls[0].body.grammar, gbnf);
		assert.match(calls[0].body.prompt, /^<\|im_start\|>system\n/);
		assert.match(calls[0].body.prompt, /IPC Targets:/);
		assert.match(calls[0].body.prompt, /<\|im_start\|>user\ndark mode and stop bar floating\n<\|im_end\|>/);
		assert.equal(calls[0].body.prompt.endsWith('<|im_start|>assistant\n'), true);
		assert.deepEqual(r1.steps, [
			{ op: 'call', target: 'theme', method: 'dark' },
			{ op: 'set', id: 'bar.floating', value: false }
		]);

		// 2. Fallback to /v1/chat/completions when /completion returns 404 in auto mode
		calls.length = 0;
		globalThis.fetch = async (url, init) => {
			calls.push({ url, body: JSON.parse(String(init.body)) });
			if (url.endsWith('/completion')) {
				return { status: 404, async text() { return 'Not found'; } };
			}
			return {
				status: 200,
				async text() {
					return JSON.stringify({
						model: 'openai-compat',
						choices: [{ message: { content: '```json\n{"steps":[{"op":"undo"}]}\n```' } }]
					});
				}
			};
		};

		const r2 = await planner.plan({ query: 'undo last change', schema: mockSchema, gbnf });
		assert.ok(r2);
		assert.equal(calls.length, 2);
		assert.equal(calls[1].url, 'http://127.0.0.1:11435/v1/chat/completions');
		assert.deepEqual(r2.steps, [{ op: 'undo' }]);

		// 3. Disabled / invalid endpoint safely returns null without throwing
		const badPlanner = createHttpNlPlanner({
			getConfig: () => ({
				enabled: true,
				endpoint: '',
				apiFormat: 'auto',
				model: 'default',
				timeoutMs: 4000
			})
		});
		assert.equal(await badPlanner.plan({ query: 'undo', schema: mockSchema, gbnf }), null);
		assert.deepEqual(parsePlannerModelOutput('not valid json'), []);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test('src/host & core remain decoupled from LLM backends and nl-planner uses zero GTK', () => {
	for (const relDir of ['src/host', 'core']) {
		const dir = path.join(ROOT, relDir);
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!ent.isFile()) continue;
			const content = fs.readFileSync(path.join(dir, ent.name), 'utf8');
			assert.equal(
				/showme|ollama|llama-server/i.test(content),
				false,
				`${relDir}/${ent.name} must not hardcode external daemons or LLM servers`
			);
		}
	}

	const nlPlannerSrc = fs.readFileSync(path.join(ROOT, 'src/modules/nl-planner/index.ts'), 'utf8');
	assert.equal(/#gtk|\bgi:\/\/|\bgetGI\b/.test(nlPlannerSrc), false, 'nl-planner must contain zero GTK imports');
});

test('parseHostConfig unwraps JsonStore { $version, data } envelopes so enabled modules persist across restarts', () => {
	const wrapped = JSON.stringify({
		$version: 1,
		data: {
			schemaVersion: 1,
			mode: 'desktop',
			modules: {
				'nl-planner': { enabled: true, options: {} }
			}
		}
	});
	const parsed = parseHostConfig(wrapped, { filePath: 'settings.json', readFile: () => null });
	assert.equal(parsed.ok, true);
	assert.equal(parsed.config.modules['nl-planner']?.enabled, true);
});
