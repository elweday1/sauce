/**
 * Live Dictation Service Module (`src/modules/dictation/index.ts`).
 *
 * Uses the compiled native C helper (`libsherpa-onnx-c-api.so`) and renders inside
 * the single unified shell OSD (`osd:show` with `kind: 'live'`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { useModuleConfig } from '#ui';
import { dictationDictionary } from './dictionary-store.svelte.ts';
import { dictationStore } from './dictation-store.svelte.ts';

export interface DictationConfig {
	modelDir?: string;
	decodingMethod?: 'modified_beam_search' | 'greedy_search';
	beamSize?: number;
	hotwords?: string[];
	hotwordsScore?: number;
	autoStructure?: boolean;
	autoCleanup?: boolean;
	liveTyping?: boolean;
	threads?: number;
	idleUnloadSec?: number;
	preload?: boolean;
	avoidBluetoothMic?: boolean;
}

interface CompositorBindsLike {
	getState?(): Promise<{ keybinds?: Array<Record<string, any>> }>;
	patchState?(
		patch: { keybinds?: Array<Record<string, any>> },
		opts?: { ephemeral?: boolean }
	): Promise<void>;
	saveState?(): Promise<string>;
}

const DESIRED_BINDS: ReadonlyArray<Record<string, any>> = [
	{
		action: { Spawn: ['sauce', 'call', 'dictation', 'start'] },
		key: 'Mod+Shift+F23',
		repeat: false
	},
	{
		action: { Spawn: ['sauce', 'call', 'dictation', 'stop'] },
		key: 'Mod+Shift+F23',
		on_release: true,
		repeat: false
	},
	{
		action: { Spawn: ['sauce', 'call', 'dictation', 'start'] },
		key: 'XF86Assistant',
		repeat: false
	},
	{
		action: { Spawn: ['sauce', 'call', 'dictation', 'stop'] },
		key: 'XF86Assistant',
		on_release: true,
		repeat: false
	}
];

function isDictationSpawn(entry: Record<string, any>): boolean {
	const sp = entry?.action?.Spawn;
	return Array.isArray(sp) && sp[0] === 'sauce' && sp[1] === 'call' && sp[2] === 'dictation';
}

async function syncCompositorDictationBinds(ctx: ModuleContext<DictationConfig>): Promise<void> {
	const comp = ctx.useOptional<CompositorBindsLike>('compositor');
	if (!comp?.getState || !comp?.patchState) return;
	try {
		const live = await comp.getState();
		const current = Array.isArray(live?.keybinds) ? live.keybinds : [];
		if (current.some(isDictationSpawn)) return;
		const filteredDesired = DESIRED_BINDS.filter(
			(d) =>
				!current.some(
					(c) =>
						c?.key === d.key &&
						Boolean(c?.on_release) === Boolean(d.on_release)
				)
		);
		if (filteredDesired.length === 0) return;
		await comp.patchState({ keybinds: [...current, ...filteredDesired] }, { ephemeral: false });
		await comp.saveState?.();
	} catch (err) {
		console.warn('[dictation] Failed to sync compositor push-to-talk binds:', err);
	}
}

export const dictationModule: ModuleBehavior<DictationConfig> = {
	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'dictation',
		page: 'hardware/dictation',
		pages: [
			{
				id: 'hardware/dictation',
				category: 'hardware',
				label: 'Dictation',
				description: 'Real-time local speech-to-text, custom acoustic dictionary, and smart writing structure',
				icon: 'mic',
				order: 35,
				keywords: ['dictation', 'voice', 'speech', 'stt', 'mic', 'hotwords', 'dictionary', 'bullets'],
				relatedPages: ['hardware/sound']
			}
		],
		groups: [
			{
				id: 'dictation-behavior',
				page: 'hardware/dictation',
				title: 'Behavior',
				description: 'Control live structure formatting, microphone routing, and acoustic dictionary strength.',
				order: 10,
				fields: [
					owned.select(
						'modelDir',
						'',
						[
							{ value: '', label: 'Nemotron Speech EN 0.6B (80 ms · Fastest)' },
							{
								value:
									'/home/nasser/.local/share/sauce/models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11',
								label: 'Nemotron 3.5 Multilingual 0.6B (160 ms)'
							}
						],
						{
							label: 'Speech Model',
							description: 'Streaming ASR model (80 ms English is fastest for first word)',
							icon: 'graphic_eq'
						}
					),
					owned.toggle('liveTyping', true, {
						label: 'Live Typing (Wayland IME)',
						description: 'Stream words directly at the cursor via zwp_input_method_v2 (falls back to paste)',
						icon: 'keyboard'
					}),
					owned.toggle('autoCleanup', true, {
						label: 'Smart Cleanup',
						description: 'Strip fillers (um, uh, er), collapse stutters, and fix spacing/casing (0 ms)',
						icon: 'auto_fix_high'
					}),
					owned.toggle('autoStructure', true, {
						label: 'Smart Structure',
						description: 'Handle spoken "new line", "new paragraph", and "bullet point" commands',
						icon: 'format_list_bulleted'
					}),
					owned.toggle('avoidBluetoothMic', true, {
						label: 'Avoid Bluetooth Microphone',
						description: 'Use the built-in mic to avoid Bluetooth A2DP/HFP switching lag',
						icon: 'bluetooth_audio'
					}),
					owned.toggle('preload', true, {
						label: 'Keep Model Warm',
						description: 'Preload the speech model in the background for instant start',
						icon: 'bolt'
					}),
					owned.slider('hotwordsScore', 2.0, {
						label: 'Dictionary Boost',
						description: 'Acoustic bias strength for custom dictionary words',
						icon: 'tune',
						min: 0.5,
						max: 3.5,
						step: 0.25
					})
				]
			}
		],
		panes: [
			{
				id: 'dictation-dictionary',
				page: 'hardware/dictation',
				title: 'Custom Dictionary',
				order: 20,
				searchEntries: [
					{
						id: 'dictation-custom-dictionary',
						title: 'Custom Dictionary',
						description: 'Add words and names for acoustic detection in live dictation',
						keywords: ['dictionary', 'hotwords', 'vocabulary', 'names', 'jargon', 'dictation']
					}
				],
				load: () => import('./DictationDictionaryPane.svelte').then((m) => m.default)
			}
		]
	}),

	ipc() {
		return {
			toggle: () => dictationStore.toggle(),
			start: () => dictationStore.start(),
			stop: () => dictationStore.stop(),
			cancel: () => dictationStore.cancel(),
			status: () => dictationStore.getSnapshot(),
			listWords: () => ({ words: dictationDictionary.getWords() }),
			addWord(raw?: string) {
				if (!raw || !raw.trim()) throw new Error('Usage: dictation addWord <word>');
				const res = dictationDictionary.addWord(raw);
				if (res.added) dictationStore.reloadDaemon();
				return res;
			},
			removeWord(raw?: string) {
				if (!raw || !raw.trim()) throw new Error('Usage: dictation removeWord <word>');
				const res = dictationDictionary.removeWord(raw);
				if (res.removed) dictationStore.reloadDaemon();
				return res;
			}
		};
	},

	start(ctx) {
		dictationDictionary.init();
		dictationStore.attachContext(ctx as any);
		void syncCompositorDictationBinds(ctx);

		let lastReloadKey = JSON.stringify({
			hotwordsScore: ctx.config?.hotwordsScore ?? 2.0,
			autoStructure: ctx.config?.autoStructure !== false,
			autoCleanup: ctx.config?.autoCleanup !== false,
			liveTyping: ctx.config?.liveTyping !== false,
			avoidBluetoothMic: ctx.config?.avoidBluetoothMic !== false,
			preload: ctx.config?.preload !== false,
			hotwords: ctx.config?.hotwords ?? [],
			modelDir: ctx.config?.modelDir ?? ''
		});
		useModuleConfig(
			ctx,
			{
				modelDir: '',
				liveTyping: true,
				autoCleanup: true,
				autoStructure: true,
				avoidBluetoothMic: true,
				preload: true,
				hotwordsScore: 2.0
			},
			() => {
				const nextKey = JSON.stringify({
					hotwordsScore: ctx.config?.hotwordsScore ?? 2.0,
					autoStructure: ctx.config?.autoStructure !== false,
					autoCleanup: ctx.config?.autoCleanup !== false,
					liveTyping: ctx.config?.liveTyping !== false,
					avoidBluetoothMic: ctx.config?.avoidBluetoothMic !== false,
					preload: ctx.config?.preload !== false,
					hotwords: ctx.config?.hotwords ?? [],
					modelDir: ctx.config?.modelDir ?? ''
				});
				if (nextKey !== lastReloadKey) {
					lastReloadKey = nextKey;
					dictationStore.reloadDaemon();
				}
			}
		);

		const offToggle = ctx.on('dictation:toggle', () => {
			dictationStore.toggle();
		});
		const offStart = ctx.on('dictation:start', () => {
			dictationStore.start();
		});
		const offStop = ctx.on('dictation:stop', () => {
			dictationStore.stop();
		});
		const offCancel = ctx.on('dictation:cancel', () => {
			dictationStore.cancel();
		});

		return () => {
			offToggle();
			offStart();
			offStop();
			offCancel();
			dictationStore.dispose();
			dictationStore.attachContext(null);
		};
	}
};

export default dictationModule;
