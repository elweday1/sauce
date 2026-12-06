import { loadCss } from '#ui/theme';
import {
	compileThemeManifestCss,
	resolveThemeAxes,
	solveReadableOnColor,
	type ThemeManifest,
	type ThemeMode
} from '#host/theme-compiler';
import tokensCss from '../../styles/tokens.css';
import kitCss from '../kit.css';
import glassManifest from '../../../presets/style/themes/glass/theme.json';
import minimalManifest from '../../../presets/style/themes/minimal/theme.json';
import brutalistManifest from '../../../presets/style/themes/brutalist/theme.json';
import expressiveManifest from '../../../presets/style/themes/expressive/theme.json';
import adwaitaManifest from '../../../presets/style/themes/adwaita/theme.json';
import editorialManifest from '../../../presets/style/themes/editorial/theme.json';
import phosphorManifest from '../../../presets/style/themes/phosphor/theme.json';

export type LabThemeId = 'glass' | 'minimal' | 'brutalist' | 'expressive' | 'adwaita' | 'editorial' | 'phosphor';

export const LAB_THEME_OPTIONS: Array<{ value: LabThemeId; label: string; blurDefault: boolean }> = [
	{ value: 'glass', label: 'Liquid Glass', blurDefault: true },
	{ value: 'minimal', label: 'Zen Monochrome', blurDefault: false },
	{ value: 'brutalist', label: 'Swiss Brutalist', blurDefault: false },
	{ value: 'expressive', label: 'M3 Expressive', blurDefault: true },
	{ value: 'adwaita', label: 'Adwaita Sleek', blurDefault: true },
	{ value: 'editorial', label: 'Editorial Ink', blurDefault: false },
	{ value: 'phosphor', label: 'CRT Phosphor', blurDefault: false }
];

const MANIFESTS: Record<LabThemeId, ThemeManifest> = {
	glass: glassManifest as ThemeManifest,
	minimal: minimalManifest as ThemeManifest,
	brutalist: brutalistManifest as ThemeManifest,
	expressive: expressiveManifest as ThemeManifest,
	adwaita: adwaitaManifest as ThemeManifest,
	editorial: editorialManifest as ThemeManifest,
	phosphor: phosphorManifest as ThemeManifest
};

const DEFAULT_DARK_PALETTE = {
	bg: '#12151c',
	surface: '#191d26',
	card: '#222733',
	fg: '#f3f6fc',
	muted: '#9aa5b8',
	primary: '#6ea8fe',
	onPrimary: '#0b1018',
	primaryContainer: '#233654',
	secondary: '#9ec5fe',
	border: '#3b4659',
	error: '#f87171',
	warning: '#fbbf24',
	info: '#38bdf8'
};

const HIGH_CONTRAST_DARK_PALETTE = {
	bg: '#000000',
	surface: '#0a0a0a',
	card: '#121212',
	fg: '#ffffff',
	muted: '#e6e6e6',
	primary: '#ffe600',
	onPrimary: '#000000',
	primaryContainer: '#262200',
	secondary: '#70e1ff',
	border: '#ffffff',
	error: '#ff7a8a',
	warning: '#ffe600',
	info: '#70e1ff'
};

const HIGH_CONTRAST_LIGHT_PALETTE = {
	bg: '#ffffff',
	surface: '#f5f5f5',
	card: '#ffffff',
	fg: '#000000',
	muted: '#1f1f1f',
	primary: '#0044cc',
	onPrimary: '#ffffff',
	primaryContainer: '#d6e4ff',
	secondary: '#003399',
	border: '#000000',
	error: '#b00020',
	warning: '#8a5300',
	info: '#0044cc'
};

let baseCssInitialized = false;
let disposeActiveTheme: (() => void) | null = null;

export interface AppliedLabTheme {
	id: LabThemeId;
	label: string;
	mode: ThemeMode;
	blurEnabled: boolean;
	blurRadius: number;
	instant: boolean;
	highContrast: boolean;
	cssBytes: number;
}

export function ensureBaseKitCss(): void {
	if (baseCssInitialized) return;
	baseCssInitialized = true;
	loadCss(tokensCss, 700);
	loadCss(kitCss, 750);
}

export function applyLabTheme(
	themeId: LabThemeId,
	mode: ThemeMode,
	forceInstant: boolean,
	highContrast = false
): AppliedLabTheme {
	ensureBaseKitCss();

	const manifest = MANIFESTS[themeId] ?? MANIFESTS.glass;
	const axes = resolveThemeAxes(manifest);
	const instant = forceInstant || axes.motion.feel === 'instant' || axes.motion.scale <= 0;
	if (instant) {
		axes.motion.feel = 'instant';
		axes.motion.scale = 0;
		axes.motion.reduceMotion = true;
	}

	const rawPal =
		mode === 'light'
			? (manifest.palette?.light ?? manifest.palette?.dark ?? DEFAULT_DARK_PALETTE)
			: (manifest.palette?.dark ?? manifest.palette?.light ?? DEFAULT_DARK_PALETTE);
	const pal = highContrast
		? mode === 'light'
			? { ...HIGH_CONTRAST_LIGHT_PALETTE }
			: { ...HIGH_CONTRAST_DARK_PALETTE }
		: { ...DEFAULT_DARK_PALETTE, ...rawPal };

	if (highContrast) {
		axes.material.opaque = true;
		axes.material.blur.enabled = false;
		axes.stroke.width = Math.max(2, axes.stroke.width);
	}

	const compiled = compileThemeManifestCss(axes, pal, false);
	const blurEnabled = !highContrast && axes.material.blur.enabled && axes.material.finish !== 'flat';
	const glassBarBg = blurEnabled
		? `color-mix(in srgb, ${pal.surface} ${mode === 'light' ? '54%' : '42%'}, transparent)`
		: pal.surface;
	const glassPopoverBg = blurEnabled
		? `color-mix(in srgb, ${pal.surface} ${mode === 'light' ? '64%' : '52%'}, transparent)`
		: pal.surface;
	const cardBg = blurEnabled
		? `color-mix(in srgb, ${pal.card} ${mode === 'light' ? '58%' : '46%'}, transparent)`
		: pal.card;
	const wellBg = blurEnabled
		? `color-mix(in srgb, ${pal.bg} ${mode === 'light' ? '62%' : '55%'}, transparent)`
		: pal.bg;
	const effectiveFg = blurEnabled
		? mode === 'light'
			? '#0f172a'
			: '#ffffff'
		: pal.fg;
	const effectiveMuted = blurEnabled
		? mode === 'light'
			? '#334155'
			: '#d6deeb'
		: pal.muted;
	const extraCss = [
		`@define-color window_fg_color ${effectiveFg};`,
		`@define-color view_fg_color ${effectiveFg};`,
		`@define-color card_fg_color ${effectiveFg};`,
		`@define-color popover_fg_color ${effectiveFg};`,
		`@define-color shell_primary ${pal.primary};`,
		`@define-color shell_secondary ${pal.secondary};`,
		`@define-color shell_primary_container ${pal.primaryContainer};`,
		`@define-color shell_error ${pal.error};`,
		`@define-color shell_warning ${pal.warning};`,
		`@define-color shell_success ${mode === 'light' ? '#15803d' : '#4ade80'};`,
		`:root {`,
		`\t--shell-fg: ${effectiveFg};`,
		`\t--shell-fg-muted: ${effectiveMuted};`,
		`\t--shell-stroke-width: ${axes.stroke.width}px;`,
		`\t--shell-pad: ${axes.density.pad}px;`,
		`\t--shell-glass-bar: ${glassBarBg};`,
		`\t--shell-glass-popover: ${glassPopoverBg};`,
		`\t--shell-surface-popover: ${glassPopoverBg};`,
		`\t--shell-card-bg: ${cardBg};`,
		`\t--shell-well-bg: ${wellBg};`,
		`\t--shell-on-secondary: ${solveReadableOnColor(pal.secondary)};`,
		`\t--shell-on-primary-container: ${solveReadableOnColor(pal.primaryContainer)};`,
		instant ? `\t--shell-anim-scale: 0;` : '',
		`}`
	]
		.filter(Boolean)
		.join('\n');

	const fullThemeCss = `${compiled}\n${extraCss}\n`;
	const nextDispose = loadCss(fullThemeCss, 801);
	if (disposeActiveTheme) {
		try {
			disposeActiveTheme();
		} catch {
			// ignore stale provider
		}
	}
	disposeActiveTheme = nextDispose;

	const radiusToken = Math.max(0, Math.min(28, Math.round(axes.shape.radius))) as
		| 0
		| 8
		| 10
		| 12
		| 13
		| 14
		| 16
		| 18
		| 20
		| 22
		| 24
		| 28;

	return {
		id: themeId,
		label: manifest.label ?? themeId,
		mode,
		blurEnabled,
		blurRadius: blurEnabled ? radiusToken : 0,
		instant,
		highContrast,
		cssBytes: fullThemeCss.length
	};
}
