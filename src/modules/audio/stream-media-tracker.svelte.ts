/**
 * Continuous Per-Stream Media Binding Tracker (`src/modules/audio/stream-media-tracker.svelte.ts`).
 *
 * Continuously correlates PipeWire playback streams (`AudioContract`) with live MPRIS players
 * (`MediaContract`) while the shell runs so multi-stream browser tabs/PWAs retain accurate
 * identities, cover artwork, and playing/paused state without window-guessing.
 */

import type { ModuleContext } from '#host';
import type { AudioContract, MediaContract } from './deps.types.ts';
import {
	createStreamCorrelationState,
	stepStreamCorrelation,
	type BoundStreamMedia
} from './stream-media.ts';

let bindingsByStreamId = $state.raw<Record<string, BoundStreamMedia>>({});

export function getStreamMediaBinding(streamId: string | number): BoundStreamMedia | null {
	return bindingsByStreamId[String(streamId)] ?? null;
}

export function getAllStreamMediaBindings(): Readonly<Record<string, BoundStreamMedia>> {
	return bindingsByStreamId;
}

function sameBindingRecord(a: BoundStreamMedia | undefined, b: BoundStreamMedia | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.busName === b.busName &&
		a.identity === b.identity &&
		(a.desktopEntry ?? '') === (b.desktopEntry ?? '') &&
		(a.tabId ?? null) === (b.tabId ?? null) &&
		a.title === b.title &&
		a.artist === b.artist &&
		a.album === b.album &&
		(a.artLocalPath ?? null) === (b.artLocalPath ?? null) &&
		a.livePlaying === b.livePlaying &&
		a.updatedAt === b.updatedAt
	);
}

function mapsEqual(
	a: ReadonlyMap<string, BoundStreamMedia>,
	b: ReadonlyMap<string, BoundStreamMedia>
): boolean {
	if (a.size !== b.size) return false;
	for (const [k, v] of a.entries()) {
		if (!sameBindingRecord(v, b.get(k))) return false;
	}
	return true;
}

export function startStreamMediaTracker(ctx: ModuleContext): () => void {
	let mediaRev = $state(0);
	let corrState = createStreamCorrelationState();

	const bumpMedia = () => {
		mediaRev += 1;
	};
	const offEn = ctx.on('host:module-enabled', bumpMedia);
	const offDis = ctx.on('host:module-disabled', bumpMedia);
	const offRel = ctx.on('host:module-reloaded', bumpMedia);
	const offStart = ctx.on('host:started', bumpMedia);

	const stopRoot = $effect.root(() => {
		$effect(() => {
			void mediaRev;
			const audio = ctx.useOptional<AudioContract>('audio');
			const media = ctx.useOptional<MediaContract>('media');
			const streams = audio?.streams ?? [];
			const nextState = stepStreamCorrelation(corrState, streams, media, Date.now());
			const changed = !mapsEqual(corrState.bindings, nextState.bindings);
			corrState = nextState;

			if (changed) {
				const nextObj: Record<string, BoundStreamMedia> = {};
				for (const [k, v] of nextState.bindings.entries()) {
					nextObj[k] = v;
				}
				bindingsByStreamId = nextObj;
			}
		});
	});

	return () => {
		offEn();
		offDis();
		offRel();
		offStart();
		stopRoot();
		corrState = createStreamCorrelationState();
		bindingsByStreamId = {};
	};
}
