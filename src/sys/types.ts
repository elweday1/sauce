export type { BoxRect, Unsubscribe } from '../gtk/renderer/w3c-events.js';
import type { BoxRect, Unsubscribe } from '../gtk/renderer/w3c-events.js';

export type FsErrorCode =
	| 'ENOENT'
	| 'EACCES'
	| 'EEXIST'
	| 'EISDIR'
	| 'ENOTDIR'
	| 'EABORTED'
	| 'EIO';

export class FsError extends Error {
	readonly code: FsErrorCode;
	readonly path: string;

	constructor(code: FsErrorCode, path: string, message?: string, cause?: unknown) {
		super(message ?? `${code}: ${path}`);
		this.name = 'FsError';
		this.code = code;
		this.path = path;
		if (cause !== undefined) {
			(this as Error & { cause?: unknown }).cause = cause;
		}
	}
}

export type FileKind = 'file' | 'directory' | 'symlink' | 'other';

export interface FileStat {
	readonly kind: FileKind;
	readonly size: number;
	readonly mtimeMs: number;
	readonly readonly: boolean;
}

export interface FsVolumeStat {
	readonly totalBytes: number;
	readonly freeBytes: number;
	readonly availableBytes: number;
	readonly readonly: boolean;
}

export interface DirEntry {
	readonly name: string;
	readonly path: string;
	readonly kind: FileKind;
}

export type WatchEventKind = 'created' | 'changed' | 'deleted' | 'renamed';

export interface WatchEvent {
	readonly kind: WatchEventKind;
	readonly path: string;
	readonly otherPath?: string;
}

export interface FsOpts {
	signal?: AbortSignal;
}

export interface WriteOpts extends FsOpts {
	mkdir?: boolean;
	atomic?: boolean;
	mode?: number;
}

export interface ExecOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	stdin?: string | Uint8Array;
	timeoutMs?: number;
	signal?: AbortSignal;
	isolate?: 'background' | 'app' | false;
}

export interface SpawnOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
	stdout?: 'pipe' | 'ignore';
	stderr?: 'pipe' | 'ignore';
	isolate?: 'background' | 'app' | false;
}

export interface ExecResult {
	readonly ok: boolean;
	readonly code: number;
	readonly signal?: string;
	readonly stdout: string;
	readonly stderr: string;
}

export type SignalName = 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'SIGHUP' | 'SIGUSR1' | 'SIGUSR2';

export interface ChildProcess {
	readonly pid: number | null;
	readonly stdoutLines: AsyncIterable<string>;
	readonly stderrLines: AsyncIterable<string>;
	readonly exited: Promise<{ readonly code: number; readonly signal?: string }>;
	writeStdin(data: string | Uint8Array): Promise<void>;
	closeStdin(): Promise<void>;
	kill(sig?: SignalName): void;
}

export interface DesktopAppAction {
	readonly id: string;
	readonly name: string;
}

export interface DesktopAppInfo {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly icon: string | null;
	readonly iconNames?: readonly string[];
	readonly iconPath?: string | null;
	readonly startupWmClass?: string | null;
	readonly actions?: readonly DesktopAppAction[];
	readonly categories: readonly string[];
	readonly keywords: readonly string[];
	readonly executable: string | null;
	readonly terminal: boolean;
}

export interface MonitorInfo {
	readonly id: string;
	readonly connector: string | null;
	readonly model: string | null;
	readonly manufacturer: string | null;
	readonly geometry: BoxRect;
	readonly scaleFactor: number;
	readonly refreshHz: number;
}

export type InhibitScope = 'idle' | 'suspend' | 'logout';

export interface DesktopEnvApi {
	get(key: string): string | undefined;
	set?(key: string, value: string, overwrite?: boolean): boolean;
	readonly user: string;
	readonly host: string;
	readonly desktopSession: string;
	readonly waylandDisplay: string | undefined;
}

export interface DesktopPathsApi {
	home(): string;
	config(...sub: string[]): string;
	data(...sub: string[]): string;
	state(...sub: string[]): string;
	cache(...sub: string[]): string;
	runtime(...sub: string[]): string;
	join(...parts: string[]): string;
}

export interface DesktopAppsApi {
	list(): DesktopAppInfo[];
	listAll?(): DesktopAppInfo[];
	find(desktopId: string): DesktopAppInfo | null;
	search?(query: string): DesktopAppInfo[];
	launch(desktopId: string, uris?: readonly string[]): boolean;
	launchAction?(desktopId: string, actionId: string): boolean;
	getDefaultForType?(mimeType: string): DesktopAppInfo | null;
	getAllForType?(mimeType: string): DesktopAppInfo[];
	setDefaultForType?(mimeType: string, desktopId: string): boolean;
	openUri(uri: string): Promise<boolean>;
	watchInstalled(cb: () => void): Unsubscribe;
}

export interface DesktopClipboardApi {
	readText(signal?: AbortSignal): Promise<string | null>;
	writeText(text: string): void;
	writeSecret(text: string): void;
	writeBytes?(mime: string, data: Uint8Array): boolean;
	watch(cb: () => void): Unsubscribe;
}

export interface DesktopMonitorsApi {
	readonly all: readonly MonitorInfo[];
	readonly primary: MonitorInfo | null;
	subscribe(cb: (list: readonly MonitorInfo[]) => void): Unsubscribe;
}

export type DesktopSettingValue = string | number | boolean | string[];

export interface DesktopSettingsApi {
	get<T extends DesktopSettingValue = DesktopSettingValue>(schema: string, key: string): T | undefined;
	set(schema: string, key: string, value: DesktopSettingValue): boolean;
	reset?(schema: string, key: string): boolean;
	watch<T extends DesktopSettingValue = DesktopSettingValue>(
		schema: string,
		key: string,
		cb: (value: T) => void
	): Unsubscribe;
}

export interface DesktopMemoryPressureApi {
	subscribe(cb: (warningLevel: number) => void): Unsubscribe;
}

export interface DesktopSeatCapabilities {
	readonly hasTouch: boolean;
	readonly hasStylus: boolean;
	readonly hasPointer: boolean;
	readonly hasKeyboard: boolean;
}

export interface DesktopKeyboardLockStates {
	readonly capsLock: boolean | null;
	readonly numLock: boolean | null;
	readonly scrollLock: boolean | null;
}

export interface DesktopSeatApi {
	getCapabilities(): DesktopSeatCapabilities;
	subscribe(cb: (caps: DesktopSeatCapabilities) => void): Unsubscribe;
	getKeyboardLockStates(): DesktopKeyboardLockStates;
	subscribeKeyboardLockStates(cb: (states: DesktopKeyboardLockStates) => void): Unsubscribe;
}

export interface DesktopVolumeInfo {
	readonly id: string;
	readonly name: string;
	readonly uri: string;
	readonly mountPoint: string | null;
	readonly kind: 'mtp' | 'network' | 'block';
	readonly mounted: boolean;
	readonly canUnmount: boolean;
	readonly canEject: boolean;
	readonly uuid: string;
	readonly isUnixDevice: boolean;
}

export interface DesktopVolumesApi {
	list(): DesktopVolumeInfo[];
	subscribe(cb: () => void): Unsubscribe;
	mount(id: string, signal?: AbortSignal): Promise<void>;
	unmount(id: string, signal?: AbortSignal): Promise<void>;
	eject(id: string, signal?: AbortSignal): Promise<void>;
}

export interface DesktopA11yApi {
	announce(text: string, priority?: 'polite' | 'assertive'): void;
	readonly reducedMotion: boolean;
	readonly highContrast: boolean;
}

export interface DesktopIconsApi {
	exists(name: string): boolean;
}

export interface UdevEvent {
	readonly action: string;
	readonly subsystem: string | null;
	readonly name: string | null;
	readonly syspath: string | null;
	getSysfsAttr(attr: string): string | null;
}

export interface DesktopUdevApi {
	watch(subsystems: readonly string[], cb: (ev: UdevEvent) => void): Unsubscribe;
}

export interface UnixSocket {
	readonly peerPid: number | null;
	readonly peerUid: number | null;
	write(data: Uint8Array | string): Promise<void>;
	writeLine(line: string): Promise<void>;
	lines(signal?: AbortSignal): AsyncIterable<string>;
	bytes(signal?: AbortSignal): AsyncIterable<Uint8Array>;
	close(): void;
}

export interface UnixServer {
	readonly path: string;
	close(): void;
}
