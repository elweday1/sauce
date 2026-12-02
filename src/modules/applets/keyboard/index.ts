import type { CompositorContract } from './deps.types.ts';
import { getAllDbusProperties } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface KeyboardModuleConfig {
	alwaysShow?: boolean;
}

let activeCtx: ModuleContext<KeyboardModuleConfig> | null = null;
let fallbackLocale1Layouts: string[] = [];

/** Returns the active module context while the keyboard module is started. */
export function getKeyboardContext(): ModuleContext<KeyboardModuleConfig> | null {
	return activeCtx;
}

/** Reads configured XKB layouts from `org.freedesktop.locale1` D-Bus as a compositor-independent fallback. */
export async function probeLocale1LayoutsAsync(): Promise<string[]> {
	try {
		const props = await getAllDbusProperties({
			bus: 'system',
			name: 'org.freedesktop.locale1',
			path: '/org/freedesktop/locale1',
			iface: 'org.freedesktop.locale1'
		});
		const list = String(props?.X11Layout ?? '')
			.split(',')
			.map((s) => s.trim().toUpperCase())
			.filter(Boolean);
		if (list.length > 0) {
			fallbackLocale1Layouts = list;
		}
		return list;
	} catch {
		return fallbackLocale1Layouts;
	}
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
		void probeLocale1LayoutsAsync();
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./KeyboardPill.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const compositor = ctx.useOptional<CompositorContract>('compositor');
		return {
			status: () => {
				const kl = compositor?.keyboardLayouts;
				const names = kl && kl.names.length > 0 ? kl.names : fallbackLocale1Layouts;
				const currentIdx = kl && kl.names.length > 0 ? kl.currentIdx : 0;
				return {
					available: names.length > 0,
					canSwitch: Boolean(kl),
					names,
					currentIdx,
					currentName: kl?.currentName || names[currentIdx] || ''
				};
			},
			next: async () => {
				await compositor?.keyboardLayouts?.switchNext();
				const kl = compositor?.keyboardLayouts;
				return {
					currentIdx: kl?.currentIdx ?? 0,
					currentName: kl?.currentName ?? ''
				};
			},
			switchTo: async (idxStr: string) => {
				const idx = Number.parseInt(idxStr, 10);
				if (!Number.isFinite(idx) || idx < 0) {
					throw new Error(`Invalid keyboard layout index "${idxStr}"`);
				}
				await compositor?.keyboardLayouts?.switchTo(idx);
				const kl = compositor?.keyboardLayouts;
				return {
					currentIdx: kl?.currentIdx ?? idx,
					currentName: kl?.currentName ?? ''
				};
			}
		};
	}
};

export default keyboardModule;
