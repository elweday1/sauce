/**
 * Self-contained Kit Lab Animation Preset Catalog (`src/kit/lab/niri-popup-anim.ts`).
 *
 * Keeps `src/kit/` 100% independent from `src/modules/` while preserving
 * interactive preview controls in the Kit design lab.
 */

export type PopupAnimPreset = string;

export interface PopupAnimPresetMeta {
	readonly id: string;
	readonly label: string;
	readonly shortLabel: string;
	readonly description: string;
}

export const POPUP_ANIM_PRESETS: readonly PopupAnimPresetMeta[] = [
	{
		id: 'theme',
		label: 'Follow Theme',
		shortLabel: 'Theme',
		description: 'Use motion curve and shaders from the active theme'
	},
	{
		id: 'smooth',
		label: 'Smooth Spring',
		shortLabel: 'Smooth',
		description: 'Balanced eased slide and fade transition'
	},
	{
		id: 'snappy',
		label: 'Snappy Pop',
		shortLabel: 'Snappy',
		description: 'Fast crisp spring pop-in animation'
	},
	{
		id: 'off',
		label: '0ms (Off)',
		shortLabel: '0ms',
		description: 'Disable popup animations'
	}
];

export function readCurrentPopupAnimPreset(): PopupAnimPreset {
	return 'theme';
}

export function applyPopupAnimPreset(_preset: PopupAnimPreset): boolean {
	return true;
}
