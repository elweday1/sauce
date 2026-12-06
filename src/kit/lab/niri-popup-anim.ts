import {
	applyPopupAnimSelection,
	listPopupAnimPresets,
	readCurrentPopupAnimPreset,
	type PopupAnimPresetMeta,
	type PopupAnimSelection
} from '../../modules/niri/popup-animations.ts';

export type PopupAnimPreset = PopupAnimSelection;
export type { PopupAnimPresetMeta };
export const POPUP_ANIM_PRESETS: readonly PopupAnimPresetMeta[] = listPopupAnimPresets();
export { readCurrentPopupAnimPreset };

export function applyPopupAnimPreset(preset: PopupAnimPreset): boolean {
	return applyPopupAnimSelection(preset);
}
