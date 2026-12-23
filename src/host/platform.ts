/**
 * Injectable Layer-1 Host Platform Adapter (`src/host/platform.ts`).
 *
 * Isolates all GJS/GTK/GDK/GdkPixbuf/Gio/GLib and Node.js filesystem/platform
 * calls behind a clean, injectable `HostPlatform` interface so business logic
 * in `src/host/*` stays 100% GTK/GI-free and alternate hosts (e.g. `sauce-host`)
 * can plug in via `setHostPlatform(...)`.
 *
 * Defaults automatically to the dual-runtime GJS/GTK4 + Node.js implementation
 * using `getHostGI` / `getNodeBuiltin` (ZERO static `gi://`, `node:*`, or `#gtk` imports).
 */

import { findProgramInPathSync, getHostGI, getNodeBuiltin, watchHostPath } from './env.ts';

export interface HostDirEntry {
	readonly name: string;
	readonly isDir: boolean;
}

export interface HostFileStatMeta {
	readonly size: number;
	readonly mtimeMs: number;
}

export interface HostImagePixels {
	readonly width: number;
	readonly height: number;
	readonly channels: number;
	readonly rowstride: number;
	readonly data: Uint8Array;
}

export interface HostDesktopAppearanceOptions {
	readonly dark?: boolean;
	readonly fontName?: string;
	readonly iconTheme?: string;
	readonly cursorTheme?: string;
	readonly cursorSize?: number;
	readonly opaque?: boolean;
}

export interface HostCssBackendProvider {
	readonly priority: number;
	load(css: string): void;
	remove(): void;
}

export interface HostCancellable {
	cancel(): void;
}

export interface HostPlatform {
	listDirectoryEntries(dirPath: string): HostDirEntry[];
	isDirectory(dirPath: string): boolean;
	ensureDirectory(dirPath: string): void;
	removeFile(filePath: string): boolean;
	removeTree(targetPath: string): boolean;
	copyFile(src: string, dst: string): boolean;
	readFileBytes(filePath: string): Uint8Array | null;
	writeTextFileAtomic(filePath: string, content: string): void;
	statFileMeta(filePath: string): HostFileStatMeta | null;
	syncDesktopAppearance(opts: HostDesktopAppearanceOptions): void;
	watchToplevelWindows?(onChange: () => void): (() => void) | null;
	sampleImagePixels(
		imagePath: string,
		maxDim: number,
		cancellable?: unknown
	): HostImagePixels | null | Promise<HostImagePixels | null>;
	createCssProvider?(priority: number): HostCssBackendProvider | null;
	watchDirectory?(
		dirPath: string,
		onChange: (filename?: string, eventType?: string) => void
	): (() => void) | null;
	createCancellable?(): HostCancellable | null;
}

let atomicTmpSeq = 0;
const runtimePidTag = (() => {
	const proc = (globalThis as { process?: { pid?: unknown } }).process;
	if (proc && typeof proc.pid === 'number') return String(proc.pid);
	return Math.floor(Math.random() * 0xffffffff).toString(16);
})();

function loadIntoGtkProvider(provider: any, css: string): void {
	if (typeof provider.load_from_string === 'function') {
		provider.load_from_string(css);
	} else if (typeof provider.load_from_data === 'function') {
		provider.load_from_data(css, -1);
	}
}

/**
 * Creates the default dual-runtime GJS/GTK4 + Node.js `HostPlatform` adapter.
 */
export function createDefaultHostPlatform(): HostPlatform {
	const blurDisabledWindows = new WeakSet<object>();

	const ensureDirectory = (dirPath: string): void => {
		if (!dirPath) return;
		const GLib = getHostGI('GLib', '2.0');
		if (GLib?.mkdir_with_parents) {
			try {
				GLib.mkdir_with_parents(dirPath, 0o755);
			} catch {
				// Ignore
			}
			return;
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				nodeFs.mkdirSync(dirPath, { recursive: true });
			} catch {
				// Ignore
			}
		}
	};

	const removeFile = (filePath: string): boolean => {
		if (!filePath) return false;
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File) {
			try {
				const f = Gio.File.new_for_path(filePath);
				if (!f.query_exists(null)) return false;
				f.delete(null);
				return true;
			} catch {
				return false;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				if (!nodeFs.existsSync(filePath)) return false;
				nodeFs.unlinkSync(filePath);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	};

	const removeTree = (targetPath: string): boolean => {
		if (!targetPath) return false;
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File) {
			try {
				const root = Gio.File.new_for_path(targetPath);
				if (!root.query_exists(null)) return false;
				const removeRec = (file: any): void => {
					const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
					if (type === Gio.FileType.DIRECTORY) {
						const en = file.enumerate_children(
							'standard::name',
							Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
							null
						);
						while (true) {
							const info = en.next_file(null);
							if (!info) break;
							removeRec(file.get_child(info.get_name()));
						}
						en.close(null);
					}
					file.delete(null);
				};
				removeRec(root);
				return true;
			} catch {
				return false;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				if (!nodeFs.existsSync(targetPath)) return false;
				nodeFs.rmSync(targetPath, { recursive: true, force: true });
				return true;
			} catch {
				return false;
			}
		}
		return false;
	};

	const copyFile = (src: string, dst: string): boolean => {
		if (!src || !dst) return false;
		const slash = dst.lastIndexOf('/');
		if (slash > 0) ensureDirectory(dst.slice(0, slash));
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File) {
			try {
				const srcFile = Gio.File.new_for_path(src);
				const dstFile = Gio.File.new_for_path(dst);
				return Boolean(srcFile.copy(dstFile, Gio.FileCopyFlags?.OVERWRITE ?? 1, null, null));
			} catch {
				return false;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				nodeFs.copyFileSync(src, dst);
				return true;
			} catch {
				return false;
			}
		}
		return false;
	};

	const readFileBytes = (filePath: string): Uint8Array | null => {
		if (!filePath) return null;
		const GLib = getHostGI('GLib', '2.0');
		if (GLib && typeof GLib.file_get_contents === 'function') {
			try {
				const [ok, bytes] = GLib.file_get_contents(filePath);
				if (!ok || !bytes) return null;
				return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
			} catch {
				return null;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				const buf = nodeFs.readFileSync(filePath);
				return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
			} catch {
				return null;
			}
		}
		return null;
	};

	const listDirectoryEntries = (dirPath: string): HostDirEntry[] => {
		if (!dirPath) return [];
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File) {
			try {
				const dir = Gio.File.new_for_path(dirPath);
				if (!dir.query_exists(null)) return [];
				const enumerator = dir.enumerate_children(
					'standard::name,standard::type',
					Gio.FileQueryInfoFlags.NONE,
					null
				);
				const out: HostDirEntry[] = [];
				let info: any;
				while ((info = enumerator.next_file(null)) !== null) {
					const name = String(info.get_name?.() ?? '');
					if (!name) continue;
					const ftype = info.get_file_type?.();
					out.push({
						name,
						isDir: ftype === (Gio.FileType?.DIRECTORY ?? 2)
					});
				}
				enumerator.close(null);
				return out;
			} catch {
				return [];
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				return nodeFs.readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
					name: entry.name,
					isDir: entry.isDirectory()
				}));
			} catch {
				return [];
			}
		}
		return [];
	};

	const isDirectory = (dirPath: string): boolean => {
		if (!dirPath) return false;
		const GLib = getHostGI('GLib', '2.0');
		if (GLib?.file_test) {
			try {
				return Boolean(GLib.file_test(dirPath, GLib.FileTest.IS_DIR));
			} catch {
				return false;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				return Boolean(nodeFs.statSync(dirPath).isDirectory());
			} catch {
				return false;
			}
		}
		return false;
	};

	const writeTextFileAtomic = (filePath: string, content: string): void => {
		const slash = filePath.lastIndexOf('/');
		if (slash > 0) ensureDirectory(filePath.slice(0, slash));
		const GLib = getHostGI('GLib', '2.0');
		const Gio = getHostGI('Gio', '2.0');
		if (GLib?.file_set_contents && Gio?.File) {
			const tmp = `${filePath}.tmp.${runtimePidTag}.${Date.now()}.${++atomicTmpSeq}`;
			try {
				GLib.file_set_contents(tmp, content);
				Gio.File.new_for_path(tmp).move(
					Gio.File.new_for_path(filePath),
					Gio.FileCopyFlags.OVERWRITE,
					null,
					null
				);
			} catch (err) {
				try {
					const f = Gio.File.new_for_path(tmp);
					if (f.query_exists(null)) f.delete(null);
				} catch {
					// Ignore cleanup failure
				}
				throw err;
			}
			return;
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		const nodePath = getNodeBuiltin<typeof import('node:path')>('node:path');
		if (nodeFs && nodePath) {
			nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true });
			const tmp = `${filePath}.tmp.${runtimePidTag}.${Date.now()}.${++atomicTmpSeq}`;
			try {
				nodeFs.writeFileSync(tmp, content, 'utf8');
				nodeFs.renameSync(tmp, filePath);
			} catch (err) {
				try {
					if (nodeFs.existsSync(tmp)) nodeFs.unlinkSync(tmp);
				} catch {
					// Ignore cleanup failure
				}
				throw err;
			}
		}
	};

	const statFileMeta = (filePath: string): HostFileStatMeta | null => {
		if (!filePath) return null;
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File) {
			try {
				const file = Gio.File.new_for_path(filePath);
				if (!file.query_exists(null)) return null;
				const info = file.query_info(
					'standard::size,time::modified,time::modified-usec',
					Gio.FileQueryInfoFlags.NONE,
					null
				);
				const size = Number(info.get_size?.() ?? 0);
				const secs = Number(info.get_attribute_uint64?.('time::modified') ?? 0);
				const usec = Number(info.get_attribute_uint32?.('time::modified-usec') ?? 0);
				return { size, mtimeMs: secs * 1000 + Math.floor(usec / 1000) };
			} catch {
				return null;
			}
		}
		const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
		if (nodeFs) {
			try {
				const st = nodeFs.statSync(filePath);
				return st ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
			} catch {
				return null;
			}
		}
		return null;
	};

	const syncDesktopAppearance = (opts: HostDesktopAppearanceOptions): void => {
		const Gio = getHostGI('Gio', '2.0');

		if (typeof opts.dark === 'boolean') {
			const scheme = opts.dark ? 'prefer-dark' : 'prefer-light';
			let synced = false;
			if (Gio?.Settings) {
				try {
					const source = Gio.SettingsSchemaSource?.get_default?.();
					const schema = source ? source.lookup('org.gnome.desktop.interface', true) : null;
					if (schema && typeof schema.has_key === 'function' && schema.has_key('color-scheme')) {
						const settings = new Gio.Settings({ settings_schema: schema });
						settings.set_string('color-scheme', scheme);
						synced = true;
					}
				} catch {
					// Fall through to gsettings fallback
				}
			}
			if (!synced && Gio?.Subprocess && findProgramInPathSync('gsettings')) {
				try {
					const proc = Gio.Subprocess.new(
						['gsettings', 'set', 'org.gnome.desktop.interface', 'color-scheme', scheme],
						Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
					);
					proc?.wait_async?.(null, () => {});
				} catch {
					// Ignore if gsettings unavailable
				}
			}
		}

		if (opts.fontName || opts.iconTheme || opts.cursorTheme || typeof opts.cursorSize === 'number') {
			try {
				const source = Gio?.SettingsSchemaSource?.get_default?.();
				const schema = source ? source.lookup('org.gnome.desktop.interface', true) : null;
				if (schema && Gio?.Settings) {
					const settings = new Gio.Settings({ settings_schema: schema });
					if (opts.fontName && schema.has_key?.('font-name')) {
						settings.set_string('font-name', opts.fontName);
					}
					if (opts.iconTheme) settings.set_string('icon-theme', opts.iconTheme);
					if (opts.cursorTheme) settings.set_string('cursor-theme', opts.cursorTheme);
					if (typeof opts.cursorSize === 'number' && opts.cursorSize >= 16) {
						settings.set_int('cursor-size', Math.round(opts.cursorSize));
					}
				}
			} catch {
				// Ignore in headless/non-GNOME environments
			}
		}

		if (typeof opts.opaque === 'boolean') {
			const Gtk = getHostGI('Gtk', '4.0');
			const toplevels = Gtk?.Window?.get_toplevels?.() ?? Gtk?.Window?.list_toplevels?.();
			if (toplevels && typeof toplevels.get_n_items === 'function') {
				try {
					const count = toplevels.get_n_items();
					for (let i = 0; i < count; i++) {
						const win = toplevels.get_item?.(i);
						if (!win || typeof win !== 'object') continue;
						try {
							if (opts.opaque) {
								win.add_css_class?.('theme-opaque');
								if (!win.has_css_class?.('no-blur')) {
									win.add_css_class?.('no-blur');
									blurDisabledWindows.add(win);
								}
								win.queue_draw?.();
							} else {
								win.remove_css_class?.('theme-opaque');
								if (blurDisabledWindows.has(win)) {
									win.remove_css_class?.('no-blur');
									blurDisabledWindows.delete(win);
								}
								win.queue_draw?.();
							}
						} catch {
							// Ignore destroyed window
						}
					}
				} catch {
					// Ignore when running headless or during teardown
				}
			}
		}
	};

	const watchToplevelWindows = (onChange: () => void): (() => void) | null => {
		const Gtk = getHostGI('Gtk', '4.0');
		const toplevels = Gtk?.Window?.get_toplevels?.();
		if (!toplevels || typeof toplevels.connect !== 'function') return null;
		try {
			const sigId = toplevels.connect('items-changed', () => {
				onChange();
			});
			return () => {
				try {
					toplevels.disconnect(sigId);
				} catch {
					// Ignore
				}
			};
		} catch {
			return null;
		}
	};

	const sampleImagePixels = (
		imagePath: string,
		maxDim: number,
		cancellable: unknown = null
	): Promise<HostImagePixels | null> => {
		const Gio = getHostGI('Gio', '2.0');
		const GLib = getHostGI('GLib', '2.0');
		const GdkPixbuf = getHostGI('GdkPixbuf', '2.0');
		if (
			!imagePath ||
			!Gio?.File?.new_for_path ||
			!GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async
		) {
			return Promise.resolve(null);
		}

		const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;

		return new Promise<HostImagePixels | null>((resolve) => {
			try {
				const file = Gio.File.new_for_path(imagePath);
				file.read_async(priority, cancellable, (f: any, res: any) => {
					let stream: any = null;
					const closeStream = () => {
						if (!stream) return;
						const s = stream;
						stream = null;
						try {
							s.close_async?.(priority, null, null);
						} catch {
							try {
								s.close?.(null);
							} catch {
								// Ignore stream close errors
							}
						}
					};

					try {
						stream = f.read_finish(res);
						if (!stream) {
							resolve(null);
							return;
						}
						GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
							stream,
							maxDim,
							maxDim,
							true,
							cancellable,
							(_src: any, res2: any) => {
								try {
									const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(res2);
									closeStream();
									if (!pb) {
										resolve(null);
										return;
									}
									const pixels = pb.get_pixels?.();
									if (!pixels) {
										resolve(null);
										return;
									}
									const data = pixels instanceof Uint8Array ? pixels : new Uint8Array(pixels);
									resolve({
										width: pb.get_width(),
										height: pb.get_height(),
										channels: pb.get_n_channels(),
										rowstride: pb.get_rowstride(),
										data
									});
								} catch {
									closeStream();
									resolve(null);
								}
							}
						);
					} catch {
						closeStream();
						resolve(null);
					}
				});
			} catch {
				resolve(null);
			}
		});
	};

	const createCssProvider = (priority: number): HostCssBackendProvider | null => {
		const Gtk = getHostGI('Gtk', '4.0');
		const Gdk = getHostGI('Gdk', '4.0');
		if (!Gtk?.CssProvider || !Gdk?.Display) return null;

		let display: any = null;
		try {
			display = Gdk.Display.get_default();
		} catch {
			return null;
		}
		if (!display) return null;

		const provider = new Gtk.CssProvider();
		let attached = false;

		return {
			priority,
			load(css: string): void {
				let currentDisplay = display;
				try {
					const latest = Gdk.Display.get_default();
					if (latest) currentDisplay = latest;
				} catch {
					// Keep previous display reference
				}
				if (attached && currentDisplay !== display) {
					try {
						Gtk.StyleContext.remove_provider_for_display(display, provider);
					} catch {
						// Display may have closed
					}
					attached = false;
				}
				display = currentDisplay;
				loadIntoGtkProvider(provider, css);
				if (!attached && display) {
					Gtk.StyleContext.add_provider_for_display(display, provider, priority);
					attached = true;
				}
			},
			remove(): void {
				if (!attached || !display) return;
				attached = false;
				try {
					Gtk.StyleContext.remove_provider_for_display(display, provider);
				} catch {
					// Ignore closed display
				}
			}
		};
	};

	const watchDirectory = (
		dirPath: string,
		onChange: (filename?: string, eventType?: string) => void
	): (() => void) | null => {
		return watchHostPath(
			dirPath,
			(ev) => {
				const kind =
					ev.event === 'created' || ev.event === 'moved-in'
						? 'created'
						: ev.event === 'deleted'
							? 'deleted'
							: 'changed';
				if (ev.basename) onChange(ev.basename, kind);
				if (ev.otherBasename && ev.otherBasename !== ev.basename) {
					onChange(ev.otherBasename, kind);
				}
			},
			{
				kind: 'dir',
				events: ['changed', 'changes-done', 'renamed', 'moved-in', 'created', 'deleted']
			}
		);
	};

	const createCancellable = (): HostCancellable | null => {
		const Gio = getHostGI('Gio', '2.0');
		if (!Gio?.Cancellable) return null;
		try {
			return new Gio.Cancellable();
		} catch {
			return null;
		}
	};

	return {
		listDirectoryEntries,
		isDirectory,
		ensureDirectory,
		removeFile,
		removeTree,
		copyFile,
		readFileBytes,
		writeTextFileAtomic,
		statFileMeta,
		syncDesktopAppearance,
		watchToplevelWindows,
		sampleImagePixels,
		createCssProvider,
		watchDirectory,
		createCancellable
	};
}

let activePlatform: HostPlatform | null = null;

/** Returns the active `HostPlatform` adapter, defaulting lazily to the GJS/GTK4 + Node implementation. */
export function getHostPlatform(): HostPlatform {
	if (!activePlatform) {
		activePlatform = createDefaultHostPlatform();
	}
	return activePlatform;
}

/** Installs a custom `HostPlatform` adapter (or resets to the default when passed `null`). */
export function setHostPlatform(platform: HostPlatform | null): void {
	activePlatform = platform;
}
