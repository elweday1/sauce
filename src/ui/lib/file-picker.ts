/**
 * Generic GTK4 file/folder picker bridge (`src/ui/lib/file-picker.ts`).
 *
 * Keeps GTK FileDialog usage inside `#ui` so launcher/form modules stay free of
 * direct `#gtk` imports. Falls back to an empty selection when no dialog backend
 * is available (headless / tests).
 */

import { getGI } from '#gtk';

export interface FilePickerOptions {
	title?: string;
	/** Allow selecting a directory. Takes precedence over file mode when true. */
	directories?: boolean;
	/** Allow selecting files (default true when directories is false). */
	files?: boolean;
	/** Allow selecting more than one file. */
	multiple?: boolean;
}

function filePathOf(file: any): string | null {
	try {
		const p = file?.get_path?.();
		return typeof p === 'string' && p.length > 0 ? p : null;
	} catch {
		return null;
	}
}

export async function pickFiles(options: FilePickerOptions = {}): Promise<string[]> {
	const Gtk = getGI('Gtk', '4.0');
	const FileDialog = Gtk?.FileDialog;
	if (!FileDialog) return [];

	let dialog: any;
	try {
		dialog = new FileDialog();
		if (options.title && typeof dialog.set_title === 'function') {
			dialog.set_title(String(options.title));
		}
	} catch {
		return [];
	}

	const directories = Boolean(options.directories);
	const multiple = Boolean(options.multiple);

	if (directories) {
		return await new Promise<string[]>((resolve) => {
			try {
				dialog.select_folder(null, null, (source: any, result: any) => {
					try {
						const folder =
							typeof source?.select_folder_finish === 'function'
								? source.select_folder_finish(result)
								: null;
						const p = filePathOf(folder);
						resolve(p ? [p] : []);
					} catch {
						resolve([]);
					}
				});
			} catch {
				resolve([]);
			}
		});
	}

	if (multiple && typeof dialog.open_multiple === 'function') {
		return await new Promise<string[]>((resolve) => {
			try {
				dialog.open_multiple(null, null, (source: any, result: any) => {
					try {
						const files =
							typeof source?.open_multiple_finish === 'function'
								? source.open_multiple_finish(result)
								: null;
						const out: string[] = [];
						const count = Number(files?.get_n_items?.() ?? 0);
						for (let i = 0; i < count; i++) {
							const p = filePathOf(files.get_item?.(i));
							if (p) out.push(p);
						}
						resolve(out);
					} catch {
						resolve([]);
					}
				});
			} catch {
				resolve([]);
			}
		});
	}

	return await new Promise<string[]>((resolve) => {
		try {
			dialog.open(null, null, (source: any, result: any) => {
				try {
					const file =
						typeof source?.open_finish === 'function' ? source.open_finish(result) : null;
					const p = filePathOf(file);
					resolve(p ? [p] : []);
				} catch {
					resolve([]);
				}
			});
		} catch {
			resolve([]);
		}
	});
}
