/**
 * Pure TypeScript Keymap, Split-Hand & Geometry Definitions (`src/modules/osk/layouts.ts`).
 *
 * - Zero-GTK pure module for fast unit testing & deterministic 180 Hz layer sizing.
 * - Constant 5-row height across `alpha`, `symbols`, `symbols2`, and `numeric` so Wayland
 *   surfaces never resize or jitter when switching layouts or toggling `full` <-> `split`.
 * - Pixel-exact row width calculation keeps outer edges completely flush.
 */

export type OskMode = 'full' | 'split';
export type OskLayoutId = 'alpha' | 'symbols' | 'symbols2' | 'numeric';
export type ShiftState = 'off' | 'once' | 'caps';

export interface OskKeyModifiers {
	readonly shift: ShiftState;
	readonly ctrl: boolean;
	readonly alt: boolean;
}

export type OskKeyKind =
	| 'char'
	| 'shift'
	| 'backspace'
	| 'enter'
	| 'space'
	| 'layout'
	| 'mod-ctrl'
	| 'mod-alt'
	| 'key'
	| 'mode'
	| 'hide';

export interface OskKeyDef {
	readonly id: string;
	readonly label: string;
	readonly shiftLabel?: string;
	readonly icon?: string;
	readonly kind: OskKeyKind;
	/** Literal character/string to commit when `kind === 'char' | 'space'` (and `shiftValue` when shifted). */
	readonly value?: string;
	readonly shiftValue?: string;
	/** Target layout when `kind === 'layout'`. */
	readonly targetLayout?: OskLayoutId;
	/** Linux evdev keycode (`KEY_ESC = 1`, `KEY_TAB = 15`, `KEY_LEFT = 105`, etc.) when `kind === 'key'`. */
	readonly keycode?: number;
	/** Relative flex width weight (default `1`). */
	readonly flex?: number;
	readonly repeatable?: boolean;
	readonly tone?: 'default' | 'fn' | 'primary';
}

export interface SplitLayoutPair {
	readonly left: ReadonlyArray<readonly OskKeyDef[]>;
	readonly right: ReadonlyArray<readonly OskKeyDef[]>;
}

export interface OskMetrics {
	readonly monitorWidth: number;
	readonly scale: number;
	readonly edgeMargin: number;
	readonly bottomMargin: number;
	readonly bounceHeadroom: number;
	readonly handleHeight: number;
	readonly deckPadX: number;
	readonly deckPadTop: number;
	readonly deckPadBottom: number;
	readonly rowGap: number;
	readonly keyGap: number;
	readonly utilityRowHeight: number;
	readonly rowHeight: number;
	readonly fullWidth: number;
	readonly islandWidth: number;
	readonly fullRowInnerWidth: number;
	readonly islandRowInnerWidth: number;
	readonly stageSpanWidth: number;
	readonly deckHeight: number;
	readonly stageChildHeight: number;
	readonly stageHeight: number;
	readonly travelDistance: number;
}

export const EVDEV_ESC = 1;
export const EVDEV_BACKSPACE = 14;
export const EVDEV_TAB = 15;
export const EVDEV_ENTER = 28;
export const EVDEV_UP = 103;
export const EVDEV_LEFT = 105;
export const EVDEV_RIGHT = 106;
export const EVDEV_DOWN = 108;
export const EVDEV_DELETE = 111;

export const MOD_MASK_CTRL = 4;
export const MOD_MASK_ALT = 8;

const ch = (char: string, upper?: string, flex = 1, idSuffix = ''): OskKeyDef => ({
	id: `ch-${char}${idSuffix}`,
	label: char,
	...(upper ? { shiftLabel: upper, shiftValue: upper } : {}),
	kind: 'char',
	value: char,
	flex
});

/* ---------- Full Keyboard Rows (Every row sums to 10.0 units; Alpha home row has 0.5u symmetric stagger) ---------- */

const FULL_UTILITY_ROW: readonly OskKeyDef[] = [
	{ id: 'util-esc', label: 'Esc', kind: 'key', keycode: EVDEV_ESC, flex: 0.95, tone: 'fn' },
	{ id: 'util-tab', label: 'Tab', kind: 'key', keycode: EVDEV_TAB, flex: 0.95, tone: 'fn' },
	{ id: 'util-ctrl', label: 'Ctrl', kind: 'mod-ctrl', flex: 1.05, tone: 'fn' },
	{ id: 'util-alt', label: 'Alt', kind: 'mod-alt', flex: 1.05, tone: 'fn' },
	{
		id: 'util-left',
		label: '←',
		icon: 'keyboard_arrow_left',
		kind: 'key',
		keycode: EVDEV_LEFT,
		flex: 0.9,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'util-down',
		label: '↓',
		icon: 'keyboard_arrow_down',
		kind: 'key',
		keycode: EVDEV_DOWN,
		flex: 0.9,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'util-up',
		label: '↑',
		icon: 'keyboard_arrow_up',
		kind: 'key',
		keycode: EVDEV_UP,
		flex: 0.9,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'util-right',
		label: '→',
		icon: 'keyboard_arrow_right',
		kind: 'key',
		keycode: EVDEV_RIGHT,
		flex: 0.9,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'util-mode',
		label: 'Split',
		icon: 'view_column',
		kind: 'mode',
		flex: 1.15,
		tone: 'fn'
	},
	{
		id: 'util-hide',
		label: 'Hide',
		icon: 'keyboard_hide',
		kind: 'hide',
		flex: 1.25,
		tone: 'fn'
	}
];

const FULL_ALPHA_ROWS: ReadonlyArray<readonly OskKeyDef[]> = [
	FULL_UTILITY_ROW,
	['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'].map((c) => ch(c, c.toUpperCase())),
	['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'].map((c) => ch(c, c.toUpperCase())),
	[
		{ id: 'fn-shift', label: 'Shift', icon: 'shift', kind: 'shift', flex: 1.45, tone: 'fn' },
		...['z', 'x', 'c', 'v', 'b', 'n', 'm'].map((c) => ch(c, c.toUpperCase())),
		{
			id: 'fn-bksp',
			label: 'Back',
			icon: 'backspace',
			kind: 'backspace',
			flex: 1.55,
			repeatable: true,
			tone: 'fn'
		}
	],
	[
		{ id: 'fn-sym', label: '?123', kind: 'layout', targetLayout: 'symbols', flex: 1.45, tone: 'fn' },
		ch(',', '<', 0.9),
		{ id: 'ch-space', label: 'Space', kind: 'space', value: ' ', flex: 5.05 },
		ch('.', '>', 0.9),
		{
			id: 'fn-enter',
			label: 'Enter',
			icon: 'keyboard_return',
			kind: 'enter',
			keycode: EVDEV_ENTER,
			flex: 1.7,
			tone: 'primary'
		}
	]
];

const FULL_SYMBOLS_ROWS: ReadonlyArray<readonly OskKeyDef[]> = [
	FULL_UTILITY_ROW,
	['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map((c) => ch(c)),
	['@', '#', '$', '_', '&', '-', '+', '(', ')', '/'].map((c) => ch(c)),
	[
		{ id: 'fn-sym2', label: '=\\<', kind: 'layout', targetLayout: 'symbols2', flex: 1.45, tone: 'fn' },
		...['*', '"', "'", ':', ';', '!', '?'].map((c) => ch(c)),
		{
			id: 'fn-sym-bksp',
			label: 'Back',
			icon: 'backspace',
			kind: 'backspace',
			flex: 1.55,
			repeatable: true,
			tone: 'fn'
		}
	],
	[
		{ id: 'fn-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.45, tone: 'fn' },
		ch(',', undefined, 0.9),
		{ id: 'ch-sym-space', label: 'Space', kind: 'space', value: ' ', flex: 5.05 },
		ch('.', undefined, 0.9),
		{
			id: 'fn-sym-enter',
			label: 'Enter',
			icon: 'keyboard_return',
			kind: 'enter',
			keycode: EVDEV_ENTER,
			flex: 1.7,
			tone: 'primary'
		}
	]
];

const FULL_SYMBOLS2_ROWS: ReadonlyArray<readonly OskKeyDef[]> = [
	FULL_UTILITY_ROW,
	['~', '`', '|', '^', '=', '{', '}', '[', ']', '\\'].map((c) => ch(c)),
	['%', '<', '>', '(', ')', '-', '_', '+', '/', '*'].map((c) => ch(c)),
	[
		{ id: 'fn-back-sym', label: '?123', kind: 'layout', targetLayout: 'symbols', flex: 1.45, tone: 'fn' },
		...['!', '@', '#', '$', '&', ':', ';'].map((c) => ch(c)),
		{
			id: 'fn-sym2-bksp',
			label: 'Back',
			icon: 'backspace',
			kind: 'backspace',
			flex: 1.55,
			repeatable: true,
			tone: 'fn'
		}
	],
	[
		{ id: 'fn-sym2-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.45, tone: 'fn' },
		ch(',', undefined, 0.9),
		{ id: 'ch-sym2-space', label: 'Space', kind: 'space', value: ' ', flex: 5.05 },
		ch('.', undefined, 0.9),
		{
			id: 'fn-sym2-enter',
			label: 'Enter',
			icon: 'keyboard_return',
			kind: 'enter',
			keycode: EVDEV_ENTER,
			flex: 1.7,
			tone: 'primary'
		}
	]
];

const FULL_NUMERIC_ROWS: ReadonlyArray<readonly OskKeyDef[]> = [
	FULL_UTILITY_ROW,
	[
		ch('+', undefined, 1.35),
		ch('1', undefined, 2.3),
		ch('2', undefined, 2.3),
		ch('3', undefined, 2.3),
		{
			id: 'num-bksp',
			label: 'Back',
			icon: 'backspace',
			kind: 'backspace',
			flex: 1.75,
			repeatable: true,
			tone: 'fn'
		}
	],
	[
		ch('-', undefined, 1.35),
		ch('4', undefined, 2.3),
		ch('5', undefined, 2.3),
		ch('6', undefined, 2.3),
		{ id: 'num-space', label: 'Space', kind: 'space', value: ' ', flex: 1.75 }
	],
	[
		ch('*', undefined, 1.35),
		ch('7', undefined, 2.3),
		ch('8', undefined, 2.3),
		ch('9', undefined, 2.3),
		ch('/', undefined, 1.75)
	],
	[
		{ id: 'num-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.75, tone: 'fn' },
		ch(',', undefined, 1.35),
		ch('0', undefined, 3.2),
		ch('.', undefined, 1.35),
		{
			id: 'num-enter',
			label: 'Enter',
			icon: 'keyboard_return',
			kind: 'enter',
			keycode: EVDEV_ENTER,
			flex: 2.35,
			tone: 'primary'
		}
	]
];

/* ---------- Split-Hand Thumb Islands (Every row sums to 5.5 units on left and right) ---------- */

const SPLIT_LEFT_UTILITY: readonly OskKeyDef[] = [
	{ id: 'sp-esc', label: 'Esc', kind: 'key', keycode: EVDEV_ESC, flex: 1.0, tone: 'fn' },
	{ id: 'sp-tab', label: 'Tab', kind: 'key', keycode: EVDEV_TAB, flex: 1.0, tone: 'fn' },
	{ id: 'sp-ctrl', label: 'Ctrl', kind: 'mod-ctrl', flex: 1.1, tone: 'fn' },
	{ id: 'sp-alt', label: 'Alt', kind: 'mod-alt', flex: 1.1, tone: 'fn' },
	{ id: 'sp-mode', label: 'Full', icon: 'keyboard', kind: 'mode', flex: 1.3, tone: 'fn' }
];

const SPLIT_RIGHT_UTILITY: readonly OskKeyDef[] = [
	{
		id: 'sp-left',
		label: '←',
		icon: 'keyboard_arrow_left',
		kind: 'key',
		keycode: EVDEV_LEFT,
		flex: 1.05,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'sp-down',
		label: '↓',
		icon: 'keyboard_arrow_down',
		kind: 'key',
		keycode: EVDEV_DOWN,
		flex: 1.05,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'sp-up',
		label: '↑',
		icon: 'keyboard_arrow_up',
		kind: 'key',
		keycode: EVDEV_UP,
		flex: 1.05,
		repeatable: true,
		tone: 'fn'
	},
	{
		id: 'sp-right',
		label: '→',
		icon: 'keyboard_arrow_right',
		kind: 'key',
		keycode: EVDEV_RIGHT,
		flex: 1.05,
		repeatable: true,
		tone: 'fn'
	},
	{ id: 'sp-hide', label: 'Hide', icon: 'keyboard_hide', kind: 'hide', flex: 1.3, tone: 'fn' }
];

const SPLIT_ALPHA: SplitLayoutPair = {
	left: [
		SPLIT_LEFT_UTILITY,
		['q', 'w', 'e', 'r', 't'].map((c) => ch(c, c.toUpperCase(), 1.1, '-sl')),
		['a', 's', 'd', 'f', 'g'].map((c) => ch(c, c.toUpperCase(), 1.1, '-sl')),
		[
			{ id: 'sl-shift', label: 'Shift', icon: 'shift', kind: 'shift', flex: 1.5, tone: 'fn' },
			...['z', 'x', 'c', 'v'].map((c) => ch(c, c.toUpperCase(), 1.0, '-sl'))
		],
		[
			{ id: 'sl-sym', label: '?123', kind: 'layout', targetLayout: 'symbols', flex: 1.45, tone: 'fn' },
			ch(',', '<', 0.95, '-sl'),
			{ id: 'sl-space', label: 'Space', kind: 'space', value: ' ', flex: 3.1 }
		]
	],
	right: [
		SPLIT_RIGHT_UTILITY,
		['y', 'u', 'i', 'o', 'p'].map((c) => ch(c, c.toUpperCase(), 1.1, '-sr')),
		[
			...['h', 'j', 'k', 'l'].map((c) => ch(c, c.toUpperCase(), 1.1, '-sr')),
			ch("'", '"', 1.1, '-sr')
		],
		[
			...['b', 'n', 'm'].map((c) => ch(c, c.toUpperCase(), 1.25, '-sr')),
			{
				id: 'sr-bksp',
				label: 'Back',
				icon: 'backspace',
				kind: 'backspace',
				flex: 1.75,
				repeatable: true,
				tone: 'fn'
			}
		],
		[
			{ id: 'sr-space', label: 'Space', kind: 'space', value: ' ', flex: 2.8 },
			ch('.', '>', 0.95, '-sr'),
			{
				id: 'sr-enter',
				label: 'Enter',
				icon: 'keyboard_return',
				kind: 'enter',
				keycode: EVDEV_ENTER,
				flex: 1.75,
				tone: 'primary'
			}
		]
	]
};

const SPLIT_SYMBOLS: SplitLayoutPair = {
	left: [
		SPLIT_LEFT_UTILITY,
		['1', '2', '3', '4', '5'].map((c) => ch(c, undefined, 1.1, '-ssl')),
		['@', '#', '$', '_', '&'].map((c) => ch(c, undefined, 1.1, '-ssl')),
		[
			{ id: 'ssl-sym2', label: '=\\<', kind: 'layout', targetLayout: 'symbols2', flex: 1.5, tone: 'fn' },
			...['*', '"', "'", ':'].map((c) => ch(c, undefined, 1.0, '-ssl'))
		],
		[
			{ id: 'ssl-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.45, tone: 'fn' },
			ch(',', undefined, 0.95, '-ssl'),
			{ id: 'ssl-space', label: 'Space', kind: 'space', value: ' ', flex: 3.1 }
		]
	],
	right: [
		SPLIT_RIGHT_UTILITY,
		['6', '7', '8', '9', '0'].map((c) => ch(c, undefined, 1.1, '-ssr')),
		['-', '+', '(', ')', '/'].map((c) => ch(c, undefined, 1.1, '-ssr')),
		[
			...[';', '!', '?'].map((c) => ch(c, undefined, 1.25, '-ssr')),
			{
				id: 'ssr-bksp',
				label: 'Back',
				icon: 'backspace',
				kind: 'backspace',
				flex: 1.75,
				repeatable: true,
				tone: 'fn'
			}
		],
		[
			{ id: 'ssr-space', label: 'Space', kind: 'space', value: ' ', flex: 2.8 },
			ch('.', undefined, 0.95, '-ssr'),
			{
				id: 'ssr-enter',
				label: 'Enter',
				icon: 'keyboard_return',
				kind: 'enter',
				keycode: EVDEV_ENTER,
				flex: 1.75,
				tone: 'primary'
			}
		]
	]
};

const SPLIT_SYMBOLS2: SplitLayoutPair = {
	left: [
		SPLIT_LEFT_UTILITY,
		['~', '`', '|', '^', '='].map((c) => ch(c, undefined, 1.1, '-s2l')),
		['%', '<', '>', '(', ')'].map((c) => ch(c, undefined, 1.1, '-s2l')),
		[
			{ id: 's2l-sym', label: '?123', kind: 'layout', targetLayout: 'symbols', flex: 1.5, tone: 'fn' },
			...['@', '#', '$', '&'].map((c) => ch(c, undefined, 1.0, '-s2l'))
		],
		[
			{ id: 's2l-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.45, tone: 'fn' },
			ch(',', undefined, 0.95, '-s2l'),
			{ id: 's2l-space', label: 'Space', kind: 'space', value: ' ', flex: 3.1 }
		]
	],
	right: [
		SPLIT_RIGHT_UTILITY,
		['{', '}', '[', ']', '\\'].map((c) => ch(c, undefined, 1.1, '-s2r')),
		['_', '+', '-', '*', '/'].map((c) => ch(c, undefined, 1.1, '-s2r')),
		[
			...[';', ':', '"'].map((c) => ch(c, undefined, 1.25, '-s2r')),
			{
				id: 's2r-bksp',
				label: 'Back',
				icon: 'backspace',
				kind: 'backspace',
				flex: 1.75,
				repeatable: true,
				tone: 'fn'
			}
		],
		[
			{ id: 's2r-space', label: 'Space', kind: 'space', value: ' ', flex: 2.8 },
			ch('.', undefined, 0.95, '-s2r'),
			{
				id: 's2r-enter',
				label: 'Enter',
				icon: 'keyboard_return',
				kind: 'enter',
				keycode: EVDEV_ENTER,
				flex: 1.75,
				tone: 'primary'
			}
		]
	]
};

const SPLIT_NUMERIC: SplitLayoutPair = {
	left: [
		SPLIT_LEFT_UTILITY,
		[ch('(', undefined, 1.83, '-snl'), ch(')', undefined, 1.84, '-snl'), ch('/', undefined, 1.83, '-snl')],
		[ch('@', undefined, 1.83, '-snl'), ch('#', undefined, 1.84, '-snl'), ch('+', undefined, 1.83, '-snl')],
		[ch('-', undefined, 1.83, '-snl'), ch('*', undefined, 1.84, '-snl'), ch('_', undefined, 1.83, '-snl')],
		[
			{ id: 'snl-abc', label: 'ABC', kind: 'layout', targetLayout: 'alpha', flex: 1.8, tone: 'fn' },
			ch(',', undefined, 1.1, '-snl'),
			{ id: 'snl-space', label: 'Space', kind: 'space', value: ' ', flex: 2.6 }
		]
	],
	right: [
		SPLIT_RIGHT_UTILITY,
		[ch('1', undefined, 1.83, '-snr'), ch('2', undefined, 1.84, '-snr'), ch('3', undefined, 1.83, '-snr')],
		[ch('4', undefined, 1.83, '-snr'), ch('5', undefined, 1.84, '-snr'), ch('6', undefined, 1.83, '-snr')],
		[
			ch('7', undefined, 1.3, '-snr'),
			ch('8', undefined, 1.3, '-snr'),
			ch('9', undefined, 1.3, '-snr'),
			{
				id: 'snr-bksp',
				label: 'Back',
				icon: 'backspace',
				kind: 'backspace',
				flex: 1.6,
				repeatable: true,
				tone: 'fn'
			}
		],
		[
			ch('0', undefined, 2.2, '-snr'),
			ch('.', undefined, 1.2, '-snr'),
			{
				id: 'snr-enter',
				label: 'Enter',
				icon: 'keyboard_return',
				kind: 'enter',
				keycode: EVDEV_ENTER,
				flex: 2.1,
				tone: 'primary'
			}
		]
	]
};

export const OSK_LAYOUTS: Readonly<Record<OskLayoutId, ReadonlyArray<readonly OskKeyDef[]>>> = {
	alpha: FULL_ALPHA_ROWS,
	symbols: FULL_SYMBOLS_ROWS,
	symbols2: FULL_SYMBOLS2_ROWS,
	numeric: FULL_NUMERIC_ROWS
};

export const OSK_SPLIT_LAYOUTS: Readonly<Record<OskLayoutId, SplitLayoutPair>> = {
	alpha: SPLIT_ALPHA,
	symbols: SPLIT_SYMBOLS,
	symbols2: SPLIT_SYMBOLS2,
	numeric: SPLIT_NUMERIC
};

/**
 * Computes deterministic layer-shell viewport, slide travel distance, and floating deck widths.
 */
export function computeOskMetrics(monitorWidth: number, scale = 1, _mode: OskMode = 'full'): OskMetrics {
	const mw = Math.max(480, Math.round(Number.isFinite(monitorWidth) && monitorWidth > 0 ? monitorWidth : 1280));
	const s = Math.max(0.75, Math.min(1.45, Number.isFinite(scale) && scale > 0 ? scale : 1));

	const edgeMargin = mw >= 1000 ? 18 : 10;
	const bottomMargin = Math.round(14 * s);
	const bounceHeadroom = 24;
	const handleHeight = 20;
	const deckPadX = Math.round(14 * s);
	const deckPadTop = 6;
	const deckPadBottom = Math.round(12 * s);
	const rowGap = 6;
	const keyGap = 6;
	const utilityRowHeight = Math.round(36 * s);
	const rowHeight = Math.round(48 * s);

	const stageSpanWidth = Math.max(360, mw - 2 * edgeMargin);
	const fullWidth = Math.min(Math.round(920 * s), stageSpanWidth);

	const minCenterGap = Math.max(48, Math.round(mw * 0.14));
	const maxIslandAvail = Math.floor((stageSpanWidth - minCenterGap) / 2);
	const islandWidth = Math.max(180, Math.min(Math.round(410 * s), maxIslandAvail));

	const deckHeight =
		deckPadTop + handleHeight + utilityRowHeight + 4 * rowHeight + 5 * rowGap + deckPadBottom;
	const stageChildHeight = deckHeight + bottomMargin;
	const stageHeight = stageChildHeight + bounceHeadroom;
	const travelDistance = stageChildHeight + 16;

	return {
		monitorWidth: mw,
		scale: s,
		edgeMargin,
		bottomMargin,
		bounceHeadroom,
		handleHeight,
		deckPadX,
		deckPadTop,
		deckPadBottom,
		rowGap,
		keyGap,
		utilityRowHeight,
		rowHeight,
		fullWidth,
		islandWidth,
		fullRowInnerWidth: Math.max(240, fullWidth - 2 * deckPadX),
		islandRowInnerWidth: Math.max(150, islandWidth - 2 * deckPadX),
		stageSpanWidth,
		deckHeight,
		stageChildHeight,
		stageHeight,
		travelDistance
	};
}

/** Computes a single key's width in logical pixels inside an exact-width row. */
export function computeKeyWidthPx(
	flex: number,
	totalUnits: number,
	rowInnerWidth: number,
	keyCount: number,
	gapPx: number
): number {
	const avail = Math.max(0, rowInnerWidth - Math.max(0, keyCount - 1) * gapPx);
	if (totalUnits <= 0 || avail <= 0) return 0;
	return Math.max(16, Math.round((avail * Math.max(0.1, flex)) / totalUnits));
}

/**
 * Distributes exact pixel widths for every key in a row so `sum(widths) + gaps + 2*inset === rowInnerWidth`.
 */
export function computeRowKeyWidths(
	keys: readonly OskKeyDef[],
	rowInnerWidth: number,
	gapPx: number,
	rowInsetPx = 0
): number[] {
	if (keys.length === 0) return [];
	const targetWidth = Math.max(keys.length * 16, Math.round(rowInnerWidth - 2 * rowInsetPx));
	const avail = Math.max(keys.length * 16, targetWidth - Math.max(0, keys.length - 1) * gapPx);
	const totalUnits = keys.reduce((sum, k) => sum + (k.flex ?? 1), 0);
	const widths = keys.map((k) => {
		const raw = (avail * Math.max(0.1, k.flex ?? 1)) / Math.max(0.1, totalUnits);
		return Math.max(16, Math.floor(raw));
	});

	let rem = avail - widths.reduce((sum, w) => sum + w, 0);
	if (rem > 0) {
		const order = keys
			.map((k, idx) => ({ idx, flex: k.flex ?? 1 }))
			.sort((a, b) => b.flex - a.flex);
		let cursor = 0;
		while (rem > 0) {
			widths[order[cursor % order.length].idx] += 1;
			rem -= 1;
			cursor += 1;
		}
	}
	return widths;
}

/** Maps `zwp_text_input_v3.content_purpose` enum values to optimal keyboard layouts. */
export function purposeToLayout(purpose: number): OskLayoutId {
	// 2 = digits, 3 = number, 4 = phone, 8 = pin
	if (purpose === 2 || purpose === 3 || purpose === 4 || purpose === 8) {
		return 'numeric';
	}
	return 'alpha';
}

/** Computes the effective display label for a key given the current modifier state. */
export function getKeyDisplayLabel(key: OskKeyDef, shift: ShiftState): string {
	if (shift !== 'off' && key.shiftLabel) return key.shiftLabel;
	return key.label;
}

/** Computes the string or evdev command emitted by a key tap + whether one-shot modifiers reset. */
export function resolveKeyCommit(
	key: OskKeyDef,
	mods: OskKeyModifiers
): {
	readonly type: 'commit' | 'key';
	readonly text?: string;
	readonly keycode?: number;
	readonly modMask: number;
	readonly resetOneShot: boolean;
} | null {
	const modMask = (mods.ctrl ? MOD_MASK_CTRL : 0) | (mods.alt ? MOD_MASK_ALT : 0);

	if (key.kind === 'char' || key.kind === 'space') {
		const raw = mods.shift !== 'off' && key.shiftValue ? key.shiftValue : (key.value ?? '');
		return {
			type: 'commit',
			text: raw,
			modMask,
			resetOneShot: true
		};
	}

	if (key.kind === 'backspace') {
		return {
			type: 'key',
			keycode: EVDEV_BACKSPACE,
			modMask,
			resetOneShot: modMask > 0
		};
	}

	if (key.kind === 'enter') {
		return {
			type: 'key',
			keycode: EVDEV_ENTER,
			modMask,
			resetOneShot: modMask > 0
		};
	}

	if (key.kind === 'key' && key.keycode) {
		return {
			type: 'key',
			keycode: key.keycode,
			modMask,
			resetOneShot: modMask > 0
		};
	}

	return null;
}
