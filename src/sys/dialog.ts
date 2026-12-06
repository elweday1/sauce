import {
	alert,
	choose,
	confirm,
	openFile,
	pickColor,
	pickFolder,
	prompt,
	saveFile,
	type AlertOptions,
	type ChooseOptions,
	type ConfirmOptions,
	type DialogButtonAppearance,
	type DialogChoice,
	type FileFilterSpec,
	type OpenFileOptions,
	type PickColorOptions,
	type PickedColor,
	type PickFolderOptions,
	type PromptOptions,
	type SaveFileOptions
} from '#gtk';

export { openFile, saveFile, pickFolder, pickColor, choose, alert, confirm, prompt };
export type {
	FileFilterSpec,
	OpenFileOptions,
	SaveFileOptions,
	PickFolderOptions,
	PickColorOptions,
	PickedColor,
	DialogButtonAppearance,
	DialogChoice,
	AlertOptions,
	ConfirmOptions,
	ChooseOptions,
	PromptOptions
};
