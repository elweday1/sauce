import { getGI, isGjsEnvironment } from '#gtk';
import { bindAbortToCancellable, getNodeBuiltin, isAbortError, throwIfAborted } from './abort.ts';
import {
	FsError,
	type DirEntry,
	type FileKind,
	type FileStat,
	type FsErrorCode,
	type FsOpts,
	type FsVolumeStat,
	type Unsubscribe,
	type WatchEvent,
	type WatchEventKind,
	type WriteOpts
} from './types.ts';

export interface FsAdapter {
	readText(path: string, opts?: FsOpts): Promise<string>;
	readTextSync(path: string): string;
	writeText(path: string, content: string, opts?: WriteOpts): Promise<void>;
	writeTextSync(path: string, content: string, opts?: Omit<WriteOpts, 'signal'>): void;
	readBytes(path: string, opts?: FsOpts): Promise<Uint8Array>;
	writeBytes(path: string, data: Uint8Array, opts?: WriteOpts): Promise<void>;
	exists(path: string, opts?: FsOpts): Promise<boolean>;
	existsSync(path: string): boolean;
	stat(path: string, opts?: FsOpts): Promise<FileStat | null>;
	listDir(path: string, opts?: FsOpts): Promise<DirEntry[]>;
	listDirSync(path: string): DirEntry[];
	mkdir(path: string, opts?: FsOpts & { recursive?: boolean; mode?: number }): Promise<void>;
	chmod?(path: string, mode: number, opts?: FsOpts): Promise<void>;
	readLink?(path: string, opts?: FsOpts): Promise<string | null>;
	touch?(path: string, opts?: FsOpts): Promise<void>;
	statFs?(path: string, opts?: FsOpts): Promise<FsVolumeStat | null>;
	copy(src: string, dst: string, opts?: FsOpts & { overwrite?: boolean }): Promise<void>;
	copyNoClobber?(src: string, dst: string, opts?: FsOpts): Promise<boolean>;
	move(src: string, dst: string, opts?: FsOpts & { overwrite?: boolean }): Promise<void>;
	remove(path: string, opts?: FsOpts & { recursive?: boolean }): Promise<void>;
	trash?(path: string, opts?: FsOpts): Promise<boolean>;
	watch(path: string, onEvent: (ev: WatchEvent) => void): Unsubscribe;
}

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

function mapErrorCode(err: unknown): FsErrorCode {
	if (err instanceof FsError) return err.code;
	if (isAbortError(err)) return 'EABORTED';
	const code = (err as { code?: unknown })?.code;
	if (
		code === 'ENOENT' ||
		code === 'EACCES' ||
		code === 'EEXIST' ||
		code === 'EISDIR' ||
		code === 'ENOTDIR'
	) {
		return code;
	}
	if (code === 'EPERM') return 'EACCES';
	const msg = String((err as { message?: unknown })?.message ?? err).toLowerCase();
	if (msg.includes('no such file') || msg.includes('not found') || msg.includes('does not exist')) {
		return 'ENOENT';
	}
	if (msg.includes('permission denied') || msg.includes('not permitted') || msg.includes('access')) {
		return 'EACCES';
	}
	if (msg.includes('file exists') || msg.includes('already exists')) return 'EEXIST';
	if (msg.includes('is a directory')) return 'EISDIR';
	if (msg.includes('not a directory')) return 'ENOTDIR';
	return 'EIO';
}

function toFsError(err: unknown, targetPath: string): FsError {
	if (err instanceof FsError) return err;
	return new FsError(
		mapErrorCode(err),
		targetPath,
		err instanceof Error ? err.message : String(err),
		err
	);
}

function createGjsFsAdapter(): FsAdapter {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');

	const ensureParentDir = (filePath: string) => {
		const dir = GLib?.path_get_dirname?.(filePath);
		if (dir && typeof GLib?.mkdir_with_parents === 'function') {
			GLib.mkdir_with_parents(dir, 0o755);
		}
	};

	const chmodIfRequested = (filePath: string, mode?: number) => {
		if (mode === undefined || !Gio?.File) return;
		try {
			const f = Gio.File.new_for_path(filePath);
			f.set_attribute_uint32?.('unix::mode', mode, Gio.FileQueryInfoFlags.NONE, null);
		} catch {
			// best effort
		}
	};

	const mapGioFileType = (ft: number): FileKind => {
		const T = Gio?.FileType;
		if (!T) return 'other';
		if (ft === T.REGULAR) return 'file';
		if (ft === T.DIRECTORY) return 'directory';
		if (ft === T.SYMBOLIC_LINK) return 'symlink';
		return 'other';
	};

	const closeGioObjectAsync = (obj: any) => {
		if (!obj) return;
		try {
			if (typeof obj.close_async === 'function') {
				obj.close_async(GLib.PRIORITY_DEFAULT ?? 0, null, (s: any, res: any) => {
					try {
						s.close_finish?.(res);
					} catch {
						// ignore
					}
				});
			} else {
				obj.close?.(null);
			}
		} catch {
			// ignore
		}
	};

	const enumerateChildrenAllAsync = (
		dir: any,
		dirPath: string,
		attributes: string,
		cancellable: any
	): Promise<any[]> =>
		new Promise<any[]>((resolve, reject) => {
			const priority = GLib.PRIORITY_DEFAULT ?? 0;
			const flags = Gio.FileQueryInfoFlags.NONE;
			if (typeof dir.enumerate_children_async !== 'function') {
				try {
					const enumerator = dir.enumerate_children(attributes, flags, cancellable);
					const items: any[] = [];
					for (;;) {
						const info = enumerator.next_file(cancellable);
						if (!info) break;
						items.push(info);
					}
					enumerator.close(null);
					resolve(items);
				} catch (err) {
					reject(toFsError(err, dirPath));
				}
				return;
			}
			try {
				dir.enumerate_children_async(attributes, flags, priority, cancellable, (src: any, res: any) => {
					let enumerator: any = null;
					try {
						enumerator = src.enumerate_children_finish(res);
					} catch (err) {
						reject(toFsError(err, dirPath));
						return;
					}
					if (!enumerator) {
						resolve([]);
						return;
					}
					const items: any[] = [];
					const readBatch = () => {
						try {
							enumerator.next_files_async(64, priority, cancellable, (e: any, batchRes: any) => {
								try {
									const list = e.next_files_finish(batchRes);
									if (!Array.isArray(list) || list.length === 0) {
										closeGioObjectAsync(enumerator);
										resolve(items);
										return;
									}
									for (const info of list) {
										if (info) items.push(info);
									}
									readBatch();
								} catch (err) {
									closeGioObjectAsync(enumerator);
									reject(toFsError(err, dirPath));
								}
							});
						} catch (err) {
							closeGioObjectAsync(enumerator);
							reject(toFsError(err, dirPath));
						}
					};
					readBatch();
				});
			} catch (err) {
				reject(toFsError(err, dirPath));
			}
		});

	const setAttributesAsync = (
		file: any,
		filePath: string,
		populate: (info: any) => void,
		syncFallback: () => void,
		cancellable: any
	): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			if (typeof file.set_attributes_async !== 'function' || !Gio?.FileInfo) {
				try {
					syncFallback();
					resolve();
				} catch (err) {
					reject(toFsError(err, filePath));
				}
				return;
			}
			try {
				const info = new Gio.FileInfo();
				populate(info);
				file.set_attributes_async(
					info,
					Gio.FileQueryInfoFlags.NONE,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(f: any, res: any) => {
						try {
							f.set_attributes_finish(res);
							resolve();
						} catch (err) {
							reject(toFsError(err, filePath));
						}
					}
				);
			} catch (err) {
				reject(toFsError(err, filePath));
			}
		});

	const makeDirSingleAsync = (file: any, dirPath: string, cancellable: any): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			if (typeof file.make_directory_async !== 'function') {
				try {
					file.make_directory(cancellable);
					resolve();
				} catch (err) {
					reject(toFsError(err, dirPath));
				}
				return;
			}
			try {
				file.make_directory_async(GLib.PRIORITY_DEFAULT ?? 0, cancellable, (f: any, res: any) => {
					try {
						f.make_directory_finish(res);
						resolve();
					} catch (err) {
						reject(toFsError(err, dirPath));
					}
				});
			} catch (err) {
				reject(toFsError(err, dirPath));
			}
		});

	const makeDirRecursiveAsync = async (file: any, dirPath: string, cancellable: any): Promise<void> => {
		try {
			await makeDirSingleAsync(file, dirPath, cancellable);
		} catch (err) {
			const code = mapErrorCode(err);
			if (code === 'EEXIST') return;
			if (code === 'ENOENT') {
				const parent = file.get_parent?.();
				const parentPath = parent?.get_path?.();
				if (parent && parentPath && parentPath !== dirPath) {
					await makeDirRecursiveAsync(parent, parentPath, cancellable);
					try {
						await makeDirSingleAsync(file, dirPath, cancellable);
					} catch (retryErr) {
						if (mapErrorCode(retryErr) === 'EEXIST') return;
						throw retryErr;
					}
					return;
				}
			}
			throw err;
		}
	};

	const deleteSingleAsync = (file: any, targetPath: string, cancellable: any): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			if (typeof file.delete_async !== 'function') {
				try {
					file.delete(cancellable);
					resolve();
				} catch (err) {
					reject(toFsError(err, targetPath));
				}
				return;
			}
			try {
				file.delete_async(GLib.PRIORITY_DEFAULT ?? 0, cancellable, (f: any, res: any) => {
					try {
						f.delete_finish(res);
						resolve();
					} catch (err) {
						reject(toFsError(err, targetPath));
					}
				});
			} catch (err) {
				reject(toFsError(err, targetPath));
			}
		});

	const queryInfoTypeAsync = (
		file: any,
		targetPath: string,
		flags: number,
		cancellable: any
	): Promise<number> =>
		new Promise<number>((resolve, reject) => {
			if (typeof file.query_info_async !== 'function') {
				try {
					const info = file.query_info('standard::type', flags, cancellable);
					resolve(info.get_file_type());
				} catch (err) {
					reject(toFsError(err, targetPath));
				}
				return;
			}
			try {
				file.query_info_async(
					'standard::type',
					flags,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(f: any, res: any) => {
						try {
							const info = f.query_info_finish(res);
							resolve(info.get_file_type());
						} catch (err) {
							reject(toFsError(err, targetPath));
						}
					}
				);
			} catch (err) {
				reject(toFsError(err, targetPath));
			}
		});

	const readBytesAsync = (filePath: string, signal?: AbortSignal): Promise<Uint8Array> => {
		throwIfAborted(signal, filePath);
		return new Promise<Uint8Array>((resolve, reject) => {
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			try {
				const file = Gio.File.new_for_path(filePath);
				file.load_contents_async(cancellable, (f: any, res: any) => {
					dispose();
					try {
						const [ok, contents] = f.load_contents_finish(res);
						if (!ok || !contents) {
							reject(new FsError('EIO', filePath, `Failed to read ${filePath}`));
							return;
						}
						resolve(contents instanceof Uint8Array ? contents : Uint8Array.from(contents));
					} catch (err) {
						reject(toFsError(err, filePath));
					}
				});
			} catch (err) {
				dispose();
				reject(toFsError(err, filePath));
			}
		});
	};

	const writeDirectStreamAsync = (
		filePath: string,
		data: Uint8Array,
		opts?: WriteOpts
	): Promise<void> => {
		throwIfAborted(opts?.signal, filePath);
		if (opts?.mkdir) ensureParentDir(filePath);
		return new Promise<void>((resolve, reject) => {
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			const finishErr = (err: unknown) => {
				dispose();
				reject(toFsError(err, filePath));
			};
			try {
				const file = Gio.File.new_for_path(filePath);
				file.replace_async(
					null,
					false,
					Gio.FileCreateFlags?.NONE ?? 0,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(f: any, res: any) => {
						let outStream: any = null;
						try {
							outStream = f.replace_finish(res);
						} catch (err) {
							finishErr(err);
							return;
						}
						let offset = 0;
						const closeAndFinish = (err?: unknown) => {
							try {
								outStream.close(null);
							} catch {
								// ignore
							}
							if (err !== undefined) {
								finishErr(err);
							} else {
								dispose();
								chmodIfRequested(filePath, opts?.mode);
								resolve();
							}
						};
						const writeNext = () => {
							if (offset >= data.byteLength) {
								closeAndFinish();
								return;
							}
							const slice = offset === 0 ? data : data.subarray(offset);
							const chunk = new GLib.Bytes(slice);
							outStream.write_bytes_async(
								chunk,
								GLib.PRIORITY_DEFAULT ?? 0,
								cancellable,
								(s: any, wres: any) => {
									try {
										const written = Number(s.write_bytes_finish(wres));
										if (written <= 0) {
											closeAndFinish(new FsError('EIO', filePath, `Short write on ${filePath}`));
											return;
										}
										offset += written;
										writeNext();
									} catch (err) {
										closeAndFinish(err);
									}
								}
							);
						};
						writeNext();
					}
				);
			} catch (err) {
				finishErr(err);
			}
		});
	};

	const writeBytesAsync = (
		filePath: string,
		data: Uint8Array,
		opts?: WriteOpts
	): Promise<void> => {
		if (opts?.atomic === false) {
			return writeDirectStreamAsync(filePath, data, opts);
		}
		throwIfAborted(opts?.signal, filePath);
		if (opts?.mkdir) ensureParentDir(filePath);
		return new Promise<void>((resolve, reject) => {
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const file = Gio.File.new_for_path(filePath);
				const gbytes = new GLib.Bytes(data);
				file.replace_contents_bytes_async(
					gbytes,
					null,
					false,
					opts?.mode !== undefined
						? (Gio.FileCreateFlags.PRIVATE ?? Gio.FileCreateFlags.REPLACE_DESTINATION)
						: Gio.FileCreateFlags.REPLACE_DESTINATION,
					cancellable,
					(f: any, res: any) => {
						dispose();
						try {
							f.replace_contents_finish(res);
							chmodIfRequested(filePath, opts?.mode);
							resolve();
						} catch (err) {
							reject(toFsError(err, filePath));
						}
					}
				);
			} catch (err) {
				dispose();
				reject(toFsError(err, filePath));
			}
		});
	};

	return {
		async readText(filePath, opts) {
			const bytes = await readBytesAsync(filePath, opts?.signal);
			return textDecoder.decode(bytes);
		},

		readTextSync(filePath) {
			try {
				const [ok, contents] = GLib.file_get_contents(filePath);
				if (!ok || !contents) throw new FsError('EIO', filePath);
				return textDecoder.decode(contents);
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async writeText(filePath, content, opts) {
			await writeBytesAsync(filePath, textEncoder.encode(content), opts);
		},

		writeTextSync(filePath, content, opts) {
			try {
				if (opts?.mkdir) ensureParentDir(filePath);
				if (opts?.atomic) {
					const dir = GLib.path_get_dirname(filePath);
					const base = GLib.path_get_basename(filePath);
					const tmp = `${dir}/.${base}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
					GLib.file_set_contents(tmp, content);
					chmodIfRequested(tmp, opts.mode);
					Gio.File.new_for_path(tmp).move(
						Gio.File.new_for_path(filePath),
						Gio.FileCopyFlags.OVERWRITE,
						null,
						null
					);
				} else {
					GLib.file_set_contents(filePath, content);
					chmodIfRequested(filePath, opts?.mode);
				}
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		readBytes(filePath, opts) {
			return readBytesAsync(filePath, opts?.signal);
		},

		writeBytes(filePath, data, opts) {
			return writeBytesAsync(filePath, data, opts);
		},

		async exists(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const file = Gio.File.new_for_path(filePath);
				await queryInfoTypeAsync(file, filePath, Gio.FileQueryInfoFlags.NONE, cancellable);
				return true;
			} catch (err) {
				const code = mapErrorCode(err);
				if (code === 'EABORTED') throw toFsError(err, filePath);
				return false;
			} finally {
				dispose();
			}
		},

		existsSync(filePath) {
			return Boolean(GLib.file_test(filePath, GLib.FileTest.EXISTS));
		},

		async stat(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			return new Promise<FileStat | null>((resolve, reject) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				try {
					const file = Gio.File.new_for_path(filePath);
					file.query_info_async(
						'standard::type,standard::size,time::modified,access::can-write',
						Gio.FileQueryInfoFlags.NONE,
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						(f: any, res: any) => {
							dispose();
							try {
								const info = f.query_info_finish(res);
								const modSec = Number(info.get_attribute_uint64?.('time::modified') ?? 0);
								resolve({
									kind: mapGioFileType(info.get_file_type()),
									size: Math.max(0, Number(info.get_size?.() ?? 0)),
									mtimeMs: modSec * 1000,
									readonly:
										info.has_attribute?.('access::can-write')
											? !info.get_attribute_boolean('access::can-write')
											: false
								});
							} catch (err) {
								const mapped = mapErrorCode(err);
								if (mapped === 'ENOENT') resolve(null);
								else reject(toFsError(err, filePath));
							}
						}
					);
				} catch (err) {
					dispose();
					reject(toFsError(err, filePath));
				}
			});
		},

		async listDir(dirPath, opts) {
			throwIfAborted(opts?.signal, dirPath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const dir = Gio.File.new_for_path(dirPath);
				const infos = await enumerateChildrenAllAsync(
					dir,
					dirPath,
					'standard::name,standard::type',
					cancellable
				);
				return infos.map((info) => {
					const name = String(info.get_name());
					return {
						name,
						path: GLib.build_filenamev([dirPath, name]),
						kind: mapGioFileType(info.get_file_type())
					};
				});
			} catch (err) {
				throw toFsError(err, dirPath);
			} finally {
				dispose();
			}
		},

		listDirSync(dirPath) {
			try {
				const dir = GLib.Dir.open(dirPath, 0);
				const entries: DirEntry[] = [];
				try {
					let entry: string | null;
					while ((entry = dir.read_name()) !== null) {
						const full = GLib.build_filenamev([dirPath, entry]);
						let kind: FileKind = 'other';
						if (GLib.file_test?.(full, GLib.FileTest.IS_SYMLINK)) kind = 'symlink';
						else if (GLib.file_test?.(full, GLib.FileTest.IS_DIR)) kind = 'directory';
						else if (GLib.file_test?.(full, GLib.FileTest.IS_REGULAR)) kind = 'file';
						entries.push({ name: entry, path: full, kind });
					}
				} finally {
					dir.close?.();
				}
				return entries;
			} catch (err) {
				throw toFsError(err, dirPath);
			}
		},

		async mkdir(dirPath, opts) {
			throwIfAborted(opts?.signal, dirPath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const dir = Gio.File.new_for_path(dirPath);
				if (opts?.recursive === false) {
					await makeDirSingleAsync(dir, dirPath, cancellable);
				} else {
					await makeDirRecursiveAsync(dir, dirPath, cancellable);
				}
				if (opts?.mode !== undefined) {
					try {
						await setAttributesAsync(
							dir,
							dirPath,
							(info) => info.set_attribute_uint32('unix::mode', opts.mode!),
							() =>
								dir.set_attribute_uint32?.(
									'unix::mode',
									opts.mode!,
									Gio.FileQueryInfoFlags.NONE,
									cancellable
								),
							cancellable
						);
					} catch {
						// best effort
					}
				}
			} catch (err) {
				throw toFsError(err, dirPath);
			} finally {
				dispose();
			}
		},

		async chmod(filePath, mode, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const file = Gio.File.new_for_path(filePath);
				await setAttributesAsync(
					file,
					filePath,
					(info) => info.set_attribute_uint32('unix::mode', mode),
					() =>
						file.set_attribute_uint32(
							'unix::mode',
							mode,
							Gio.FileQueryInfoFlags.NONE,
							cancellable
						),
					cancellable
				);
			} catch (err) {
				throw toFsError(err, filePath);
			} finally {
				dispose();
			}
		},

		async readLink(linkPath, opts) {
			throwIfAborted(opts?.signal, linkPath);
			return new Promise<string | null>((resolve, reject) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				try {
					const file = Gio.File.new_for_path(linkPath);
					file.query_info_async(
						'standard::is-symlink,standard::symlink-target',
						Gio.FileQueryInfoFlags?.NOFOLLOW_SYMLINKS ?? 1,
						GLib.PRIORITY_DEFAULT_IDLE ?? 200,
						cancellable,
						(src: any, res: any) => {
							dispose();
							try {
								const info = src.query_info_finish(res);
								if (!info?.has_attribute?.('standard::symlink-target')) {
									resolve(null);
									return;
								}
								const target = String(info.get_symlink_target?.() ?? '');
								resolve(target || null);
							} catch (err) {
								const code = mapErrorCode(err);
								if (code === 'ENOENT') resolve(null);
								else if (code === 'EABORTED') reject(toFsError(err, linkPath));
								else resolve(null);
							}
						}
					);
				} catch (err) {
					dispose();
					if (mapErrorCode(err) === 'EABORTED') reject(toFsError(err, linkPath));
					else resolve(null);
				}
			});
		},

		async touch(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const file = Gio.File.new_for_path(filePath);
				let exists = false;
				try {
					await queryInfoTypeAsync(file, filePath, Gio.FileQueryInfoFlags.NONE, cancellable);
					exists = true;
				} catch (err) {
					const code = mapErrorCode(err);
					if (code === 'EABORTED') throw toFsError(err, filePath);
				}
				if (!exists) {
					const parent = file.get_parent?.();
					const parentPath = parent?.get_path?.();
					if (parent && parentPath) {
						await makeDirRecursiveAsync(parent, parentPath, cancellable);
					}
					await new Promise<void>((resolve, reject) => {
						const createFlags = Gio.FileCreateFlags?.NONE ?? 0;
						if (typeof file.create_async !== 'function') {
							try {
								const out = file.create(createFlags, cancellable);
								out?.close?.(null);
								resolve();
							} catch (err) {
								if (mapErrorCode(err) === 'EEXIST') resolve();
								else reject(toFsError(err, filePath));
							}
							return;
						}
						try {
							file.create_async(createFlags, GLib.PRIORITY_DEFAULT ?? 0, cancellable, (f: any, res: any) => {
								try {
									const out = f.create_finish(res);
									closeGioObjectAsync(out);
									resolve();
								} catch (err) {
									if (mapErrorCode(err) === 'EEXIST') resolve();
									else reject(toFsError(err, filePath));
								}
							});
						} catch (err) {
							reject(toFsError(err, filePath));
						}
					});
				}
				const nowSec = Math.floor(Date.now() / 1000);
				await setAttributesAsync(
					file,
					filePath,
					(info) => info.set_attribute_uint64('time::modified', nowSec),
					() =>
						file.set_attribute_uint64(
							'time::modified',
							nowSec,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							cancellable
						),
					cancellable
				);
			} catch (err) {
				throw toFsError(err, filePath);
			} finally {
				dispose();
			}
		},

		async statFs(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			return new Promise<FsVolumeStat | null>((resolve) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				try {
					const file = Gio.File.new_for_path(targetPath);
					file.query_filesystem_info_async(
						'filesystem::size,filesystem::free,filesystem::used,filesystem::readonly',
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						(src: any, res: any) => {
							dispose();
							try {
								const info = src.query_filesystem_info_finish(res);
								if (!info) {
									resolve(null);
									return;
								}
								const totalBytes = info.has_attribute('filesystem::size')
									? Number(info.get_attribute_uint64('filesystem::size'))
									: 0;
								const freeBytes = info.has_attribute('filesystem::free')
									? Number(info.get_attribute_uint64('filesystem::free'))
									: 0;
								const usedBytes = info.has_attribute('filesystem::used')
									? Number(info.get_attribute_uint64('filesystem::used'))
									: Math.max(0, totalBytes - freeBytes);
								const availableBytes = freeBytes > 0 ? freeBytes : Math.max(0, totalBytes - usedBytes);
								const readonly = info.has_attribute('filesystem::readonly')
									? Boolean(info.get_attribute_boolean('filesystem::readonly'))
									: false;
								resolve({ totalBytes, freeBytes, availableBytes, readonly });
							} catch {
								resolve(null);
							}
						}
					);
				} catch {
					dispose();
					resolve(null);
				}
			});
		},

		async copy(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			return new Promise<void>((resolve, reject) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				try {
					const flags = opts?.overwrite ? Gio.FileCopyFlags.OVERWRITE : Gio.FileCopyFlags.NONE;
					const srcF = Gio.File.new_for_path(src);
					const dstF = Gio.File.new_for_path(dst);
					srcF.copy_async(
						dstF,
						flags,
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						null,
						(f: any, res: any) => {
							dispose();
							try {
								f.copy_finish(res);
								resolve();
							} catch (err) {
								reject(toFsError(err, src));
							}
						}
					);
				} catch (err) {
					dispose();
					reject(toFsError(err, src));
				}
			});
		},

		async copyNoClobber(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			if (src === dst) return true;
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			const copyFileSingleAsync = (srcF: any, dstF: any, srcPath: string): Promise<boolean> =>
				new Promise<boolean>((resolve) => {
					const flags = Gio.FileCopyFlags.NONE;
					if (typeof srcF.copy_async !== 'function') {
						try {
							srcF.copy(dstF, flags, cancellable, null);
							resolve(true);
						} catch (err) {
							resolve(mapErrorCode(err) === 'EEXIST');
						}
						return;
					}
					try {
						srcF.copy_async(
							dstF,
							flags,
							GLib.PRIORITY_DEFAULT ?? 0,
							cancellable,
							null,
							(f: any, res: any) => {
								try {
									f.copy_finish(res);
									resolve(true);
								} catch (err) {
									resolve(mapErrorCode(err) === 'EEXIST');
								}
							}
						);
					} catch (err) {
						resolve(mapErrorCode(toFsError(err, srcPath)) === 'EEXIST');
					}
				});

			const copyTreeAsync = async (
				srcFile: any,
				srcPath: string,
				dstFile: any,
				dstPath: string
			): Promise<boolean> => {
				if (srcPath === dstPath) return true;
				const fileType = await queryInfoTypeAsync(
					srcFile,
					srcPath,
					Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
					cancellable
				);
				if (fileType === Gio.FileType.DIRECTORY) {
					await makeDirRecursiveAsync(dstFile, dstPath, cancellable);
					const children = await enumerateChildrenAllAsync(
						srcFile,
						srcPath,
						'standard::name',
						cancellable
					);
					let ok = true;
					for (const child of children) {
						const name = String(child.get_name());
						const childOk = await copyTreeAsync(
							srcFile.get_child(name),
							GLib.build_filenamev([srcPath, name]),
							dstFile.get_child(name),
							GLib.build_filenamev([dstPath, name])
						);
						if (!childOk) ok = false;
					}
					return ok;
				}
				return copyFileSingleAsync(srcFile, dstFile, srcPath);
			};

			try {
				return await copyTreeAsync(
					Gio.File.new_for_path(src),
					src,
					Gio.File.new_for_path(dst),
					dst
				);
			} catch {
				return false;
			} finally {
				dispose();
			}
		},

		async move(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			return new Promise<void>((resolve, reject) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				const flags = opts?.overwrite ? Gio.FileCopyFlags.OVERWRITE : Gio.FileCopyFlags.NONE;
				const srcF = Gio.File.new_for_path(src);
				const dstF = Gio.File.new_for_path(dst);
				if (typeof srcF.move_async !== 'function') {
					try {
						srcF.move(dstF, flags, cancellable, null);
						resolve();
					} catch (err) {
						reject(toFsError(err, src));
					} finally {
						dispose();
					}
					return;
				}
				try {
					srcF.move_async(
						dstF,
						flags,
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						null,
						(f: any, res: any) => {
							dispose();
							try {
								f.move_finish(res);
								resolve();
							} catch (err) {
								reject(toFsError(err, src));
							}
						}
					);
				} catch (err) {
					dispose();
					reject(toFsError(err, src));
				}
			});
		},

		async remove(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				const removeRecursiveAsync = async (file: any, currentPath: string) => {
					const fileType = await queryInfoTypeAsync(
						file,
						currentPath,
						Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
						cancellable
					);
					if (fileType === Gio.FileType.DIRECTORY && opts?.recursive) {
						const children = await enumerateChildrenAllAsync(
							file,
							currentPath,
							'standard::name',
							cancellable
						);
						for (const child of children) {
							const name = String(child.get_name());
							await removeRecursiveAsync(
								file.get_child(name),
								GLib.build_filenamev([currentPath, name])
							);
						}
					}
					await deleteSingleAsync(file, currentPath, cancellable);
				};
				await removeRecursiveAsync(Gio.File.new_for_path(targetPath), targetPath);
			} catch (err) {
				throw toFsError(err, targetPath);
			} finally {
				dispose();
			}
		},

		async trash(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			return new Promise<boolean>((resolve) => {
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				try {
					const file = Gio.File.new_for_path(targetPath);
					if (typeof file.trash_async !== 'function') {
						dispose();
						try {
							resolve(Boolean(file.trash(cancellable)));
						} catch {
							resolve(false);
						}
						return;
					}
					file.trash_async(GLib.PRIORITY_DEFAULT ?? 0, cancellable, (f: any, res: any) => {
						dispose();
						try {
							resolve(Boolean(f.trash_finish(res)));
						} catch {
							resolve(false);
						}
					});
				} catch {
					dispose();
					resolve(false);
				}
			});
		},

		watch(targetPath, onEvent) {
			try {
				const file = Gio.File.new_for_path(targetPath);
				const monitor = file.monitor(Gio.FileMonitorFlags.WATCH_MOVES ?? 0, null);
				const EV = Gio.FileMonitorEvent;
				const sigId = monitor.connect(
					'changed',
					(_m: any, changedFile: any, otherFile: any, evType: number) => {
						let kind: WatchEventKind = 'changed';
						if (evType === EV.CREATED) kind = 'created';
						else if (evType === EV.DELETED) kind = 'deleted';
						else if (evType === EV.RENAMED || evType === EV.MOVED_IN || evType === EV.MOVED_OUT) {
							kind = 'renamed';
						}
						onEvent({
							kind,
							path: changedFile?.get_path?.() ?? targetPath,
							otherPath: otherFile?.get_path?.() ?? undefined
						});
					}
				);
				return () => {
					try {
						monitor.disconnect(sigId);
						monitor.cancel();
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};
}

function createNodeFsAdapter(): FsAdapter {
	const nodeFs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	const nodeFsp = getNodeBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
	const nodePath = getNodeBuiltin<typeof import('node:path')>('node:path');

	const ensureNode = () => {
		if (!nodeFs || !nodeFsp || !nodePath) {
			throw new FsError('EIO', '', 'No filesystem runtime adapter available');
		}
		return { fs: nodeFs, fsp: nodeFsp, path: nodePath };
	};

	const kindFromDirent = (d: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileKind => {
		if (d.isFile()) return 'file';
		if (d.isDirectory()) return 'directory';
		if (d.isSymbolicLink()) return 'symlink';
		return 'other';
	};

	return {
		async readText(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp } = ensureNode();
			try {
				return await fsp.readFile(filePath, { encoding: 'utf8', signal: opts?.signal });
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		readTextSync(filePath) {
			const { fs } = ensureNode();
			try {
				return fs.readFileSync(filePath, 'utf8');
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async writeText(filePath, content, opts) {
			await this.writeBytes(filePath, textEncoder.encode(content), opts);
		},

		writeTextSync(filePath, content, opts) {
			const { fs, path } = ensureNode();
			try {
				if (opts?.mkdir) {
					fs.mkdirSync(path.dirname(filePath), { recursive: true });
				}
				if (opts?.atomic) {
					const tmp = path.join(
						path.dirname(filePath),
						`.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
					);
					fs.writeFileSync(tmp, content, opts.mode !== undefined ? { mode: opts.mode } : undefined);
					fs.renameSync(tmp, filePath);
				} else {
					fs.writeFileSync(filePath, content, opts?.mode !== undefined ? { mode: opts.mode } : undefined);
				}
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async readBytes(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp } = ensureNode();
			try {
				const buf = await fsp.readFile(filePath, { signal: opts?.signal });
				return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async writeBytes(filePath, data, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp, path } = ensureNode();
			try {
				if (opts?.mkdir) {
					await fsp.mkdir(path.dirname(filePath), { recursive: true });
				}
				if (opts?.atomic) {
					const tmp = path.join(
						path.dirname(filePath),
						`.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
					);
					await fsp.writeFile(tmp, data, {
						signal: opts.signal,
						mode: opts.mode
					});
					await fsp.rename(tmp, filePath);
				} else {
					await fsp.writeFile(filePath, data, {
						signal: opts?.signal,
						mode: opts?.mode
					});
				}
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async exists(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fs } = ensureNode();
			return fs.existsSync(filePath);
		},

		existsSync(filePath) {
			const { fs } = ensureNode();
			return fs.existsSync(filePath);
		},

		async stat(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp, fs } = ensureNode();
			try {
				const st = await fsp.stat(filePath);
				let readonly = false;
				try {
					await fsp.access(filePath, fs.constants.W_OK);
				} catch {
					readonly = true;
				}
				return {
					kind: kindFromDirent(st),
					size: st.size,
					mtimeMs: st.mtimeMs,
					readonly
				};
			} catch (err) {
				if (mapErrorCode(err) === 'ENOENT') return null;
				throw toFsError(err, filePath);
			}
		},

		async listDir(dirPath, opts) {
			throwIfAborted(opts?.signal, dirPath);
			const { fsp, path } = ensureNode();
			try {
				const items = await fsp.readdir(dirPath, { withFileTypes: true });
				return items.map((d) => ({
					name: d.name,
					path: path.join(dirPath, d.name),
					kind: kindFromDirent(d)
				}));
			} catch (err) {
				throw toFsError(err, dirPath);
			}
		},

		listDirSync(dirPath) {
			const { fs, path } = ensureNode();
			try {
				const items = fs.readdirSync(dirPath, { withFileTypes: true });
				return items.map((d) => ({
					name: d.name,
					path: path.join(dirPath, d.name),
					kind: kindFromDirent(d)
				}));
			} catch (err) {
				throw toFsError(err, dirPath);
			}
		},

		async mkdir(dirPath, opts) {
			throwIfAborted(opts?.signal, dirPath);
			const { fsp } = ensureNode();
			try {
				await fsp.mkdir(dirPath, {
					recursive: opts?.recursive ?? true,
					...(opts?.mode !== undefined ? { mode: opts.mode } : {})
				});
				if (opts?.mode !== undefined) {
					await fsp.chmod(dirPath, opts.mode);
				}
			} catch (err) {
				throw toFsError(err, dirPath);
			}
		},

		async chmod(filePath, mode, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp } = ensureNode();
			try {
				await fsp.chmod(filePath, mode);
			} catch (err) {
				throw toFsError(err, filePath);
			}
		},

		async readLink(linkPath, opts) {
			throwIfAborted(opts?.signal, linkPath);
			const { fsp } = ensureNode();
			try {
				return await fsp.readlink(linkPath);
			} catch (err) {
				const code = mapErrorCode(err);
				if (code === 'ENOENT' || (err as { code?: string })?.code === 'EINVAL') return null;
				return null;
			}
		},

		async touch(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			const { fsp, path } = ensureNode();
			const now = new Date();
			try {
				await fsp.utimes(filePath, now, now);
			} catch (err) {
				if (mapErrorCode(err) === 'ENOENT') {
					try {
						await fsp.mkdir(path.dirname(filePath), { recursive: true });
						await fsp.writeFile(filePath, '');
						await fsp.utimes(filePath, now, now);
						return;
					} catch (e2) {
						throw toFsError(e2, filePath);
					}
				}
				throw toFsError(err, filePath);
			}
		},

		async statFs(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			const { fsp } = ensureNode();
			if (typeof fsp.statfs !== 'function') return null;
			try {
				const s = await fsp.statfs(targetPath);
				const bsize = Number(s.bsize || 0);
				return {
					totalBytes: Number(s.blocks) * bsize,
					freeBytes: Number(s.bfree) * bsize,
					availableBytes: Number(s.bavail) * bsize,
					readonly: false
				};
			} catch {
				return null;
			}
		},

		async copy(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			const { fsp, fs } = ensureNode();
			try {
				const mode = opts?.overwrite ? 0 : fs.constants.COPYFILE_EXCL;
				await fsp.copyFile(src, dst, mode);
			} catch (err) {
				throw toFsError(err, src);
			}
		},

		async copyNoClobber(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			if (src === dst) return true;
			const { fsp, fs, path } = { ...ensureNode() };
			const copyTree = async (curSrc: string, curDst: string): Promise<boolean> => {
				if (curSrc === curDst) return true;
				const st = await fsp.lstat(curSrc);
				if (st.isDirectory()) {
					await fsp.mkdir(curDst, { recursive: true });
					const entries = await fsp.readdir(curSrc);
					let ok = true;
					for (const name of entries) {
						const childOk = await copyTree(path.join(curSrc, name), path.join(curDst, name));
						if (!childOk) ok = false;
					}
					return ok;
				}
				try {
					await fsp.copyFile(curSrc, curDst, fs.constants.COPYFILE_EXCL);
					return true;
				} catch (err) {
					return mapErrorCode(err) === 'EEXIST';
				}
			};
			try {
				return await copyTree(src, dst);
			} catch {
				return false;
			}
		},

		async move(src, dst, opts) {
			throwIfAborted(opts?.signal, src);
			const { fsp, fs } = ensureNode();
			try {
				if (!opts?.overwrite && fs.existsSync(dst)) {
					throw new FsError('EEXIST', dst);
				}
				await fsp.rename(src, dst);
			} catch (err) {
				throw toFsError(err, src);
			}
		},

		async remove(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			const { fsp } = ensureNode();
			try {
				await fsp.rm(targetPath, { recursive: opts?.recursive ?? false });
			} catch (err) {
				throw toFsError(err, targetPath);
			}
		},

		async trash(targetPath, opts) {
			throwIfAborted(opts?.signal, targetPath);
			return false;
		},

		watch(targetPath, onEvent) {
			const { fs, path } = ensureNode();
			try {
				const watcher = fs.watch(targetPath, (eventType, filename) => {
					const fullPath = filename ? path.join(targetPath, String(filename)) : targetPath;
					onEvent({
						kind: eventType === 'rename' ? 'renamed' : 'changed',
						path: fullPath
					});
				});
				return () => {
					try {
						watcher.close();
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};
}

let customAdapter: FsAdapter | null = null;
let defaultAdapter: FsAdapter | null = null;

function getAdapter(): FsAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsFsAdapter() : createNodeFsAdapter();
	}
	return defaultAdapter;
}

export function setFsAdapter(adapter: FsAdapter): void {
	customAdapter = adapter;
}

export function resetFsAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const readText = (path: string, opts?: FsOpts) => getAdapter().readText(path, opts);
export const readTextSync = (path: string) => getAdapter().readTextSync(path);
export const writeText = (path: string, content: string, opts?: WriteOpts) =>
	getAdapter().writeText(path, content, opts);
export const writeTextSync = (path: string, content: string, opts?: Omit<WriteOpts, 'signal'>) =>
	getAdapter().writeTextSync(path, content, opts);
export const readBytes = (path: string, opts?: FsOpts) => getAdapter().readBytes(path, opts);
export const writeBytes = (path: string, data: Uint8Array, opts?: WriteOpts) =>
	getAdapter().writeBytes(path, data, opts);
export const exists = (path: string, opts?: FsOpts) => getAdapter().exists(path, opts);
export const existsSync = (path: string) => getAdapter().existsSync(path);
export const stat = (path: string, opts?: FsOpts) => getAdapter().stat(path, opts);
export const listDir = (path: string, opts?: FsOpts) => getAdapter().listDir(path, opts);
export const listDirSync = (path: string) => getAdapter().listDirSync(path);
export const mkdir = (path: string, opts?: FsOpts & { recursive?: boolean; mode?: number }) =>
	getAdapter().mkdir(path, opts);
export const chmod = (path: string, mode: number, opts?: FsOpts) =>
	getAdapter().chmod ? getAdapter().chmod!(path, mode, opts) : Promise.resolve();
export const readLink = (path: string, opts?: FsOpts): Promise<string | null> =>
	getAdapter().readLink ? getAdapter().readLink!(path, opts) : Promise.resolve(null);
export const touch = (path: string, opts?: FsOpts): Promise<void> =>
	getAdapter().touch ? getAdapter().touch!(path, opts) : Promise.resolve();
export const statFs = (path: string, opts?: FsOpts): Promise<FsVolumeStat | null> =>
	getAdapter().statFs ? getAdapter().statFs!(path, opts) : Promise.resolve(null);
export const copy = (src: string, dst: string, opts?: FsOpts & { overwrite?: boolean }) =>
	getAdapter().copy(src, dst, opts);
export const copyNoClobber = (src: string, dst: string, opts?: FsOpts): Promise<boolean> =>
	getAdapter().copyNoClobber ? getAdapter().copyNoClobber!(src, dst, opts) : Promise.resolve(false);
export const move = (src: string, dst: string, opts?: FsOpts & { overwrite?: boolean }) =>
	getAdapter().move(src, dst, opts);
export const remove = (path: string, opts?: FsOpts & { recursive?: boolean }) =>
	getAdapter().remove(path, opts);
export const trash = (path: string, opts?: FsOpts): Promise<boolean> =>
	getAdapter().trash ? getAdapter().trash!(path, opts) : Promise.resolve(false);
export const watch = (path: string, onEvent: (ev: WatchEvent) => void) =>
	getAdapter().watch(path, onEvent);

export async function readJson<T = unknown>(path: string, opts?: FsOpts): Promise<T> {
	const raw = await readText(path, opts);
	return JSON.parse(raw) as T;
}

export async function writeJson(
	path: string,
	value: unknown,
	opts?: WriteOpts & { pretty?: boolean }
): Promise<void> {
	const body = JSON.stringify(value, null, opts?.pretty === false ? undefined : 2);
	await writeText(path, `${body}\n`, opts);
}

export async function readFileTextAsync(
	filePath: string,
	signal?: AbortSignal
): Promise<string | null> {
	if (signal?.aborted) return null;
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

export { FsError };
export type { DirEntry, FileStat, FsOpts, FsVolumeStat, WatchEvent, WriteOpts };
