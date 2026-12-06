import type { CompositorContract } from './deps.types.ts';
import type { PortalContract } from './deps.types.ts';
import { clipboard } from '#sys/desktop';
import { getStateDir, JsonStore } from '#sys/storage';
import { contrastRatio, hexToRgb, rgbToHsl, rgbToOklch } from '#ui/theme';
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
	activeHex: '#86B7E8',
	history: ['#86B7E8', '#6EE7A8', '#FBBF24', '#FF8A94', '#C084FC', '#38BDF8']
};

const VALID_COPY_FORMATS = new Set(['hex', 'rgb', 'hsl', 'oklch'] as const);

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
	const existing = Array.isArray(cur.history) ? cur.history : [];
	const limit = Math.max(4, Math.floor(Number.isFinite(maxHistory) ? maxHistory : 16));
	const seen = new Set<string>([normalized]);
	const nextHistory: string[] = [normalized];
	for (const entry of existing) {
		if (typeof entry !== 'string') continue;
		const normEntry = normalizeHex(entry);
		if (!normEntry || seen.has(normEntry)) continue;
		seen.add(normEntry);
		nextHistory.push(normEntry);
		if (nextHistory.length >= limit) break;
	}
	store.set({ activeHex: normalized, history: nextHistory });
	return normalized;
}

async function pickRawScreenColor(
	portal?: PortalContract | null,
	compositor?: CompositorContract | null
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
	return picked;
}

function saveAndCopyColor(
	rawPicked: string,
	opts: { maxHistory?: number; autoCopyFormat?: 'hex' | 'rgb' | 'hsl' | 'oklch' }
): string | null {
	const saved = recordPickedColor(rawPicked, opts.maxHistory ?? 16);
	if (saved) {
		const fmt = formatColorValues(saved);
		const copyFormat =
			opts.autoCopyFormat && VALID_COPY_FORMATS.has(opts.autoCopyFormat)
				? opts.autoCopyFormat
				: 'hex';
		clipboard.writeText(fmt[copyFormat]);
	}
	return saved;
}

/** Triggers screen color picking via `PortalContract` or fallback `CompositorContract.colorPicker`. */
export async function pickScreenColor(
	portal?: PortalContract | null,
	compositor?: CompositorContract | null,
	opts: { maxHistory?: number; autoCopyFormat?: 'hex' | 'rgb' | 'hsl' | 'oklch' } = {}
): Promise<string | null> {
	const picked = await pickRawScreenColor(portal, compositor);
	if (!picked) return null;
	return saveAndCopyColor(picked, opts);
}

let inFlightPick: Promise<string | null> | null = null;
let moduleEpoch = 0;

function runContextPick(ctx: ModuleContext<ColorPickerModuleConfig>): Promise<string | null> {
	if (inFlightPick) return inFlightPick;
	const epoch = moduleEpoch;
	const portal = ctx.useOptional<PortalContract>('portal');
	const compositor = ctx.useOptional<CompositorContract>('compositor');
	const promise = pickRawScreenColor(portal, compositor)
		.then((picked) => {
			if (!picked || epoch !== moduleEpoch) return null;
			return saveAndCopyColor(picked, ctx.config);
		})
		.finally(() => {
			if (inFlightPick === promise) inFlightPick = null;
		});
	inFlightPick = promise;
	return promise;
}

export const colorPickerModule: ModuleBehavior<ColorPickerModuleConfig> = {
	start(ctx) {
		moduleEpoch += 1;
		activeCtx = ctx;
		const runPick = () => {
			if (activeCtx !== ctx) return;
			void runContextPick(ctx);
		};
		const offPick = ctx.on('color-picker:pick', runPick);
		const offShellPick = ctx.on('shell:color-picker', runPick);
		return () => {
			moduleEpoch += 1;
			offPick();
			offShellPick();
			inFlightPick = null;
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
				const hex = await runContextPick(ctx);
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
