/** Extracted from theme-manager.ts (pure refactor). */
import { getEnv, getHomeDir, getHostGI, getNodeBuiltin, readTextFileSync } from './env.ts';


export interface WriteTextFileOptions {
	private?: boolean;
	cancellable?: any;
}

export function getUserStateDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_state_dir === 'function') {
		try {
			const dir = GLib.get_user_state_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_STATE_HOME') ?? `${getHomeDir()}/.local/state`;
}

export function getUserCacheDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_cache_dir === 'function') {
		try {
			const dir = GLib.get_user_cache_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_CACHE_HOME') ?? `${getHomeDir()}/.cache`;
}
/**
 * Non-blocking atomic UTF-8 file writer using `Gio.File.replace_contents_bytes_async` /
 * `replace_contents_async` in GJS (or `node:fs/promises` in Node.js tests).
 * When `options.private` is `true`, enforces `0700` parent directory and `0600` file permissions.
 */
export async function writeTextFileAsync(
	filePath: string,
	content: string,
	options: WriteTextFileOptions = {}
): Promise<boolean> {
	const isPrivate = Boolean(options.private);
	const dirMode = isPrivate ? 0o700 : 0o755;
	const fileMode = isPrivate ? 0o600 : 0o644;

	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	if (Gio?.File && GLib) {
		try {
			const dir =
				typeof GLib.path_get_dirname === 'function'
					? GLib.path_get_dirname(filePath)
					: filePath.slice(0, filePath.lastIndexOf('/'));
			if (dir && typeof GLib.mkdir_with_parents === 'function') {
				GLib.mkdir_with_parents(dir, dirMode);
				if (isPrivate) {
					try {
						Gio.File.new_for_path(dir).set_attribute_uint32?.(
							'unix::mode',
							0o700,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							null
						);
					} catch {
						// Ignore filesystems without unix::mode
					}
				}
			}

			const encoded = new TextEncoder().encode(content);
			const file = Gio.File.new_for_path(filePath);
			const flags =
				(isPrivate ? (Gio.FileCreateFlags?.PRIVATE ?? 1) : (Gio.FileCreateFlags?.NONE ?? 0)) |
				(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);

			return await new Promise<boolean>((resolve) => {
				const onDone = (f: any, res: any) => {
					try {
						f.replace_contents_finish(res);
						if (isPrivate) {
							try {
								f.set_attribute_uint32?.(
									'unix::mode',
									0o600,
									Gio.FileQueryInfoFlags?.NONE ?? 0,
									null
								);
							} catch {
								// Ignore filesystems without unix::mode
							}
						}
						resolve(true);
					} catch {
						resolve(false);
					}
				};

				try {
					if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
						file.replace_contents_bytes_async(
							new GLib.Bytes(encoded),
							null,
							false,
							flags,
							options.cancellable ?? null,
							onDone
						);
					} else if (typeof file.replace_contents_async === 'function') {
						file.replace_contents_async(
							encoded,
							null,
							false,
							flags,
							options.cancellable ?? null,
							onDone
						);
					} else {
						resolve(false);
					}
				} catch {
					resolve(false);
				}
			});
		} catch {
			return false;
		}
	}

	const fsPromises = getNodeBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
	if (fsPromises) {
		try {
			const slash = filePath.lastIndexOf('/');
			if (slash > 0) {
				await fsPromises.mkdir(filePath.slice(0, slash), { recursive: true, mode: dirMode });
			}
			await fsPromises.writeFile(filePath, content, { encoding: 'utf8', mode: fileMode });
			if (isPrivate) {
				await fsPromises.chmod(filePath, 0o600).catch(() => {});
			}
			return true;
		} catch {
			return false;
		}
	}

	return false;
}

export function readJsonFileSync<T>(filePath: string): T | null {
	const text = readTextFileSync(filePath);
	if (!text) return null;
	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}
