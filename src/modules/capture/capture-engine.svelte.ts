/**
 * Hardened Multi-Monitor Native Wayland Capture Engine (`src/modules/capture/capture-engine.svelte.ts`).
 *
 * Security & Privacy guarantees:
 * - ALL temporary capture files live inside `${GLib.get_user_runtime_dir()}/shell/capture/`
 *   with `0700` directory mode and `0600` file permissions (ZERO `/tmp` world-readable files!).
 * - ZERO `bash -c` / `bash -lc` shell wrappers — every external binary runs directly via
 *   `Gio.Subprocess` / `execAsync` with argv arrays and direct async stdin piping.
 * - Visual Lens NEVER uploads silently: stores the cropped image privately and opens an explicit
 *   confirmation modal before any external HTTP upload.
 *
 * Feature highlights:
 * - Multi-monitor frozen frames & output targeting.
 * - Delay timer (`0 | 3 | 5 | 10`s) with live cancellable countdown state.
 * - Screen recording with System Audio + Microphone toggles (`gpu-screen-recorder` / `wf-recorder`).
 * - 5-second floating draggable post-capture thumbnail with Copy, Annotate, OCR, QR, and Save actions.
 */

import type { AudioContract } from './deps.types.ts';
import type { CompositorContract } from './deps.types.ts';
import type { InputModeContract } from './deps.types.ts';
import type { PortalContract } from './deps.types.ts';
import { copyToClipboard, execAsync, getGI, postMultipartAsync } from '#gtk';
import { hasBinary, type ModuleContext } from '#host';

export type CaptureMode = 'screenshot' | 'record' | 'ocr' | 'qr' | 'lens';
export type CaptureScope = 'region' | 'screen' | 'window';
export type CaptureDelay = 0 | 3 | 5 | 10;

export interface CaptureRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface CaptureOutputInfo {
	readonly connector: string;
	readonly logicalX: number;
	readonly logicalY: number;
	readonly logicalW: number;
	readonly logicalH: number;
	readonly scale: number;
	readonly frozenPath: string | null;
	readonly frozenTexture: any | null;
}

export interface CaptureThumbnailToast {
	readonly id: number;
	readonly path: string;
	readonly savedToLibrary: boolean;
	readonly label: string;
	readonly detail: string;
	readonly statusNote: string;
}

export interface LensConfirmState {
	readonly cropPath: string;
	readonly width: number;
	readonly height: number;
	readonly uploading: boolean;
	readonly error: string;
}

export interface CaptureFeedbackBanner {
	readonly id: number;
	readonly level: 'info' | 'success' | 'warn' | 'error';
	readonly title: string;
	readonly body: string;
}

const DELAY_CYCLE: readonly CaptureDelay[] = [0, 3, 5, 10];
const THUMBNAIL_DURATION_MS = 5000;

function timestampSlug(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function getHomeDir(): string {
	try {
		const GLib = getGI('GLib', '2.0');
		const h = GLib?.get_home_dir?.() || GLib?.getenv?.('HOME');
		if (h) return String(h);
	} catch {
		// fall through
	}
	return '.';
}

function setUnixMode(filePath: string, mode: number): void {
	try {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File) return;
		const f = Gio.File.new_for_path(filePath);
		f.set_attribute_uint32?.('unix::mode', mode, Gio.FileQueryInfoFlags?.NONE ?? 0, null);
	} catch {
		// ignore on unsupported filesystems
	}
}

/**
 * Ensures the strictly private (`0700`) runtime temp directory exists under `$XDG_RUNTIME_DIR`.
 * NEVER uses world-readable `/tmp`!
 */
function ensurePrivateRuntimeCaptureDir(): string {
	const GLib = getGI('GLib', '2.0');
	const runtimeBase =
		(typeof GLib?.get_user_runtime_dir === 'function' ? String(GLib.get_user_runtime_dir()) : '') ||
		(typeof GLib?.getenv === 'function' ? String(GLib.getenv('XDG_RUNTIME_DIR') || '') : '') ||
		(typeof GLib?.get_user_cache_dir === 'function' ? String(GLib.get_user_cache_dir()) : '') ||
		`${getHomeDir()}/.cache`;
	const dir = `${runtimeBase.replace(/\/+$/, '')}/shell/capture`;
	try {
		GLib?.mkdir_with_parents?.(dir, 0o700);
		setUnixMode(dir, 0o700);
	} catch {
		// ignore
	}
	return dir;
}

function ensureUserMediaDir(dir: string): void {
	try {
		getGI('GLib', '2.0')?.mkdir_with_parents?.(dir, 0o755);
	} catch {
		// ignore
	}
}

function unlinkSafe(path: string | null | undefined): void {
	if (!path) return;
	try {
		getGI('GLib', '2.0')?.unlink?.(path);
	} catch {
		// ignore
	}
}

function spawnDetached(argv: string[]): boolean {
	try {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Subprocess) return false;
		const proc = new Gio.Subprocess({
			argv,
			flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
		});
		proc.init(null);
		return true;
	} catch {
		return false;
	}
}

/**
 * Pipes raw bytes directly into `wl-copy` via `Gio.Subprocess` STDIN_PIPE — ZERO `bash -c`!
 */
function pipeBytesToWlCopy(mimeType: string, bytes: Uint8Array): boolean {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.Subprocess || !GLib?.Bytes || !hasBinary('wl-copy')) return false;

	try {
		const proc = new Gio.Subprocess({
			argv: ['wl-copy', '--type', mimeType],
			flags:
				Gio.SubprocessFlags.STDIN_PIPE |
				Gio.SubprocessFlags.STDOUT_SILENCE |
				Gio.SubprocessFlags.STDERR_SILENCE
		});
		proc.init(null);
		const stdin = proc.get_stdin_pipe();
		if (!stdin) return false;

		const priority = GLib.PRIORITY_DEFAULT ?? 0;
		const gbytes = GLib.Bytes.new ? GLib.Bytes.new(bytes) : new GLib.Bytes(bytes);

		const writeRemaining = (remaining: any) => {
			stdin.write_bytes_async(remaining, priority, null, (src: any, res: any) => {
				try {
					const written = Number(src.write_bytes_finish(res));
					const total = Number(remaining.get_size?.() ?? 0);
					if (written > 0 && written < total) {
						const rest = remaining.new_from_bytes?.(written, total - written);
						if (rest) {
							writeRemaining(rest);
							return;
						}
					}
				} catch {
					// ignore
				}
				try {
					src.close_async?.(priority, null, (s: any, cr: any) => {
						try {
							s.close_finish?.(cr);
						} catch {
							// ignore
						}
					});
				} catch {
					// ignore
				}
			});
		};
		writeRemaining(gbytes);
		return true;
	} catch {
		return false;
	}
}

function readFileBytesAsync(filePath: string): Promise<Uint8Array | null> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			const file = Gio.File.new_for_path(filePath);
			file.load_contents_async(null, (src: any, res: any) => {
				try {
					const [ok, contents] = src.load_contents_finish(res);
					resolve(ok && contents ? (contents as Uint8Array) : null);
				} catch {
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

async function copyPngFileToClipboard(filePath: string): Promise<boolean> {
	const bytes = await readFileBytesAsync(filePath);
	if (!bytes || bytes.length === 0) return false;
	return pipeBytesToWlCopy('image/png', bytes);
}

function copyTextDirect(text: string): void {
	const bytes = new TextEncoder().encode(text);
	if (!pipeBytesToWlCopy('text/plain;charset=utf-8', bytes)) {
		copyToClipboard(text);
	}
}

/**
 * Native `libsoup 3.0` multipart uploads (`Soup.Multipart`, ZERO `curl` or shell interpreter!).
 * Invoked ONLY after the user clicks "Upload & Search" in the explicit Lens consent modal.
 */
async function uploadCropViaHttp(filePath: string): Promise<string> {
	// Host 1: uguu.se
	try {
		const out = (
			await postMultipartAsync(
				'https://uguu.se/upload?output=text',
				[{ name: 'files[]', filePath, contentType: 'image/png' }],
				{ timeoutSec: 8 }
			)
		).trim();
		if (out.startsWith('https://') || out.startsWith('http://')) return out;
	} catch {
		// fall through
	}

	// Host 2: litterbox (1h ephemeral)
	try {
		const out = (
			await postMultipartAsync(
				'https://litterbox.catbox.moe/resources/internals/api.php',
				[
					{ name: 'reqtype', value: 'fileupload' },
					{ name: 'time', value: '1h' },
					{ name: 'fileToUpload', filePath, contentType: 'image/png' }
				],
				{ timeoutSec: 8 }
			)
		).trim();
		if (out.startsWith('https://') || out.startsWith('http://')) return out;
	} catch {
		// fall through
	}

	// Host 3: tmpfiles.org
	try {
		const rawJson = (
			await postMultipartAsync(
				'https://tmpfiles.org/api/v1/upload',
				[{ name: 'file', filePath, contentType: 'image/png' }],
				{ timeoutSec: 8 }
			)
		).trim();
		const parsed = JSON.parse(rawJson) as { data?: { url?: string } };
		const rawUrl = parsed?.data?.url ?? '';
		if (rawUrl.startsWith('http')) {
			return rawUrl.replace(/^https?:\/\/tmpfiles\.org\//, 'https://tmpfiles.org/dl/');
		}
	} catch {
		// fall through
	}

	return '';
}

function collectOutputsFromGdk(compositor?: CompositorContract): CaptureOutputInfo[] {
	const out: CaptureOutputInfo[] = [];
	const compByName = new Map((compositor?.outputs ?? []).map((o) => [o.name, o]));

	try {
		const Gdk = getGI('Gdk', '4.0');
		const list = Gdk?.Display?.get_default?.()?.get_monitors?.();
		const n = Number(list?.get_n_items?.() ?? 0);
		for (let i = 0; i < n; i++) {
			const mon = list.get_item(i);
			if (!mon) continue;
			const connector = String(mon.get_connector?.() ?? '');
			const geo = mon.get_geometry?.();
			const comp = connector ? compByName.get(connector) : undefined;
			const scale = Number(comp?.scale ?? mon.get_scale?.() ?? mon.get_scale_factor?.() ?? 1) || 1;
			out.push({
				connector,
				logicalX: Number(comp?.x ?? geo?.x ?? 0) || 0,
				logicalY: Number(comp?.y ?? geo?.y ?? 0) || 0,
				logicalW: Number(comp?.width ?? geo?.width ?? 1920) || 1920,
				logicalH: Number(comp?.height ?? geo?.height ?? 1080) || 1080,
				scale,
				frozenPath: null,
				frozenTexture: null
			});
		}
	} catch {
		// ignore
	}

	if (out.length === 0 && compositor && compositor.outputs.length > 0) {
		for (const o of compositor.outputs) {
			out.push({
				connector: o.name,
				logicalX: o.x,
				logicalY: o.y,
				logicalW: o.width || 1920,
				logicalH: o.height || 1080,
				scale: o.scale || 1,
				frozenPath: null,
				frozenTexture: null
			});
		}
	}

	if (out.length === 0) {
		out.push({
			connector: '',
			logicalX: 0,
			logicalY: 0,
			logicalW: 1920,
			logicalH: 1080,
			scale: 1,
			frozenPath: null,
			frozenTexture: null
		});
	}

	return out;
}

class CaptureModuleEngine {
	ctx = $state.raw<ModuleContext | null>(null);

	toolbarOpen = $state(false);
	mode = $state<CaptureMode>('screenshot');
	scope = $state<CaptureScope>('region');
	delaySec = $state<CaptureDelay>(0);
	annotateAfter = $state(false);
	recordAudio = $state(true);
	recordMic = $state(false);
	recordFps = $state<30 | 60>(60);

	// Per-output frozen frames keyed by connector (supports multi-monitor!)
	outputs = $state.raw<CaptureOutputInfo[]>([]);
	activeOutputConnector = $state('');

	// Live countdown pill state
	countdownRemaining = $state(0);

	// Live recording state
	recording = $state(false);
	recordMode = $state<'region' | 'screen' | ''>('');
	recordPath = $state('');
	elapsedSec = $state(0);

	// 5-second floating draggable thumbnail state
	thumbnail = $state<CaptureThumbnailToast | null>(null);
	thumbnailHovered = $state(false);

	// Explicit Lens upload confirmation modal state
	lensConfirm = $state<LensConfirmState | null>(null);

	// Ephemeral status feedback pill
	feedback = $state<CaptureFeedbackBanner | null>(null);

	elapsedFormatted = $derived.by(() => {
		const m = Math.floor(this.elapsedSec / 60);
		const s = this.elapsedSec % 60;
		return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
	});

	#recProc: any = null;
	#recBin: 'gpu-screen-recorder' | 'wf-recorder' = 'gpu-screen-recorder';
	#recTimer: ReturnType<typeof setInterval> | null = null;
	#countdownTimer: ReturnType<typeof setInterval> | null = null;
	#countdownCancel: (() => void) | null = null;
	#thumbTimer: ReturnType<typeof setTimeout> | null = null;
	#feedbackTimer: ReturnType<typeof setTimeout> | null = null;
	#opening = false;
	#seq = 0;

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		ensurePrivateRuntimeCaptureDir();
		return () => {
			this.closeToolbar();
			this.cancelCountdown();
			this.cancelLensConfirm();
			this.dismissThumbnail();
			this.#clearFeedbackTimer();
			if (this.recording) this.stopRecording();
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<CompositorContract>('compositor');
	}

	getAudio(explicitCtx?: ModuleContext): AudioContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<AudioContract>('audio');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	getPortal(explicitCtx?: ModuleContext): PortalContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<PortalContract>('portal');
	}

	async #copyFileAsync(srcPath: string, destPath: string, privateMode = false): Promise<boolean> {
		if (srcPath === destPath) {
			if (privateMode) setUnixMode(destPath, 0o600);
			return true;
		}
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		try {
			const srcFile = Gio?.File?.new_for_path?.(srcPath);
			const dstFile = Gio?.File?.new_for_path?.(destPath);
			if (!srcFile || !dstFile) return false;
			const flags = Gio.FileCopyFlags?.OVERWRITE ?? 1;
			const priority = GLib?.PRIORITY_DEFAULT ?? 0;
			if (typeof srcFile.copy_async === 'function') {
				await new Promise<void>((resolve, reject) => {
					srcFile.copy_async(dstFile, flags, priority, null, null, (src: any, res: any) => {
						try {
							src.copy_finish(res);
							resolve();
						} catch (err) {
							reject(err);
						}
					});
				});
			} else {
				const bytes = await readFileBytesAsync(srcPath);
				if (!bytes) return false;
				await new Promise<void>((resolve, reject) => {
					dstFile.replace_contents_bytes_async(
						GLib?.Bytes?.new ? GLib.Bytes.new(bytes) : new GLib.Bytes(bytes),
						null,
						false,
						Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2,
						null,
						(dst: any, res: any) => {
							try {
								dst.replace_contents_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				});
			}
			if (privateMode) setUnixMode(destPath, 0o600);
			return true;
		} catch {
			return false;
		}
	}

	async #captureViaPortalToFile(
		destPath: string,
		interactive: boolean,
		privateMode = false
	): Promise<boolean> {
		const portal = this.getPortal();
		if (!portal?.screenshot) return false;
		try {
			const srcPath = await portal.screenshot({ interactive });
			if (!srcPath) return false;
			return await this.#copyFileAsync(srcPath, destPath, privateMode);
		} catch {
			return false;
		}
	}

	async #captureViaPortalMode(targetMode: CaptureMode, annotate: boolean): Promise<void> {
		const portal = this.getPortal();
		if (!portal?.screenshot) {
			this.notify(
				'warn',
				'Capture Unavailable',
				'Install grim or enable the xdg-portal module for screenshots'
			);
			return;
		}
		if (targetMode === 'screenshot') {
			const dir = this.#screenshotsDir();
			const file = `${dir}/screenshot_${timestampSlug()}${annotate ? '_edit' : ''}.png`;
			const ok = await this.#captureViaPortalToFile(file, true, false);
			if (!ok) return;
			await copyPngFileToClipboard(file);
			if (annotate) {
				this.openAnnotationEditor(file);
				return;
			}
			this.showThumbnail(
				file,
				'Screenshot Saved',
				'Captured via Desktop Portal · Copied to clipboard',
				true
			);
			return;
		}
		if (targetMode === 'ocr' || targetMode === 'qr') {
			const privDir = ensurePrivateRuntimeCaptureDir();
			const tmpImg = `${privDir}/${targetMode}-${Date.now()}-${++this.#seq}.png`;
			try {
				const ok = await this.#captureViaPortalToFile(tmpImg, true, true);
				if (!ok) return;
				if (targetMode === 'ocr') await this.runOcrOnImageFile(tmpImg);
				else await this.runQrOnImageFile(tmpImg);
			} finally {
				unlinkSafe(tmpImg);
			}
			return;
		}
		if (targetMode === 'lens') {
			const privDir = ensurePrivateRuntimeCaptureDir();
			const cropPath = `${privDir}/lens-${Date.now()}-${++this.#seq}.png`;
			const ok = await this.#captureViaPortalToFile(cropPath, true, true);
			if (!ok) {
				unlinkSafe(cropPath);
				return;
			}
			let width = 0;
			let height = 0;
			try {
				const GdkPixbuf = getGI('GdkPixbuf', '2.0');
				const info = GdkPixbuf?.Pixbuf?.get_file_info?.(cropPath);
				if (Array.isArray(info) && info.length >= 3) {
					width = Number(info[1]) || 0;
					height = Number(info[2]) || 0;
				}
			} catch {
				// ignore
			}
			this.lensConfirm = { cropPath, width, height, uploading: false, error: '' };
		}
	}

	getOutputInfo(connector: string): CaptureOutputInfo {
		return (
			this.outputs.find((o) => o.connector === connector) ??
			this.outputs[0] ?? {
				connector,
				logicalX: 0,
				logicalY: 0,
				logicalW: 1920,
				logicalH: 1080,
				scale: 1,
				frozenPath: null,
				frozenTexture: null
			}
		);
	}

	#screenshotsDir(): string {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.screenshotsDir ?? cfg?.['screenshots-dir'];
		const cfgDir = typeof raw === 'string' ? raw : '';
		const dir = cfgDir ? cfgDir.replace(/^~(?=\/|$)/, getHomeDir()) : `${getHomeDir()}/Pictures/Screenshots`;
		ensureUserMediaDir(dir);
		return dir;
	}

	#recordingsDir(): string {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.recordingsDir ?? cfg?.['recordings-dir'];
		const cfgDir = typeof raw === 'string' ? raw : '';
		const dir = cfgDir ? cfgDir.replace(/^~(?=\/|$)/, getHomeDir()) : `${getHomeDir()}/Videos/Recordings`;
		ensureUserMediaDir(dir);
		return dir;
	}

	#ocrLang(): string {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.ocrLang ?? cfg?.['ocr-lang'];
		const cfgLang = typeof raw === 'string' ? raw : '';
		return cfgLang.trim() || 'eng';
	}

	#preferredRecorder(): 'auto' | 'gpu-screen-recorder' | 'wf-recorder' {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = typeof cfg?.recorder === 'string' ? cfg.recorder.trim().toLowerCase() : '';
		if (raw === 'gpu-screen-recorder' || raw === 'wf-recorder') return raw;
		return 'auto';
	}

	#clearFeedbackTimer(): void {
		if (this.#feedbackTimer !== null) {
			clearTimeout(this.#feedbackTimer);
			this.#feedbackTimer = null;
		}
	}

	notify(level: CaptureFeedbackBanner['level'], title: string, body = '', durationMs = 3200): void {
		this.#clearFeedbackTimer();
		this.feedback = { id: ++this.#seq, level, title, body };
		this.#feedbackTimer = setTimeout(() => {
			this.#feedbackTimer = null;
			this.feedback = null;
		}, durationMs);
	}

	dismissFeedback(): void {
		this.#clearFeedbackTimer();
		this.feedback = null;
	}

	#clearThumbTimer(): void {
		if (this.#thumbTimer !== null) {
			clearTimeout(this.#thumbTimer);
			this.#thumbTimer = null;
		}
	}

	#armThumbTimer(): void {
		this.#clearThumbTimer();
		if (!this.thumbnail || this.thumbnailHovered) return;
		this.#thumbTimer = setTimeout(() => {
			this.#thumbTimer = null;
			this.dismissThumbnail();
		}, THUMBNAIL_DURATION_MS);
	}

	showThumbnail(path: string, label: string, detail: string, savedToLibrary: boolean): void {
		this.#clearThumbTimer();
		this.thumbnailHovered = false;
		this.thumbnail = {
			id: ++this.#seq,
			path,
			savedToLibrary,
			label,
			detail,
			statusNote: ''
		};
		this.#armThumbTimer();
	}

	setThumbnailHovered(hovered: boolean): void {
		this.thumbnailHovered = hovered;
		if (hovered) this.#clearThumbTimer();
		else this.#armThumbTimer();
	}

	dismissThumbnail(): void {
		this.#clearThumbTimer();
		const old = this.thumbnail;
		this.thumbnail = null;
		this.thumbnailHovered = false;
		if (old && !old.savedToLibrary) {
			unlinkSafe(old.path);
		}
	}

	#clearFrozenOutputs(unlinkFiles = true): void {
		const prev = this.outputs;
		this.outputs = [];
		if (unlinkFiles) {
			for (const o of prev) {
				if (o.frozenPath) unlinkSafe(o.frozenPath);
			}
		}
	}

	cycleDelay(): CaptureDelay {
		const idx = DELAY_CYCLE.indexOf(this.delaySec);
		this.delaySec = DELAY_CYCLE[(idx + 1) % DELAY_CYCLE.length];
		return this.delaySec;
	}

	setDelay(sec: CaptureDelay): void {
		this.delaySec = sec;
	}

	async openMode(
		targetMode: CaptureMode,
		initialScope?: CaptureScope,
		initialAnnotate?: boolean
	): Promise<void> {
		if (targetMode === 'record' && this.recording) {
			this.stopRecording();
			return;
		}
		if (this.#opening) return;
		this.#opening = true;

		try {
			this.toolbarOpen = false;
			this.cancelCountdown();
			this.cancelLensConfirm();
			this.#clearFrozenOutputs(true);

			this.mode = targetMode;
			if (targetMode === 'screenshot') {
				this.annotateAfter = Boolean(initialAnnotate);
			}
			if (initialScope) {
				this.scope = initialScope;
			} else if (targetMode === 'ocr' || targetMode === 'qr' || targetMode === 'lens') {
				this.scope = 'region';
			} else if (targetMode === 'record' && this.scope === 'window') {
				this.scope = 'region';
			}

			const compositor = this.getCompositor();
			const baseOutputs = collectOutputsFromGdk(compositor);
			this.activeOutputConnector =
				compositor?.focusedOutput?.name || baseOutputs[0]?.connector || '';

			if (targetMode !== 'record' && hasBinary('grim')) {
				const privDir = ensurePrivateRuntimeCaptureDir();
				const Gio = getGI('Gio', '2.0');
				const Gdk = getGI('Gdk', '4.0');
				const GLib = getGI('GLib', '2.0');
				const stamp = `${Date.now()}-${++this.#seq}`;

				const capturedOutputs = await Promise.all(
					baseOutputs.map(async (out, idx): Promise<CaptureOutputInfo> => {
						const safeTag = (out.connector || `out${idx}`).replace(/[^a-zA-Z0-9_-]/g, '_');
						const freezePath = `${privDir}/freeze-${stamp}-${safeTag}.png`;
						const argv = out.connector
							? ['grim', '-l', '0', '-o', out.connector, freezePath]
							: ['grim', '-l', '0', freezePath];
						try {
							await execAsync(argv);
							setUnixMode(freezePath, 0o600);
							if (GLib?.file_test?.(freezePath, GLib.FileTest.IS_REGULAR)) {
								let tex: any = null;
								try {
									if (Gio?.File?.new_for_path && Gdk?.Texture?.new_from_bytes) {
										const f = Gio.File.new_for_path(freezePath);
										if (typeof f.load_bytes_async === 'function') {
											tex = await new Promise<any | null>((resolve) => {
												try {
													f.load_bytes_async(null, (srcFile: any, res: any) => {
														try {
															const [bytes] = srcFile.load_bytes_finish(res);
															resolve(bytes ? (Gdk.Texture.new_from_bytes(bytes) ?? null) : null);
														} catch {
															resolve(null);
														}
													});
												} catch {
													resolve(null);
												}
											});
										}
									}
									if (!tex && Gdk?.Texture?.new_from_filename) {
										tex = Gdk.Texture.new_from_filename(freezePath) ?? null;
									}
								} catch {
									tex = null;
								}
								return { ...out, frozenPath: freezePath, frozenTexture: tex };
							}
						} catch {
							// Fallback cleanly to live transparent scrim or XDG Portal
						}
						return out;
					})
				);
				const anyFrozen = capturedOutputs.some((o) => Boolean(o.frozenPath));
				if (
					!anyFrozen &&
					!(targetMode === 'screenshot' && this.scope === 'window' && compositor?.windowCapture?.pickWindow) &&
					this.getPortal()?.screenshot
				) {
					await this.#captureViaPortalMode(targetMode, this.annotateAfter);
					return;
				}
				this.outputs = capturedOutputs;
			} else if (targetMode !== 'record') {
				if (
					targetMode === 'screenshot' &&
					this.scope === 'window' &&
					compositor?.windowCapture?.pickWindow
				) {
					await this.captureWindowDirect(this.annotateAfter);
					return;
				}
				await this.#captureViaPortalMode(targetMode, this.annotateAfter);
				return;
			} else {
				this.outputs = baseOutputs;
			}

			this.toolbarOpen = true;
		} finally {
			this.#opening = false;
		}
	}

	closeToolbar(): void {
		this.toolbarOpen = false;
		this.#clearFrozenOutputs(true);
	}

	cancelCountdown(): void {
		if (this.#countdownTimer !== null) {
			clearInterval(this.#countdownTimer);
			this.#countdownTimer = null;
		}
		this.countdownRemaining = 0;
		const cb = this.#countdownCancel;
		this.#countdownCancel = null;
		cb?.();
	}

	#runCountdown(seconds: CaptureDelay): Promise<boolean> {
		if (seconds <= 0) {
			return new Promise((resolve) => setTimeout(() => resolve(true), 120));
		}
		this.cancelCountdown();
		this.countdownRemaining = seconds;
		return new Promise<boolean>((resolve) => {
			let settled = false;
			this.#countdownCancel = () => {
				if (settled) return;
				settled = true;
				resolve(false);
			};
			this.#countdownTimer = setInterval(() => {
				if (this.countdownRemaining <= 1) {
					if (this.#countdownTimer !== null) {
						clearInterval(this.#countdownTimer);
						this.#countdownTimer = null;
					}
					this.#countdownCancel = null;
					this.countdownRemaining = 0;
					if (!settled) {
						settled = true;
						resolve(true);
					}
				} else {
					this.countdownRemaining -= 1;
				}
			}, 1000);
		});
	}

	async #cropFrozenToFile(
		freezePath: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		destPath: string,
		privateMode: boolean
	): Promise<boolean> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const GdkPixbuf = getGI('GdkPixbuf', '2.0');
		if (!GdkPixbuf?.Pixbuf) return false;
		const priority = GLib?.PRIORITY_DEFAULT ?? 0;

		const closeStream = (stream: any) => {
			if (!stream) return;
			try {
				if (typeof stream.close_async === 'function') {
					stream.close_async(priority, null, (s: any, res: any) => {
						try {
							s.close_finish?.(res);
						} catch {
							// ignore
						}
					});
				} else {
					stream.close?.(null);
				}
			} catch {
				// ignore
			}
		};

		try {
			let src: any = null;
			if (
				Gio?.File?.new_for_path &&
				typeof GdkPixbuf.Pixbuf.new_from_stream_async === 'function'
			) {
				const srcFile = Gio.File.new_for_path(freezePath);
				if (typeof srcFile.read_async === 'function') {
					const inStream = await new Promise<any | null>((resolve) => {
						try {
							srcFile.read_async(priority, null, (f: any, res: any) => {
								try {
									resolve(f.read_finish(res) ?? null);
								} catch {
									resolve(null);
								}
							});
						} catch {
							resolve(null);
						}
					});
					if (inStream) {
						try {
							src = await new Promise<any | null>((resolve) => {
								try {
									GdkPixbuf.Pixbuf.new_from_stream_async(inStream, null, (_s: any, res: any) => {
										try {
											resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res) ?? null);
										} catch {
											resolve(null);
										}
									});
								} catch {
									resolve(null);
								}
							});
						} finally {
							closeStream(inStream);
						}
					}
				}
			}
			if (!src && typeof GdkPixbuf.Pixbuf.new_from_file === 'function') {
				src = GdkPixbuf.Pixbuf.new_from_file(freezePath);
			}
			if (!src) return false;

			const imgW = Number(src.get_width());
			const imgH = Number(src.get_height());
			if (imgW <= 0 || imgH <= 0 || canvasW <= 0 || canvasH <= 0) return false;

			const sx = imgW / canvasW;
			const sy = imgH / canvasH;
			const px = Math.max(0, Math.min(imgW - 1, Math.round(rect.x * sx)));
			const py = Math.max(0, Math.min(imgH - 1, Math.round(rect.y * sy)));
			const pw = Math.max(1, Math.min(imgW - px, Math.round(rect.w * sx)));
			const ph = Math.max(1, Math.min(imgH - py, Math.round(rect.h * sy)));

			const sub = src.new_subpixbuf(px, py, pw, ph);
			if (!sub) return false;

			if (
				Gio?.File?.new_for_path &&
				typeof sub.save_to_streamv_async === 'function'
			) {
				const dstFile = Gio.File.new_for_path(destPath);
				if (typeof dstFile.replace_async === 'function') {
					const flags =
						(privateMode ? (Gio.FileCreateFlags?.PRIVATE ?? 1) : (Gio.FileCreateFlags?.NONE ?? 0)) |
						(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
					const outStream = await new Promise<any | null>((resolve) => {
						try {
							dstFile.replace_async(null, false, flags, priority, null, (f: any, res: any) => {
								try {
									resolve(f.replace_finish(res) ?? null);
								} catch {
									resolve(null);
								}
							});
						} catch {
							resolve(null);
						}
					});
					if (outStream) {
						try {
							const saved = await new Promise<boolean>((resolve) => {
								try {
									sub.save_to_streamv_async(outStream, 'png', [], [], null, (_pb: any, res: any) => {
										try {
											GdkPixbuf.Pixbuf.save_to_stream_finish(res);
											resolve(true);
										} catch {
											resolve(false);
										}
									});
								} catch {
									resolve(false);
								}
							});
							if (saved) {
								if (privateMode) setUnixMode(destPath, 0o600);
								return true;
							}
						} finally {
							closeStream(outStream);
						}
					}
				}
			}

			sub.savev(destPath, 'png', [], []);
			if (privateMode) setUnixMode(destPath, 0o600);
			return true;
		} catch {
			return false;
		}
	}

	#toGlobalGeom(out: CaptureOutputInfo, rect: CaptureRect): string {
		const gx = Math.round(out.logicalX + rect.x);
		const gy = Math.round(out.logicalY + rect.y);
		const gw = Math.max(2, Math.round(rect.w));
		const gh = Math.max(2, Math.round(rect.h));
		return `${gx},${gy} ${gw}x${gh}`;
	}

	async commitSelection(
		connector: string,
		rect: CaptureRect | null,
		canvasW: number,
		canvasH: number,
		forceAnnotate = false
	): Promise<void> {
		const mode = this.mode;
		const scope = this.scope;
		const delay = this.delaySec;
		const annotate = forceAnnotate || this.annotateAfter;
		const targetOut = this.getOutputInfo(connector || this.activeOutputConnector);
		const allFreezePaths = this.outputs
			.map((o) => o.frozenPath)
			.filter((p): p is string => Boolean(p));
		const targetFreezePath = targetOut.frozenPath;

		// Close overlay immediately while holding frozen files until crop finishes
		this.toolbarOpen = false;
		this.outputs = [];

		try {
			if (mode === 'screenshot') {
				if (scope === 'window') {
					const okWait = await this.#runCountdown(delay);
					if (!okWait) return;
					await this.captureWindowDirect(annotate);
					return;
				}

				const dir = this.#screenshotsDir();
				const file = `${dir}/screenshot_${timestampSlug()}${annotate ? '_edit' : ''}.png`;
				let captured = false;

				if (delay > 0 || !targetFreezePath) {
					const okWait = await this.#runCountdown(delay);
					if (!okWait) return;
					if (hasBinary('grim')) {
						try {
							if (scope === 'screen' || !rect || rect.w < 4 || rect.h < 4) {
								const argv = targetOut.connector
									? ['grim', '-o', targetOut.connector, file]
									: ['grim', file];
								await execAsync(argv);
							} else {
								await execAsync(['grim', '-g', this.#toGlobalGeom(targetOut, rect), file]);
							}
							captured = true;
						} catch {
							captured = false;
						}
					}
					if (!captured) {
						captured = await this.#captureViaPortalToFile(file, scope !== 'screen', false);
					}
				} else {
					const cropRect =
						scope === 'screen' || !rect || rect.w < 4 || rect.h < 4
							? { x: 0, y: 0, w: canvasW, h: canvasH }
							: rect;
					captured = await this.#cropFrozenToFile(
						targetFreezePath,
						cropRect,
						canvasW,
						canvasH,
						file,
						false
					);
					if (!captured && hasBinary('grim')) {
						try {
							await execAsync(['grim', '-g', this.#toGlobalGeom(targetOut, cropRect), file]);
							captured = true;
						} catch {
							captured = false;
						}
					}
					if (!captured) {
						captured = await this.#captureViaPortalToFile(file, scope !== 'screen', false);
					}
				}

				if (!captured) {
					this.notify(
						'error',
						'Capture Failed',
						'Install grim or an XDG screenshot portal backend'
					);
					return;
				}

				await copyPngFileToClipboard(file);

				if (annotate) {
					this.openAnnotationEditor(file);
					return;
				}
				this.showThumbnail(
					file,
					scope === 'screen' ? 'Screen Captured' : 'Screenshot Saved',
					'Copied to clipboard · Drag to share',
					true
				);
				return;
			}

			if (mode === 'record') {
				if (this.recording) {
					this.stopRecording();
					return;
				}
				const okWait = await this.#runCountdown(delay);
				if (!okWait) return;
				const recGeom =
					scope === 'region' && rect && rect.w >= 8 && rect.h >= 8
						? this.#toGlobalGeom(targetOut, rect)
						: undefined;
				await this.startRecording(
					recGeom ? 'region' : 'screen',
					recGeom,
					targetOut.connector
				);
				return;
			}

			if (mode === 'ocr') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				await this.#runOcrOnRect(targetOut, targetFreezePath, rect, canvasW, canvasH);
				return;
			}

			if (mode === 'qr') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				await this.#runQrOnRect(targetOut, targetFreezePath, rect, canvasW, canvasH);
				return;
			}

			if (mode === 'lens') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				await this.#prepareLensConsent(targetOut, targetFreezePath, rect, canvasW, canvasH);
			}
		} finally {
			for (const p of allFreezePaths) unlinkSafe(p);
		}
	}

	async runOcrOnImageFile(imgPath: string): Promise<string> {
		if (!hasBinary('tesseract')) {
			this.notify('warn', 'OCR Unavailable', 'Install tesseract to extract text from images');
			return '';
		}
		const lang = this.#ocrLang();
		try {
			let out = '';
			try {
				out = await execAsync(['tesseract', imgPath, 'stdout', '-l', lang, '--psm', '6']);
			} catch {
				out = await execAsync(['tesseract', imgPath, 'stdout', '--psm', '6']);
			}
			const text = out.trim();
			if (text) {
				copyTextDirect(text);
				this.notify('success', 'OCR Text Copied', text.replace(/\s+/g, ' ').slice(0, 72));
				if (this.thumbnail && this.thumbnail.path === imgPath) {
					this.thumbnail = { ...this.thumbnail, statusNote: 'OCR text copied to clipboard' };
				}
			} else {
				this.notify('warn', 'OCR', 'No readable text detected');
			}
			return text;
		} catch {
			this.notify('warn', 'OCR Failed', 'Could not extract text from image');
			return '';
		}
	}

	async #runOcrOnRect(
		out: CaptureOutputInfo,
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<string> {
		const privDir = ensurePrivateRuntimeCaptureDir();
		const tmpImg = `${privDir}/ocr-${Date.now()}-${++this.#seq}.png`;
		try {
			let ready =
				Boolean(freezePath) &&
				(await this.#cropFrozenToFile(freezePath!, rect, canvasW, canvasH, tmpImg, true));
			if (!ready && hasBinary('grim')) {
				try {
					await new Promise((r) => setTimeout(r, 120));
					await execAsync(['grim', '-g', this.#toGlobalGeom(out, rect), tmpImg]);
					setUnixMode(tmpImg, 0o600);
					ready = true;
				} catch {
					ready = false;
				}
			}
			if (!ready) {
				ready = await this.#captureViaPortalToFile(tmpImg, true, true);
			}
			if (!ready) {
				this.notify('error', 'Capture Failed', 'Install grim or an XDG screenshot portal backend');
				return '';
			}
			return await this.runOcrOnImageFile(tmpImg);
		} finally {
			unlinkSafe(tmpImg);
		}
	}

	async runQrOnImageFile(imgPath: string): Promise<string> {
		if (!hasBinary('zbarimg')) {
			this.notify('warn', 'QR Scanner Unavailable', 'Install zbar (zbarimg) to decode QR codes');
			return '';
		}
		try {
			const out = (await execAsync(['zbarimg', '--quiet', '--raw', imgPath])).trim();
			if (out) {
				copyTextDirect(out);
				this.notify('success', 'QR Code Decoded & Copied', out.slice(0, 72));
				if (this.thumbnail && this.thumbnail.path === imgPath) {
					this.thumbnail = { ...this.thumbnail, statusNote: `QR: ${out.slice(0, 32)}` };
				}
			} else {
				this.notify('warn', 'QR Code', 'No QR code detected');
			}
			return out;
		} catch {
			this.notify('warn', 'QR Code', 'No QR code detected in image');
			return '';
		}
	}

	async #runQrOnRect(
		out: CaptureOutputInfo,
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<string> {
		const privDir = ensurePrivateRuntimeCaptureDir();
		const tmpImg = `${privDir}/qr-${Date.now()}-${++this.#seq}.png`;
		try {
			let ready =
				Boolean(freezePath) &&
				(await this.#cropFrozenToFile(freezePath!, rect, canvasW, canvasH, tmpImg, true));
			if (!ready && hasBinary('grim')) {
				try {
					await new Promise((r) => setTimeout(r, 120));
					await execAsync(['grim', '-g', this.#toGlobalGeom(out, rect), tmpImg]);
					setUnixMode(tmpImg, 0o600);
					ready = true;
				} catch {
					ready = false;
				}
			}
			if (!ready) {
				ready = await this.#captureViaPortalToFile(tmpImg, true, true);
			}
			if (!ready) {
				this.notify('error', 'Capture Failed', 'Install grim or an XDG screenshot portal backend');
				return '';
			}
			return await this.runQrOnImageFile(tmpImg);
		} finally {
			unlinkSafe(tmpImg);
		}
	}

	/**
	 * PRIVACY GATE: saves crop inside 0700/0600 private dir and prompts user explicitly before
	 * ANY external upload happens!
	 */
	async #prepareLensConsent(
		out: CaptureOutputInfo,
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<void> {
		const privDir = ensurePrivateRuntimeCaptureDir();
		const cropPath = `${privDir}/lens-${Date.now()}-${++this.#seq}.png`;
		let ready =
			Boolean(freezePath) &&
			(await this.#cropFrozenToFile(freezePath!, rect, canvasW, canvasH, cropPath, true));
		if (!ready && hasBinary('grim')) {
			try {
				await new Promise((r) => setTimeout(r, 120));
				await execAsync(['grim', '-g', this.#toGlobalGeom(out, rect), cropPath]);
				setUnixMode(cropPath, 0o600);
				ready = true;
			} catch {
				ready = false;
			}
		}
		if (!ready) {
			ready = await this.#captureViaPortalToFile(cropPath, true, true);
		}
		if (!ready) {
			unlinkSafe(cropPath);
			this.notify('error', 'Capture Failed', 'Install grim or an XDG screenshot portal backend');
			return;
		}
		this.lensConfirm = {
			cropPath,
			width: Math.round(rect.w * out.scale),
			height: Math.round(rect.h * out.scale),
			uploading: false,
			error: ''
		};
	}

	async confirmLensUpload(): Promise<void> {
		const pending = this.lensConfirm;
		if (!pending || pending.uploading) return;
		this.lensConfirm = { ...pending, uploading: true, error: '' };
		try {
			await copyPngFileToClipboard(pending.cropPath);
			const url = await uploadCropViaHttp(pending.cropPath);
			if (url.startsWith('http')) {
				spawnDetached([
					'xdg-open',
					`https://lens.google.com/uploadbyurl?url=${encodeURIComponent(url)}`
				]);
				this.notify('success', 'Visual Lens Opened', 'Uploaded selection to Google Lens');
			} else {
				spawnDetached(['xdg-open', 'https://lens.google.com/']);
				this.notify('warn', 'Upload Unavailable', 'Image copied locally — paste in Google Lens');
			}
		} finally {
			const p = pending.cropPath;
			this.lensConfirm = null;
			setTimeout(() => unlinkSafe(p), 2000);
		}
	}

	async openLensLocalOnly(): Promise<void> {
		const pending = this.lensConfirm;
		if (!pending) return;
		await copyPngFileToClipboard(pending.cropPath);
		spawnDetached(['xdg-open', 'https://lens.google.com/']);
		this.notify('info', 'Copied Locally (No Upload)', 'Press Ctrl+V in Google Lens');
		const p = pending.cropPath;
		this.lensConfirm = null;
		setTimeout(() => unlinkSafe(p), 2000);
	}

	cancelLensConfirm(): void {
		const pending = this.lensConfirm;
		this.lensConfirm = null;
		if (pending) unlinkSafe(pending.cropPath);
	}

	openAnnotationEditor(file: string): boolean {
		if (hasBinary('satty')) {
			return spawnDetached([
				'satty',
				'--filename',
				file,
				'--output-filename',
				file,
				'--copy-command',
				'wl-copy',
				'--early-exit',
				'--save-after-copy'
			]);
		}
		if (hasBinary('swappy')) {
			return spawnDetached(['swappy', '-f', file, '-o', file]);
		}
		this.notify('warn', 'Annotate Unavailable', 'Install satty or swappy to annotate screenshots');
		return false;
	}

	async copyThumbnailToClipboard(): Promise<void> {
		const t = this.thumbnail;
		if (!t) return;
		const ok = await copyPngFileToClipboard(t.path);
		if (ok) {
			this.thumbnail = { ...t, statusNote: 'Copied image to clipboard' };
		}
	}

	async saveThumbnailCopy(): Promise<void> {
		const t = this.thumbnail;
		if (!t) return;
		if (t.savedToLibrary) {
			copyTextDirect(t.path);
			this.thumbnail = { ...t, statusNote: 'Saved path copied' };
			return;
		}
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const dest = `${this.#screenshotsDir()}/screenshot_${timestampSlug()}.png`;
		try {
			const srcFile = Gio?.File?.new_for_path?.(t.path);
			const dstFile = Gio?.File?.new_for_path?.(dest);
			if (!srcFile || !dstFile) {
				throw new Error('Gio.File unavailable');
			}
			const flags = Gio.FileCopyFlags?.OVERWRITE ?? 1;
			const priority = GLib?.PRIORITY_DEFAULT ?? 0;
			if (typeof srcFile.copy_async === 'function') {
				await new Promise<void>((resolve, reject) => {
					srcFile.copy_async(dstFile, flags, priority, null, null, (src: any, res: any) => {
						try {
							src.copy_finish(res);
							resolve();
						} catch (err) {
							reject(err);
						}
					});
				});
			} else {
				const bytes = await readFileBytesAsync(t.path);
				if (!bytes) throw new Error('Could not read source thumbnail');
				await new Promise<void>((resolve, reject) => {
					dstFile.replace_contents_bytes_async(
						GLib?.Bytes?.new ? GLib.Bytes.new(bytes) : new GLib.Bytes(bytes),
						null,
						false,
						Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2,
						null,
						(dst: any, res: any) => {
							try {
								dst.replace_contents_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				});
			}
			this.thumbnail = { ...t, path: dest, savedToLibrary: true, statusNote: 'Saved to Screenshots' };
		} catch {
			this.notify('error', 'Save Failed', 'Could not save screenshot copy');
		}
	}

	async captureScreenDirect(outputConnector?: string): Promise<string | null> {
		const dir = this.#screenshotsDir();
		const file = `${dir}/screenshot_${timestampSlug()}.png`;
		const outName = outputConnector || this.getCompositor()?.focusedOutput?.name || '';
		let captured = false;
		if (hasBinary('grim')) {
			try {
				const argv = outName ? ['grim', '-o', outName, file] : ['grim', file];
				await execAsync(argv);
				captured = true;
			} catch {
				captured = false;
			}
		}
		if (!captured) {
			captured = await this.#captureViaPortalToFile(file, false, false);
		}
		if (!captured) {
			this.notify(
				'error',
				'Capture Failed',
				'Install grim or an XDG screenshot portal backend to take Wayland screenshots'
			);
			return null;
		}
		await copyPngFileToClipboard(file);
		this.showThumbnail(file, 'Screen Captured', 'Copied to clipboard · Drag to share', true);
		return file;
	}

	async #findNewestScreenshotAsync(dir: string, sinceMs: number): Promise<string> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.File) return '';
		const priority = GLib?.PRIORITY_DEFAULT ?? 0;
		try {
			const dirFile = Gio.File.new_for_path(dir);
			const enumerator = await new Promise<any>((resolve, reject) => {
				dirFile.enumerate_children_async(
					'standard::name,time::modified',
					Gio.FileQueryInfoFlags.NONE,
					priority,
					null,
					(src: any, res: any) => {
						try {
							resolve(src.enumerate_children_finish(res));
						} catch (err) {
							reject(err);
						}
					}
				);
			});
			let newest = '';
			let bestMtime = sinceMs;
			try {
				while (true) {
					const batch = await new Promise<any[]>((resolve, reject) => {
						enumerator.next_files_async(64, priority, null, (src: any, res: any) => {
							try {
								resolve(src.next_files_finish(res) ?? []);
							} catch (err) {
								reject(err);
							}
						});
					});
					if (!batch || batch.length === 0) break;
					for (const info of batch) {
						const n = String(info.get_name?.() ?? '');
						if (!n.endsWith('.png')) continue;
						const dt = info.get_modification_date_time?.();
						const ms = dt ? Number(dt.to_unix()) * 1000 : 0;
						if (ms >= bestMtime) {
							bestMtime = ms;
							newest = `${dir}/${n}`;
						}
					}
				}
			} finally {
				try {
					enumerator.close_async?.(priority, null, (src: any, res: any) => {
						try {
							src.close_finish?.(res);
						} catch {
							// ignore
						}
					});
				} catch {
					// ignore
				}
			}
			return newest;
		} catch {
			return '';
		}
	}

	async captureWindowDirect(annotate = false): Promise<void> {
		const winCap = this.getCompositor()?.windowCapture;
		if (!winCap?.pickWindow || !winCap?.screenshotWindow) {
			await this.openMode('screenshot', 'region', annotate);
			return;
		}
		try {
			const pickedId = await winCap.pickWindow();
			if (!pickedId) {
				// User cancelled interactive window pick
				return;
			}
			const dir = this.#screenshotsDir();
			const file = `${dir}/screenshot_${timestampSlug()}${annotate ? '_edit' : ''}.png`;
			const ok = await winCap.screenshotWindow(pickedId, file);
			if (!ok) {
				await this.openMode('screenshot', 'region', annotate);
				return;
			}
			await copyPngFileToClipboard(file);
			if (annotate) {
				this.openAnnotationEditor(file);
				return;
			}
			const GLib = getGI('GLib', '2.0');
			if (GLib?.file_test?.(file, GLib.FileTest.IS_REGULAR)) {
				this.showThumbnail(
					file,
					'Window Captured',
					'Copied to clipboard · Drag to share',
					true
				);
			} else {
				const newest = await this.#findNewestScreenshotAsync(dir, Date.now() - 4000);
				if (newest) {
					await copyPngFileToClipboard(newest);
					this.showThumbnail(
						newest,
						'Window Captured',
						'Copied to clipboard · Drag to share',
						true
					);
				} else {
					this.notify('success', 'Window Captured', 'Captured selected window');
				}
			}
		} catch {
			await this.openMode('screenshot', 'region', annotate);
		}
	}

	#clearRecTimer(): void {
		if (this.#recTimer !== null) {
			clearInterval(this.#recTimer);
			this.#recTimer = null;
		}
	}

	stopRecording(): boolean {
		if (!this.recording && !this.#recProc) return false;
		this.#clearRecTimer();
		const savedPath = this.recordPath;
		const elapsedSec = this.elapsedSec;
		try {
			this.#recProc?.send_signal?.(2);
		} catch {
			void execAsync(['pkill', '-INT', '-x', this.#recBin]).catch(() => {});
		}
		this.#recProc = null;
		this.recording = false;
		this.recordMode = '';
		this.elapsedSec = 0;
		this.ctx?.emit('capture:recording-stopped', { path: savedPath, elapsedSec });
		this.ctx?.emit('capture:state', { recording: false });
		if (savedPath) {
			copyTextDirect(savedPath);
			this.notify('success', 'Recording Saved', savedPath.replace(getHomeDir(), '~'));
		}
		return true;
	}

	async startRecording(
		mode: 'region' | 'screen',
		explicitGeom?: string,
		outputConnector?: string
	): Promise<boolean> {
		if (this.recording) {
			this.stopRecording();
			return false;
		}
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Subprocess) return false;

		const hasGsr = hasBinary('gpu-screen-recorder');
		const hasWf = hasBinary('wf-recorder');
		if (!hasGsr && !hasWf) {
			this.notify('warn', 'Recorder Unavailable', 'Install gpu-screen-recorder or wf-recorder');
			return false;
		}

		const preferred = this.#preferredRecorder();
		const useGsr =
			preferred === 'wf-recorder'
				? !hasWf && hasGsr
				: preferred === 'gpu-screen-recorder'
					? hasGsr
					: hasGsr;

		const dir = this.#recordingsDir();
		const filePath = `${dir}/recording_${timestampSlug()}.mp4`;
		const geom = explicitGeom ?? '';

		let argv: string[];
		if (useGsr) {
			this.#recBin = 'gpu-screen-recorder';
			argv = ['gpu-screen-recorder'];
			if (mode === 'region' && geom) {
				const m = geom.match(/^(-?\d+),(-?\d+)\s+(\d+)x(\d+)$/);
				if (m) {
					argv.push('-w', 'region', '-region', `${m[3]}x${m[4]}+${m[1]}+${m[2]}`);
				} else {
					argv.push('-w', outputConnector || 'screen');
				}
			} else {
				argv.push('-w', outputConnector || 'screen');
			}
			argv.push('-f', String(this.recordFps));
			if (this.recordAudio) argv.push('-a', 'default_output');
			if (this.recordMic) argv.push('-a', 'default_input');
			argv.push('-o', filePath);
		} else {
			this.#recBin = 'wf-recorder';
			argv = ['wf-recorder'];
			if (mode === 'region' && geom) argv.push('-g', geom);
			else if (outputConnector) argv.push('-o', outputConnector);
			if (this.recordAudio || this.recordMic) {
				const audio = this.getAudio();
				const micNode = this.recordMic ? audio?.defaultSource?.nodeName : undefined;
				if (micNode) argv.push(`--audio=${micNode}`);
				else argv.push('--audio');
			}
			argv.push('-f', filePath);
		}

		try {
			const proc = new Gio.Subprocess({
				argv,
				flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			const startedAtMs = Date.now();
			const label = mode === 'region' ? 'REC Region' : 'REC Screen';
			this.#recProc = proc;
			this.recording = true;
			this.recordMode = mode;
			this.recordPath = filePath;
			this.elapsedSec = 0;

			this.ctx?.emit('capture:recording-started', {
				startedAtMs,
				label,
				mode,
				path: filePath
			});
			this.ctx?.emit('capture:state', {
				recording: true,
				startedAtMs,
				label
			});

			this.#clearRecTimer();
			this.#recTimer = setInterval(() => {
				this.elapsedSec += 1;
			}, 1000);

			proc.wait_check_async(null, () => {
				if (this.#recProc === proc) {
					const elapsedSec = this.elapsedSec;
					const savedPath = this.recordPath;
					this.#clearRecTimer();
					this.#recProc = null;
					this.recording = false;
					this.recordMode = '';
					this.elapsedSec = 0;
					this.ctx?.emit('capture:recording-stopped', { path: savedPath, elapsedSec });
					this.ctx?.emit('capture:state', { recording: false });
				}
			});

			const audioLabel =
				this.recordAudio && this.recordMic
					? ' · Sys + Mic'
					: this.recordAudio
						? ' · System Audio'
						: this.recordMic
							? ' · Mic'
							: '';
			this.notify(
				'info',
				'Recording Started',
				`${mode === 'region' ? 'Region' : 'Screen'} · ${this.recordFps}fps${audioLabel}`
			);
			return true;
		} catch {
			this.notify('error', 'Recording Failed', `Could not start ${this.#recBin}`);
			return false;
		}
	}
}

export const captureEngine = new CaptureModuleEngine();
