/**
 * Uniform Clipboard History Applet Module (`src/modules/applets/clipboard/index.ts`).
 *
 * - Requires `'clipboard'`.
 * - IPC commands: `wipe`, `status`.
 * - ZERO import-time side effects.
 */

import type { ClipboardContract } from '#modules/clipboard-daemon/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface ClipboardConfig {
	showCount?: boolean;
}

let activeCtx: ModuleContext<ClipboardConfig> | null = null;

export function getClipboardContext(): ModuleContext<ClipboardConfig> | null {
	return activeCtx;
}

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildStatus(clip: ClipboardContract) {
	const pinnedCount = clip.entries.filter((e) => Boolean(e.pinned)).length;
	return {
		total: clip.entries.length,
		pinnedCount,
		latestPreview: clip.entries[0]?.preview ?? null
	};
}

export const clipboardModule: ModuleBehavior<ClipboardConfig> = {
	surfaces: {
		pill: () => import('./ClipboardPill.svelte').then((m) => m.default),
		tile: () => import('./ClipboardTile.svelte').then((m) => m.default),
		panel: () => import('./ClipboardPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	},
	ipc(ctx) {
		const getClip = () => ctx.use<ClipboardContract>('clipboard');
		return {
			async wipe() {
				const clip = getClip();
				await clip.wipe();
				return buildStatus(clip);
			},
			status() {
				return buildStatus(getClip());
			}
		};
	}
};

export default clipboardModule;
