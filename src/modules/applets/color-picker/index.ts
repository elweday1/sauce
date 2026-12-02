import type { CompositorContract } from '#modules/niri/types';
import type { PortalContract } from '#modules/xdg-portal/types';
import {
	contrastRatio,
	copyToClipboard,
	getStateDir,
	hexToRgb,
	JsonStore,
	rgbToHsl,
	rgbToOklch
} from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface ColorPickerModuleConfig {
	maxHistory?: number;
	autoCopyFormat?: 'hex' | 'rgb' | 'hsl' | 'oklch';
}

export interface ColorPickerPersistedState {
	activeHex: string;
	history: string[];
}

export interface FormattedColorValues {
	hex: string;
	rgb: string;
	hsl: string;
	oklch: string;
	r: number;
	g: number;
	b: number;
	contrastBlack: number;
	contrastWhite: number;
}

const DEFAULT_PALETTE: ColorPickerPersistedState = {
	activeHex: '#86b7e8',
	history: ['#86b7e8', '#6ee7a8', '#fbbf24', '#ff8a94', '#c084fc', '#38bdf8']
};

let activeCtx: ModuleContext<ColorPickerModuleConfig> | null = null;
let storeInstance: JsonStore<ColorPickerPersistedState> | null = null;

/** Returns the active module context while color-picker is started. */
export function getColorPickerContext(): ModuleContext<ColorPickerModuleConfig> | null {
	return activeCtx;
}

/** Lazily initializes and returns the persisted color palette history store (ZERO import-time I/O). */
export function getColorPickerStore(): JsonStore<ColorPickerPersistedState> {
	if (!storeInstance) {
		storeInstance = new JsonStore<ColorPickerPersistedState>({
			path: `${getStateDir('shell')}/color_picker_history.json`,
			defaults: DEFAULT_PALETTE,
			debounceMs: 100
		});
	}
	return storeInstance;
}

/** Normalizes `#rgb` or `#rrggbb` into uppercase `#RRGGBB`, or `null` if invalid. */
export function normalizeHex(raw: string): string | null {
	const cleaned = raw.trim().replace(/^#/, '');
	if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
		const [r, g, b] = cleaned.split('');
		return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
	}
	if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
		return `#${cleaned}`.toUpperCase();
	}
	return null;
}

/** Computes HEX, RGB, HSL, OKLCH strings and live WCAG contrast ratios against black & white. */
export function formatColorValues(rawHex: string): FormattedColorValues {
	const hex = normalizeHex(rawHex) ?? '#86B7E8';
	const { r, g, b } = hexToRgb(hex);
	const [h, s, l] = rgbToHsl(r, g, b);
	const oklch = rgbToOklch(r, g, b);

	const hDeg = Math.round(h);
	const sPct = Math.round(s * 100);
	const lPct = Math.round(l * 100);

	const okL = (oklch.l * 100).toFixed(1);
	const okC = oklch.c.toFixed(4);
	const okH = Number.isFinite(oklch.h) ? oklch.h.toFixed(1) : '0.0';

	return {
		hex,
		rgb: `rgb(${r}, ${g}, ${b})`,
		hsl: `hsl(${hDeg}, ${sPct}%, ${lPct}%)`,
		oklch: `oklch(${okL}% ${okC} ${okH})`,
		r,
		g,
		b,
		contrastBlack: contrastRatio(hex, '#000000'),
		contrastWhite: contrastRatio(hex, '#ffffff')
	};
}

/** Classifies a WCAG 2.1 contrast ratio into AAA / AA / AA Large / Fail. */
export function wcagGrade(ratio: number): { label: string; passAA: boolean; passAAA: boolean } {
	if (ratio >= 7.0) return { label: 'AAA', passAA: true, passAAA: true };
	if (ratio >= 4.5) return { label: 'AA', passAA: true, passAAA: false };
	if (ratio >= 3.0) return { label: 'AA Large', passAA: false, passAAA: false };
	return { label: 'Fail', passAA: false, passAAA: false };
}

/** Records a newly picked or entered hex color into persisted history. */
export function recordPickedColor(rawHex: string, maxHistory = 16): string | null {
	const normalized = normalizeHex(rawHex);
	if (!normalized) return null;
	const store = getColorPickerStore();
	const cur = store.current;
	const nextHistory = [
		normalized,
		...cur.history.filter((c) => c.toUpperCase() !== normalized)
	].slice(0, Math.max(4, maxHistory));
	store.set({ activeHex: normalized, history: nextHistory });
	return normalized;
}

/** Triggers screen color picking via `PortalContract` or fallback `CompositorContract.colorPicker`. */
export async function pickScreenColor(
	portal?: PortalContract | null,
	compositor?: CompositorContract | null,
	opts: { maxHistory?: number; autoCopyFormat?: 'hex' | 'rgb' | 'hsl' | 'oklch' } = {}
): Promise<string | null> {
	let picked: string | null = null;
	if (portal?.pickColor) {
		try {
			picked = await portal.pickColor();
		} catch {
			picked = null;
		}
	}
	if (!picked && compositor?.colorPicker?.pickColor) {
		try {
			picked = await compositor.colorPicker.pickColor();
		} catch {
			picked = null;
		}
	}
	if (!picked) return null;
	const saved = recordPickedColor(picked, opts.maxHistory ?? 16);
	if (saved) {
		const fmt = formatColorValues(saved);
		const copyFormat = opts.autoCopyFormat ?? 'hex';
		copyToClipboard(fmt[copyFormat]);
	}
	return saved;
}

export const colorPickerModule: ModuleBehavior<ColorPickerModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		const runPick = () => {
			const portal = ctx.useOptional<PortalContract>('portal');
			const compositor = ctx.useOptional<CompositorContract>('compositor');
			void pickScreenColor(portal, compositor, ctx.config);
		};
		const offPick = ctx.on('color-picker:pick', runPick);
		const offShellPick = ctx.on('shell:color-picker', runPick);
		return () => {
			offPick();
			offShellPick();
			if (activeCtx === ctx) activeCtx = null;
			storeInstance?.destroy();
			storeInstance = null;
		};
	},
	surfaces: {
		tile: () => import('./ColorPickerTile.svelte').then((m) => m.default),
		panel: () => import('./ColorPickerPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		return {
			pick: async () => {
				const portal = ctx.useOptional<PortalContract>('portal');
				const compositor = ctx.useOptional<CompositorContract>('compositor');
				const hex = await pickScreenColor(portal, compositor, ctx.config);
				return { hex };
			},
			history: () => getColorPickerStore().current,
			clear: () => {
				const store = getColorPickerStore();
				store.set({ activeHex: store.current.activeHex, history: [] });
				return { cleared: true };
			}
		};
	}
};

export default colorPickerModule;
