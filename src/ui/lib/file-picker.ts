/**
 * Generic GTK4 file/folder picker bridge (`src/ui/lib/file-picker.ts`).
 * Delegates directly to `#sys/dialog` (`openFile` / `pickFolder`).
 */

import { openFile, pickFolder } from '#sys/dialog';

export interface FilePickerOptions {
	title?: string;
	directories?: boolean;
	files?: boolean;
	multiple?: boolean;
}

export async function pickFiles(options: FilePickerOptions = {}): Promise<string[]> {
	if (options.directories) {
		return (await pickFolder({ title: options.title, multiple: Boolean(options.multiple) })) ?? [];
	}
	return (await openFile({ title: options.title, multiple: Boolean(options.multiple) })) ?? [];
}
