import type { CompositorContract } from '#modules/niri/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface KeyboardModuleConfig {
	alwaysShow?: boolean;
}

let activeCtx: ModuleContext<KeyboardModuleConfig> | null = null;

/** Returns the active module context while the keyboard module is started. */
export function getKeyboardContext(): ModuleContext<KeyboardModuleConfig> | null {
	return activeCtx;
}

const KNOWN_LAYOUT_CODES: ReadonlyArray<[RegExp, string]> = [
	[/\b(english|us|uk|british|american|dvorak|colemak)\b/i, 'EN'],
	[/\b(arabic)\b/i, 'AR'],
	[/\b(french|français|azerty)\b/i, 'FR'],
	[/\b(german|deutsch|qwertz)\b/i, 'DE'],
	[/\b(spanish|español)\b/i, 'ES'],
	[/\b(russian|русский)\b/i, 'RU'],
	[/\b(japanese|日本語)\b/i, 'JA'],
	[/\b(chinese|中文)\b/i, 'ZH'],
	[/\b(korean|한국어)\b/i, 'KO'],
	[/\b(italian|italiano)\b/i, 'IT'],
	[/\b(portuguese|português)\b/i, 'PT'],
	[/\b(turkish|türkçe)\b/i, 'TR'],
	[/\b(polish|polski)\b/i, 'PL'],
	[/\b(dutch|nederlands)\b/i, 'NL'],
	[/\b(swedish|svenska)\b/i, 'SV'],
	[/\b(ukrainian)\b/i, 'UK'],
	[/\b(hebrew)\b/i, 'HE'],
	[/\b(persian|farsi)\b/i, 'FA'],
	[/\b(greek)\b/i, 'EL']
];

/** Formats an XKB layout display name into a crisp 2-3 letter bar code (e.g. `English (US)` -> `EN`). */
export function formatLayoutShortCode(layoutName: string): string {
	const trimmed = layoutName.trim();
	if (!trimmed) return 'KB';
	for (const [pattern, code] of KNOWN_LAYOUT_CODES) {
		if (pattern.test(trimmed)) return code;
	}
	const letters = trimmed.replace(/[^A-Za-z]/g, '');
	return (letters.slice(0, 2) || trimmed.slice(0, 2)).toUpperCase();
}

export const keyboardModule: ModuleBehavior<KeyboardModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./KeyboardPill.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const compositor = ctx.use<CompositorContract>('compositor');
		return {
			status: () => {
				const kl = compositor.keyboardLayouts;
				return {
					available: Boolean(kl),
					names: kl?.names ?? [],
					currentIdx: kl?.currentIdx ?? 0,
					currentName: kl?.currentName ?? ''
				};
			},
			next: async () => {
				await compositor.keyboardLayouts?.switchNext();
				return {
					currentIdx: compositor.keyboardLayouts?.currentIdx ?? 0,
					currentName: compositor.keyboardLayouts?.currentName ?? ''
				};
			},
			switchTo: async (idxStr: string) => {
				const idx = Number.parseInt(idxStr, 10);
				if (!Number.isFinite(idx) || idx < 0) {
					throw new Error(`Invalid keyboard layout index "${idxStr}"`);
				}
				await compositor.keyboardLayouts?.switchTo(idx);
				return {
					currentIdx: compositor.keyboardLayouts?.currentIdx ?? idx,
					currentName: compositor.keyboardLayouts?.currentName ?? ''
				};
			}
		};
	}
};

export default keyboardModule;
