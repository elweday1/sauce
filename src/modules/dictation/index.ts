/**
 * Live Dictation Service Module (`src/modules/dictation/index.ts`).
 *
 * Uses the compiled native C helper (`libsherpa-onnx-c-api.so`) and renders inside
 * the single unified shell OSD (`osd:show` with `kind: 'live'`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import { dictationStore } from './dictation-store.svelte.ts';

export interface DictationConfig {
	modelDir?: string;
	decodingMethod?: 'modified_beam_search' | 'greedy_search';
	beamSize?: number;
	hotwords?: string[];
	threads?: number;
	idleUnloadSec?: number;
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

function bindMatches(existing: Record<string, any>, target: Record<string, any>): boolean {
	if (existing?.key !== target.key) return false;
	if (Boolean(existing?.on_release) !== Boolean(target.on_release)) return false;
	const a = existing?.action?.Spawn;
	const b = target?.action?.Spawn;
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

async function syncCompositorDictationBinds(ctx: ModuleContext<DictationConfig>): Promise<void> {
	const comp = ctx.useOptional<CompositorBindsLike>('compositor');
	if (!comp?.getState || !comp?.patchState) return;
	try {
		const live = await comp.getState();
		const current = Array.isArray(live?.keybinds) ? live.keybinds : [];
		const hasExact =
			current.filter(isDictationSpawn).length === DESIRED_BINDS.length &&
			DESIRED_BINDS.every((d) => current.some((c) => bindMatches(c, d)));
		if (hasExact) return;
		const cleaned = current.filter((c) => !isDictationSpawn(c));
		await comp.patchState({ keybinds: [...cleaned, ...DESIRED_BINDS] }, { ephemeral: false });
		await comp.saveState?.();
	} catch (err) {
		console.warn('[dictation] Failed to sync compositor push-to-talk binds:', err);
	}
}

export const dictationModule: ModuleBehavior<DictationConfig> = {
	ipc() {
		return {
			toggle: () => dictationStore.toggle(),
			start: () => dictationStore.start(),
			stop: () => dictationStore.stop(),
			cancel: () => dictationStore.cancel(),
			status: () => dictationStore.getSnapshot()
		};
	},

	start(ctx) {
		dictationStore.attachContext(ctx as any);
		void syncCompositorDictationBinds(ctx);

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
