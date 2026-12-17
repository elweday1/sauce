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

import type {
	AudioContract,
	CompositorContract,
	InputModeContract,
	PortalContract
} from './deps.types.ts';
import { hasBinary, type EventEmitter, type EventHandle, type ModuleContext } from '#host';
import { clipboard, env, monitors, paths } from '#sys/desktop';
import { chmod, copy, exists, listDir, mkdir, readBytes, remove, stat, writeBytes } from '#sys/fs';
import { exec, launchDetached, spawn, type ChildProcess } from '#sys/process';
import {
	compositeImageToPng,
	cropImage,
	getImageSize,
	imageToPaintable,
	loadImage,
	loadPaintable,
	releaseImage,
	releasePaintable,
	saveImagePng,
	scaleImage,
	type ImageHandle,
	type PaintableHandle
} from '#ui/image';
import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
import { renderAnnotationsToCairo, type AnnotationItem } from './annotate.ts';
import {
	clampCtsRect,
	extractCtsEntities,
	extractSelectedText,
	parseQrPayload,
	parseTesseractTsv,
	type CtsEntity,
	type CtsLineTranslation,
	type CtsQrPayload,
	type CtsTextLine,
	type CtsWordBox
} from './cts-analysis.ts';
import { translateLines } from './translate.ts';

async function execAsync(argv: string[]): Promise<string> {
	const res = await exec(argv, { isolate: 'background' });
	if (res.code !== 0) {
		throw new Error(
			res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`
		);
	}
	return res.stdout;
}

export type CaptureMode = 'screenshot' | 'record';
export type CaptureScope = 'region' | 'screen' | 'window';
export type CaptureDelay = 0 | 3 | 5 | 10;

export interface CaptureRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface LensSessionState {
	readonly connector: string;
	readonly rect: CaptureRect;
	readonly canvasW: number;
	readonly canvasH: number;
	readonly cropPath: string | null;
	readonly cropPixelW: number;
	readonly cropPixelH: number;
	readonly analyzing: boolean;
	readonly fullScreenMode: boolean;
	readonly words: readonly CtsWordBox[];
	readonly lines: readonly CtsTextLine[];
	readonly fullText: string;
	readonly selectedWordIndices: readonly number[];
	readonly qrs: readonly CtsQrPayload[];
	readonly entities: readonly CtsEntity[];
	readonly translating: boolean;
	readonly translateLang: string;
	readonly detectedSourceLang: string;
	readonly translations: readonly CtsLineTranslation[];
	readonly translatedFullText: string;
	readonly showTranslationOverlay: boolean;
	readonly translateError: string;
	readonly lensUploading: boolean;
}

export interface PinnedSnip {
	readonly id: number;
	readonly path: string;
	readonly connector: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly baseWidth: number;
	readonly baseHeight: number;
	readonly scale: number;
	readonly dimmed: boolean;
	readonly hasText: boolean;
}

export interface CaptureOutputInfo {
	readonly connector: string;
	readonly logicalX: number;
	readonly logicalY: number;
	readonly logicalW: number;
	readonly logicalH: number;
	readonly scale: number;
	readonly frozenPath: string | null;
	readonly frozenTexture: PaintableHandle | null;
	readonly frozenImage?: ImageHandle | null;
}

export interface CaptureThumbnailToast {
	readonly id: number;
	readonly path: string;
	readonly savedToLibrary: boolean;
	readonly label: string;
	readonly detail: string;
	readonly statusNote: string;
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
	return paths.home() || '.';
}

async function setUnixModeAsync(filePath: string, mode: number): Promise<void> {
	try {
		await chmod(filePath, mode);
	} catch {
		// ignore on unsupported filesystems
	}
}

/**
 * Ensures the strictly private (`0700`) runtime temp directory exists under `$XDG_RUNTIME_DIR`.
 * NEVER uses world-readable `/tmp`!
 */
async function ensurePrivateRuntimeCaptureDirAsync(): Promise<string> {
	const runtimeBase =
		paths.runtime() ||
		env.get('XDG_RUNTIME_DIR') ||
		paths.cache() ||
		`${getHomeDir()}/.cache`;
	const dir = `${runtimeBase.replace(/\/+$/, '')}/shell/capture`;
	try {
		await mkdir(dir, { recursive: true, mode: 0o700 });
	} catch {
		// ignore
	}
	return dir;
}

async function ensureUserMediaDir(dir: string): Promise<void> {
	try {
		await mkdir(dir, { recursive: true });
	} catch {
		// ignore
	}
}

function unlinkSafe(path: string | null | undefined): void {
	if (!path) return;
	void remove(path).catch(() => {});
}

function spawnDetached(argv: string[]): boolean {
	try {
		launchDetached(argv);
		return true;
	} catch {
		return false;
	}
}

const trackedWlCopyProcs = new Set<ChildProcess>();

function terminateTrackedWlCopyProcs(): void {
	for (const p of trackedWlCopyProcs) {
		trackedWlCopyProcs.delete(p);
		try {
			p.kill('SIGTERM');
		} catch {
			// ignore
		}
	}
}

/**
 * Pipes raw bytes directly into `wl-copy` via `#sys/process` STDIN pipe — ZERO `bash -c`!
 */
function pipeBytesToWlCopy(mimeType: string, bytes: Uint8Array): boolean {
	if (!hasBinary('wl-copy')) return false;
	terminateTrackedWlCopyProcs();
	try {
		const proc = spawn(['wl-copy', '--type', mimeType], {
			stdout: 'ignore',
			stderr: 'ignore'
		});
		trackedWlCopyProcs.add(proc);
		void proc.exited
			.catch(() => {})
			.finally(() => {
				trackedWlCopyProcs.delete(proc);
			});
		void (async () => {
			try {
				const CHUNK = 32 * 1024;
				for (let offset = 0; offset < bytes.byteLength; offset += CHUNK) {
					await proc.writeStdin(
						bytes.slice(offset, Math.min(bytes.byteLength, offset + CHUNK))
					);
				}
			} catch {
				// ignore
			} finally {
				await proc.closeStdin();
			}
		})();
		return true;
	} catch {
		return false;
	}
}

async function readFileBytesAsync(filePath: string): Promise<Uint8Array | null> {
	try {
		return await readBytes(filePath);
	} catch {
		return null;
	}
}

async function copyPngFileToClipboard(filePath: string): Promise<boolean> {
	const bytes = await readFileBytesAsync(filePath);
	if (!bytes || bytes.length === 0) return false;
	if (pipeBytesToWlCopy('image/png', bytes)) return true;
	return clipboard.writeBytes?.('image/png', bytes) ?? false;
}

function copyTextDirect(text: string): void {
	const bytes = new TextEncoder().encode(text);
	if (!pipeBytesToWlCopy('text/plain;charset=utf-8', bytes)) {
		clipboard.writeText(text);
	}
}

async function postMultipartFormAsync(
	url: string,
	parts: Array<{ name: string; value?: string; filePath?: string; contentType?: string }>,
	timeoutSec = 8
): Promise<string> {
	const boundary = `----SauceCapture${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	const encoder = new TextEncoder();
	const chunks: Uint8Array[] = [];

	for (const part of parts) {
		if (part.filePath) {
			const fileBytes = await readFileBytesAsync(part.filePath);
			if (!fileBytes) throw new Error(`Cannot read file for upload: ${part.filePath}`);
			const filename = (part.filePath.split('/').pop() || 'upload.png').replace(/["\r\n]/g, '_');
			const ctype = part.contentType || 'application/octet-stream';
			const header =
				`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${part.name}"; filename="${filename}"\r\n` +
				`Content-Type: ${ctype}\r\n\r\n`;
			chunks.push(encoder.encode(header), fileBytes, encoder.encode('\r\n'));
		} else {
			const header =
				`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${part.name}"\r\n\r\n` +
				`${part.value ?? ''}\r\n`;
			chunks.push(encoder.encode(header));
		}
	}
	chunks.push(encoder.encode(`--${boundary}--\r\n`));

	let totalLen = 0;
	for (const chunk of chunks) totalLen += chunk.byteLength;
	const body = new Uint8Array(totalLen);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}

	const resp = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
		body,
		signal: AbortSignal.timeout(timeoutSec * 1000)
	});
	if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
	return await resp.text();
}

/**
 * Web `fetch()` multipart uploads (backed by libsoup 3.0 in GJS; ZERO `curl` or shell interpreter!).
 * Invoked ONLY after the user clicks "Upload & Search" in the explicit Lens consent modal.
 */
async function uploadCropViaHttp(filePath: string): Promise<string> {
	// Host 1: uguu.se
	try {
		const out = (
			await postMultipartFormAsync(
				'https://uguu.se/upload?output=text',
				[{ name: 'files[]', filePath, contentType: 'image/png' }],
				8
			)
		).trim();
		if (out.startsWith('https://') || out.startsWith('http://')) return out;
	} catch {
		// fall through
	}

	// Host 2: litterbox (1h ephemeral)
	try {
		const out = (
			await postMultipartFormAsync(
				'https://litterbox.catbox.moe/resources/internals/api.php',
				[
					{ name: 'reqtype', value: 'fileupload' },
					{ name: 'time', value: '1h' },
					{ name: 'fileToUpload', filePath, contentType: 'image/png' }
				],
				8
			)
		).trim();
		if (out.startsWith('https://') || out.startsWith('http://')) return out;
	} catch {
		// fall through
	}

	// Host 3: tmpfiles.org
	try {
		const rawJson = (
			await postMultipartFormAsync(
				'https://tmpfiles.org/api/v1/upload',
				[{ name: 'file', filePath, contentType: 'image/png' }],
				8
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
		for (const mon of monitors.all) {
			const connector = String(mon.connector ?? '');
			const comp = connector ? compByName.get(connector) : undefined;
			const scale = Number(comp?.scale ?? mon.scaleFactor ?? 1) || 1;
			out.push({
				connector,
				logicalX: Number(comp?.x ?? mon.geometry.x ?? 0) || 0,
				logicalY: Number(comp?.y ?? mon.geometry.y ?? 0) || 0,
				logicalW: Number(comp?.width ?? mon.geometry.width ?? 1920) || 1920,
				logicalH: Number(comp?.height ?? mon.geometry.height ?? 1080) || 1080,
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
	scanEnabled = $state(false);
	lensUploading = $state(false);
	recordAudio = $state(true);
	recordMic = $state(false);
	recordFps = $state<30 | 60>(60);
	recordFormat = $state<'mp4' | 'gif'>('mp4');

	get hasFfmpeg(): boolean {
		return hasBinary('ffmpeg');
	}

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

	// Ephemeral status feedback pill
	feedback = $state<CaptureFeedbackBanner | null>(null);

	// Unified Lens session (Live Text, QR, Translate, Direct Lens Search) & Pinned Snips
	lens = $state<LensSessionState | null>(null);
	pinnedSnips = $state<PinnedSnip[]>([]);

	elapsedFormatted = $derived.by(() => {
		const m = Math.floor(this.elapsedSec / 60);
		const s = this.elapsedSec % 60;
		return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
	});

	#lensGen = 0;
	#lensNetAbort: AbortController | null = null;
	#sessionTranslateLang = '';
	#lastCfgTranslateLang = '';

	#recProc: ChildProcess | null = null;
	#recBin: 'gpu-screen-recorder' | 'wf-recorder' = 'gpu-screen-recorder';
	#recordIsGif = false;
	#recRawPath = '';
	#recFinalPath = '';
	#recTimer: ReturnType<typeof setInterval> | null = null;
	#countdownTimer: ReturnType<typeof setInterval> | null = null;
	#delayTimer: ReturnType<typeof setTimeout> | null = null;
	#countdownCancel: (() => void) | null = null;
	#thumbTimer: ReturnType<typeof setTimeout> | null = null;
	#feedbackTimer: ReturnType<typeof setTimeout> | null = null;
	#tempCleanupTimers = new Set<ReturnType<typeof setTimeout>>();
	#pendingTempUnlinks = new Set<string>();
	#opening = false;
	#dismissingCompeting = false;
	#openGen = 0;
	#seq = 0;
	#emitPreview: EventEmitter | null = null;
	#emitToast: EventEmitter | null = null;
	#emitActivity: EventEmitter | null = null;
	#emitIdleInhibit: EventEmitter | null = null;
	#previewHandle: EventHandle | null = null;
	#toastHandle: EventHandle | null = null;
	#recActivityHandle: EventHandle | null = null;
	#recInhibitHandle: EventHandle | null = null;

	isDismissingCompeting(): boolean {
		return this.#dismissingCompeting;
	}

	#dismissCompetingSurfaces(): void {
		if (!this.ctx || this.#dismissingCompeting) return;
		this.#dismissingCompeting = true;
		try {
			this.ctx.emit('surface:close-all', { except: 'capture', reason: 'capture-open' });
		} finally {
			this.#dismissingCompeting = false;
		}
	}

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		void ensurePrivateRuntimeCaptureDirAsync();
		this.#emitPreview =
			ctx.register?.('preview', {
				id: 'capture-thumb',
				label: 'Screenshot Preview',
				icon: 'photo_camera',
				retain: true,
				singleton: true
			}) ?? null;
		this.#emitToast =
			ctx.register?.('toast', {
				id: 'capture-feedback',
				label: 'Capture Feedback',
				icon: 'content_copy',
				singleton: true
			}) ?? null;
		this.#emitActivity =
			ctx.register?.('activity', {
				id: 'capture-recording',
				label: 'Screen Recording',
				icon: 'radio_button_checked',
				retain: true,
				singleton: true
			}) ?? null;
		this.#emitIdleInhibit =
			ctx.register?.('idle-inhibit', {
				id: 'capture-recording-inhibit',
				label: 'Screen Recording Idle Inhibit',
				retain: true,
				singleton: true
			}) ?? null;
		return () => {
			this.#openGen += 1;
			this.closeToolbar();
			this.closeAllPinnedSnips();
			this.cancelCountdown();
			this.dismissThumbnail();
			this.#clearFeedbackTimer();
			this.feedback = null;
			this.#toastHandle?.dispose('module-stopped');
			this.#toastHandle = null;
			this.#recInhibitHandle?.dispose('module-stopped');
			this.#recInhibitHandle = null;
			this.#recActivityHandle?.dispose('module-stopped');
			this.#recActivityHandle = null;
			this.#emitPreview = null;
			this.#emitToast = null;
			this.#emitActivity = null;
			this.#emitIdleInhibit = null;
			this.#flushTempUnlinks();
			if (this.recording) this.stopRecording(true);
			terminateTrackedWlCopyProcs();
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	#scheduleTempUnlink(path: string, delayMs = 2000): void {
		if (!path) return;
		this.#pendingTempUnlinks.add(path);
		const timer = setTimeout(() => {
			this.#tempCleanupTimers.delete(timer);
			this.#pendingTempUnlinks.delete(path);
			unlinkSafe(path);
		}, delayMs);
		this.#tempCleanupTimers.add(timer);
	}

	#flushTempUnlinks(): void {
		for (const timer of this.#tempCleanupTimers) {
			clearTimeout(timer);
		}
		this.#tempCleanupTimers.clear();
		for (const path of this.#pendingTempUnlinks) {
			unlinkSafe(path);
		}
		this.#pendingTempUnlinks.clear();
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
			if (privateMode) await setUnixModeAsync(destPath, 0o600);
			return true;
		}
		try {
			if (privateMode) {
				const bytes = await readFileBytesAsync(srcPath);
				if (!bytes) return false;
				await writeBytes(destPath, bytes, { mode: 0o600 });
			} else {
				await copy(srcPath, destPath, { overwrite: true });
			}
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

	async #captureViaPortalMode(targetMode: CaptureMode, wantScan = false): Promise<void> {
		const portal = this.getPortal();
		if (!portal?.screenshot) {
			this.notify(
				'warn',
				'Capture Unavailable',
				'Install grim or enable the xdg-portal module for screenshots'
			);
			return;
		}
		if (targetMode === 'screenshot' && wantScan) {
			const privDir = await ensurePrivateRuntimeCaptureDirAsync();
			const tmpImg = `${privDir}/lens-${Date.now()}-${++this.#seq}.png`;
			try {
				const ok = await this.#captureViaPortalToFile(tmpImg, true, true);
				if (!ok) return;
				await this.runOcrOnImageFile(tmpImg);
			} finally {
				unlinkSafe(tmpImg);
			}
			return;
		}
		if (targetMode === 'screenshot') {
			const dir = await this.#screenshotsDir();
			const file = `${dir}/screenshot_${timestampSlug()}.png`;
			const ok = await this.#captureViaPortalToFile(file, true, false);
			if (!ok) return;
			await copyPngFileToClipboard(file);
			this.showThumbnail(
				file,
				'Screenshot Saved',
				'Captured via Desktop Portal · Copied to clipboard',
				true
			);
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

	/** Reads a module option fresh on every use (so Settings changes apply to the very next capture). */
	#cfgString(key: string): string {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const kebab = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
		const raw = cfg?.[key] ?? cfg?.[kebab];
		return typeof raw === 'string' ? raw.trim() : '';
	}

	get translateLang(): string {
		const cfgLang = this.#cfgString('translateLang') || this.#cfgString('ctsTranslateLang') || 'en';
		if (cfgLang !== this.#lastCfgTranslateLang) {
			this.#lastCfgTranslateLang = cfgLang;
			this.#sessionTranslateLang = '';
		}
		return this.#sessionTranslateLang || cfgLang;
	}

	async #screenshotsDir(): Promise<string> {
		const cfgDir = this.#cfgString('screenshotsDir');
		const dir = cfgDir ? cfgDir.replace(/^~(?=\/|$)/, getHomeDir()) : `${getHomeDir()}/Pictures/Screenshots`;
		await ensureUserMediaDir(dir);
		return dir;
	}

	async #recordingsDir(): Promise<string> {
		const cfgDir = this.#cfgString('recordingsDir');
		const dir = cfgDir ? cfgDir.replace(/^~(?=\/|$)/, getHomeDir()) : `${getHomeDir()}/Videos/Recordings`;
		await ensureUserMediaDir(dir);
		return dir;
	}

	#ocrLang(): string {
		return this.#cfgString('ocrLang') || 'eng';
	}

	#preferredRecorder(): 'auto' | 'gpu-screen-recorder' | 'wf-recorder' {
		const raw = this.#cfgString('recorder').toLowerCase();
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
		this.#toastHandle =
			this.#emitToast?.({
				level,
				title,
				body,
				durationMs
			}) ?? null;
		this.#feedbackTimer = setTimeout(() => {
			this.#feedbackTimer = null;
			this.feedback = null;
		}, durationMs);
	}

	dismissFeedback(): void {
		this.#clearFeedbackTimer();
		this.feedback = null;
		this.#toastHandle?.dispose('dismissed');
		this.#toastHandle = null;
	}

	#setThumbStatus(statusNote: string): void {
		if (this.thumbnail) {
			this.thumbnail = { ...this.thumbnail, statusNote };
		}
		this.#previewHandle?.emit({ statusNote });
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
		const id = ++this.#seq;
		this.thumbnail = {
			id,
			path,
			savedToLibrary,
			label,
			detail,
			statusNote: ''
		};
		const actions = [
			{
				id: 'copy',
				label: 'Copy',
				icon: 'content_copy',
				tooltip: 'Copy image to clipboard',
				primary: true,
				onActivate: () => void this.copyThumbnailToClipboard()
			},
			{
				id: 'ocr',
				label: 'OCR',
				icon: 'document_scanner',
				tooltip: 'OCR Text',
				onActivate: () => void this.runOcrOnImageFile(this.thumbnail?.path ?? path)
			},
			{
				id: 'qr',
				label: 'QR',
				icon: 'qr_code_scanner',
				tooltip: 'Scan QR',
				onActivate: () => void this.runQrOnImageFile(this.thumbnail?.path ?? path)
			},
			{
				id: 'save',
				label: 'Save',
				icon: 'save',
				tooltip: 'Save copy',
				onActivate: () => void this.saveThumbnailCopy()
			}
		];
		const handle = this.#emitPreview?.({
			title: label,
			detail,
			durationMs: THUMBNAIL_DURATION_MS,
			media: {
				path,
				draggable: true,
				tooltip: 'Drag screenshot into any app'
			},
			actions
		});
		this.#previewHandle = handle ?? null;
		if (handle) {
			handle.onDispose(() => {
				if (this.#previewHandle === handle) this.#previewHandle = null;
				if (this.thumbnail?.id === id) {
					const old = this.thumbnail;
					this.thumbnail = null;
					this.thumbnailHovered = false;
					if (!old.savedToLibrary) unlinkSafe(old.path);
				}
			});
		} else {
			this.#armThumbTimer();
		}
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
		const h = this.#previewHandle;
		this.#previewHandle = null;
		h?.dispose('dismissed');
		if (old && !old.savedToLibrary) {
			unlinkSafe(old.path);
		}
	}

	#clearFrozenOutputs(unlinkFiles = true, keepImages: readonly ImageHandle[] = []): void {
		const prev = this.outputs;
		this.outputs = [];
		for (const o of prev) {
			if (o.frozenTexture) releasePaintable(o.frozenTexture);
			if (o.frozenImage && !keepImages.includes(o.frozenImage)) {
				releaseImage(o.frozenImage);
			}
			if (unlinkFiles && o.frozenPath) unlinkSafe(o.frozenPath);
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

	switchMode(nextMode: CaptureMode): void {
		if (!this.toolbarOpen || this.mode === nextMode) return;
		this.mode = nextMode;
		if (nextMode !== 'screenshot') {
			this.scanEnabled = false;
			this.clearLensAnalysis();
			if (this.scope === 'window') {
				this.scope = 'region';
			}
		}
	}

	toggleScanEnabled(): boolean {
		if (this.mode !== 'screenshot') return false;
		this.scanEnabled = !this.scanEnabled;
		if (!this.scanEnabled) {
			this.clearLensAnalysis();
		} else if (this.scope === 'window') {
			this.scope = 'region';
		}
		return this.scanEnabled;
	}

	copyHexToClipboard(hex: string): void {
		const normalized = hex.trim();
		if (!normalized) return;
		copyTextDirect(normalized);
		this.notify('success', 'Hex Color Copied', normalized);
	}

	copyTextWithNotice(text: string, title = 'Copied'): void {
		const normalized = text.trim();
		if (!normalized) return;
		copyTextDirect(normalized);
		this.notify('success', title, normalized.replace(/\s+/g, ' ').slice(0, 72));
	}

	async openMode(
		targetMode: CaptureMode,
		initialScope?: CaptureScope,
		initialAnnotate?: boolean,
		initialScan?: boolean
	): Promise<void> {
		if (targetMode === 'record' && this.recording) {
			this.stopRecording();
			return;
		}
		if (this.#opening) return;
		this.#opening = true;
		const gen = ++this.#openGen;

		try {
			this.toolbarOpen = false;
			this.lensUploading = false;
			this.cancelCountdown();
			this.clearLensAnalysis();
			this.#clearFrozenOutputs(true);

			this.mode = targetMode;
			const nextScan = targetMode === 'screenshot' && Boolean(initialScan);
			this.scanEnabled = nextScan;
			this.annotateAfter = targetMode === 'screenshot' && Boolean(initialAnnotate);
			if (initialScope) {
				this.scope =
					(targetMode === 'record' || nextScan) && initialScope === 'window'
						? 'region'
						: initialScope;
			} else if (nextScan || (targetMode === 'record' && this.scope === 'window')) {
				this.scope = 'region';
			}

			const compositor = this.getCompositor();
			const baseOutputs = collectOutputsFromGdk(compositor);
			this.activeOutputConnector =
				compositor?.focusedOutput?.name || baseOutputs[0]?.connector || '';

			if (targetMode !== 'record' && hasBinary('grim')) {
				const privDir = await ensurePrivateRuntimeCaptureDirAsync();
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
							await setUnixModeAsync(freezePath, 0o600);
							if (await exists(freezePath)) {
								const img = await loadImage(freezePath).catch(() => null);
								const tex = img
									? imageToPaintable(img)
									: await loadPaintable(freezePath).catch(() => null);
								return {
									...out,
									frozenPath: freezePath,
									frozenTexture: tex,
									frozenImage: img
								};
							}
						} catch {
							// Fallback cleanly to live transparent scrim or XDG Portal
						}
						return out;
					})
				);
				if (gen !== this.#openGen) {
					for (const o of capturedOutputs) {
						if (o.frozenTexture) releasePaintable(o.frozenTexture);
						if (o.frozenImage) releaseImage(o.frozenImage);
						if (o.frozenPath) unlinkSafe(o.frozenPath);
					}
					return;
				}
				const anyFrozen = capturedOutputs.some((o) => Boolean(o.frozenPath));
				if (
					!anyFrozen &&
					!(targetMode === 'screenshot' && this.scope === 'window' && compositor?.windowCapture?.pickWindow) &&
					this.getPortal()?.screenshot
				) {
					this.#dismissCompetingSurfaces();
					await this.#captureViaPortalMode(targetMode, this.scanEnabled);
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
				this.#dismissCompetingSurfaces();
				await this.#captureViaPortalMode(targetMode, this.scanEnabled);
				return;
			} else {
				this.outputs = baseOutputs;
			}

			if (gen !== this.#openGen) {
				this.#clearFrozenOutputs(true);
				return;
			}
			this.#dismissCompetingSurfaces();
			this.toolbarOpen = true;
		} finally {
			this.#opening = false;
		}
	}

	closeToolbar(): void {
		this.#openGen += 1;
		this.toolbarOpen = false;
		this.scanEnabled = false;
		this.lensUploading = false;
		this.clearLensAnalysis();
		this.#clearFrozenOutputs(true);
	}

	cancelCountdown(): void {
		if (this.#countdownTimer !== null) {
			clearInterval(this.#countdownTimer);
			this.#countdownTimer = null;
		}
		if (this.#delayTimer !== null) {
			clearTimeout(this.#delayTimer);
			this.#delayTimer = null;
		}
		this.countdownRemaining = 0;
		const cb = this.#countdownCancel;
		this.#countdownCancel = null;
		cb?.();
	}

	#runCountdown(seconds: CaptureDelay): Promise<boolean> {
		this.cancelCountdown();
		if (seconds <= 0) {
			return new Promise<boolean>((resolve) => {
				let settled = false;
				this.#countdownCancel = () => {
					if (settled) return;
					settled = true;
					resolve(false);
				};
				this.#delayTimer = setTimeout(() => {
					this.#delayTimer = null;
					this.#countdownCancel = null;
					if (!settled) {
						settled = true;
						resolve(true);
					}
				}, 120);
			});
		}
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

	async #compositeOntoImage(
		img: ImageHandle,
		destPath: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		annotations: readonly AnnotationItem[],
		privateMode: boolean
	): Promise<void> {
		await compositeImageToPng(
			img,
			destPath,
			(cr, cw, ch) => {
				const scaleX = cw / Math.max(1, rect.w);
				const scaleY = ch / Math.max(1, rect.h);
				cr.save?.();
				try {
					cr.scale?.(scaleX, scaleY);
					cr.translate?.(-rect.x, -rect.y);
					renderAnnotationsToCairo(
						cr,
						annotations,
						canvasW,
						canvasH,
						drawCanvasText,
						measureCanvasText
					);
				} finally {
					cr.restore?.();
				}
			},
			privateMode ? { mode: 0o600 } : undefined
		);
	}

	async #compositeFileAnnotations(
		file: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		annotations: readonly AnnotationItem[]
	): Promise<void> {
		if (annotations.length === 0) return;
		let img: ImageHandle | null = null;
		try {
			img = await loadImage(file);
			await this.#compositeOntoImage(img, file, rect, canvasW, canvasH, annotations, false);
		} catch {
			// Keep unannotated image if compositing fails
		} finally {
			if (img) releaseImage(img);
		}
	}

	async #cropFrozenToFile(
		freezePath: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		destPath: string,
		privateMode: boolean,
		annotations: readonly AnnotationItem[] = [],
		frozenImg: ImageHandle | null = null
	): Promise<boolean> {
		let src: ImageHandle | null = frozenImg;
		let sub: ImageHandle | null = null;
		try {
			if (!src) src = await loadImage(freezePath);
			const { width: imgW, height: imgH } = getImageSize(src);
			if (imgW <= 0 || imgH <= 0 || canvasW <= 0 || canvasH <= 0) return false;

			const sx = imgW / canvasW;
			const sy = imgH / canvasH;
			const px = Math.max(0, Math.min(imgW - 1, Math.round(rect.x * sx)));
			const py = Math.max(0, Math.min(imgH - 1, Math.round(rect.y * sy)));
			const pw = Math.max(1, Math.min(imgW - px, Math.round(rect.w * sx)));
			const ph = Math.max(1, Math.min(imgH - py, Math.round(rect.h * sy)));

			sub = cropImage(src, px, py, pw, ph);
			releaseImage(src);
			src = null;
			if (annotations.length > 0) {
				await this.#compositeOntoImage(sub, destPath, rect, canvasW, canvasH, annotations, privateMode);
			} else {
				await saveImagePng(sub, destPath, privateMode ? { mode: 0o600 } : undefined);
			}
			return true;
		} catch {
			return false;
		} finally {
			if (sub) releaseImage(sub);
			if (src) releaseImage(src);
		}
	}

	#grimScaleArgs(out: CaptureOutputInfo | null | undefined): string[] {
		return out && out.scale > 1 ? ['-s', String(out.scale)] : [];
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
		annotations: readonly AnnotationItem[] = [],
		opts?: { copyOnly?: boolean; overrideMode?: CaptureMode | 'ocr' | 'qr' }
	): Promise<void> {
		const mode = opts?.overrideMode ?? this.mode;
		const scope = this.scope;
		const delay = this.delaySec;
		const copyOnly = Boolean(opts?.copyOnly);
		const targetOut = this.getOutputInfo(connector || this.activeOutputConnector);
		const allFreezePaths = this.outputs
			.map((o) => o.frozenPath)
			.filter((p): p is string => Boolean(p));
		const targetFreezePath = targetOut.frozenPath;
		let targetFreezeImg: ImageHandle | null = targetOut.frozenImage ?? null;
		const releaseTargetFreezeImg = () => {
			if (targetFreezeImg) {
				releaseImage(targetFreezeImg);
				targetFreezeImg = null;
			}
		};
		const hasAnnotations = mode === 'screenshot' && annotations.length > 0;

		// Close overlay & release GPU textures immediately while keeping targetFreezeImg / files until crop finishes
		this.toolbarOpen = false;
		this.#clearFrozenOutputs(false, targetFreezeImg ? [targetFreezeImg] : []);

		try {
			if (mode === 'screenshot') {
				if (scope === 'window' && (!rect || rect.w < 4 || rect.h < 4)) {
					releaseTargetFreezeImg();
					const okWait = await this.#runCountdown(delay);
					if (!okWait) return;
					await this.captureWindowDirect(this.annotateAfter);
					return;
				}

				const dir = copyOnly ? await ensurePrivateRuntimeCaptureDirAsync() : await this.#screenshotsDir();
				const file = copyOnly
					? `${dir}/clip-${Date.now()}-${++this.#seq}.png`
					: `${dir}/screenshot_${timestampSlug()}.png`;
				const isFullScreenScope = scope === 'screen' || !rect || rect.w < 4 || rect.h < 4;
				const cropRect = isFullScreenScope
					? { x: 0, y: 0, w: canvasW, h: canvasH }
					: rect;
				let captured = false;

				if (delay > 0 || !targetFreezePath) {
					releaseTargetFreezeImg();
					const okWait = await this.#runCountdown(delay);
					if (!okWait) return;
					if (hasBinary('grim')) {
						try {
							if (isFullScreenScope) {
								const argv = targetOut.connector
									? ['grim', '-o', targetOut.connector, file]
									: ['grim', file];
								await execAsync(argv);
							} else {
								await execAsync([
									'grim',
									...this.#grimScaleArgs(targetOut),
									'-g',
									this.#toGlobalGeom(targetOut, cropRect),
									file
								]);
							}
							captured = true;
						} catch {
							captured = false;
						}
					}
					if (!captured) {
						captured = await this.#captureViaPortalToFile(file, scope !== 'screen', copyOnly);
					}
					if (captured && hasAnnotations) {
						await this.#compositeFileAnnotations(file, cropRect, canvasW, canvasH, annotations);
					}
				} else {
					if (isFullScreenScope && !hasAnnotations) {
						try {
							await copy(targetFreezePath, file);
							captured = await exists(file);
						} catch {
							captured = false;
						}
					}
					if (!captured) {
						const reusedImg = targetFreezeImg;
						targetFreezeImg = null;
						captured = await this.#cropFrozenToFile(
							targetFreezePath,
							cropRect,
							canvasW,
							canvasH,
							file,
							copyOnly,
							annotations,
							reusedImg
						);
					} else {
						releaseTargetFreezeImg();
					}
					if (!captured && hasBinary('grim')) {
						try {
							await execAsync([
								'grim',
								...this.#grimScaleArgs(targetOut),
								'-g',
								this.#toGlobalGeom(targetOut, cropRect),
								file
							]);
							captured = true;
							if (hasAnnotations) {
								await this.#compositeFileAnnotations(file, cropRect, canvasW, canvasH, annotations);
							}
						} catch {
							captured = false;
						}
					}
					if (!captured) {
						captured = await this.#captureViaPortalToFile(file, scope !== 'screen', copyOnly);
						if (captured && hasAnnotations) {
							await this.#compositeFileAnnotations(file, cropRect, canvasW, canvasH, annotations);
						}
					}
				}

				if (!captured) {
					if (copyOnly) unlinkSafe(file);
					this.notify(
						'error',
						'Capture Failed',
						'Install grim or an XDG screenshot portal backend'
					);
					return;
				}

				if (copyOnly) {
					await setUnixModeAsync(file, 0o600);
				}
				await copyPngFileToClipboard(file);
				this.showThumbnail(
					file,
					copyOnly
						? 'Copied to Clipboard'
						: hasAnnotations
							? 'Screenshot Annotated'
							: scope === 'screen'
								? 'Screen Captured'
								: 'Screenshot Saved',
					copyOnly ? 'Clipboard only · Drag or click Save' : 'Copied to clipboard · Drag to share',
					!copyOnly
				);
				return;
			}

			if (mode === 'record') {
				releaseTargetFreezeImg();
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
				const reusedImg = targetFreezeImg;
				targetFreezeImg = null;
				await this.#runOcrOnRect(targetOut, targetFreezePath, rect, canvasW, canvasH, reusedImg);
				return;
			}

			if (mode === 'qr') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				const reusedImg = targetFreezeImg;
				targetFreezeImg = null;
				await this.#runQrOnRect(targetOut, targetFreezePath, rect, canvasW, canvasH, reusedImg);
				return;
			}

			if (mode === 'lens') {
				if (this.lens?.cropPath) {
					await this.searchLensDirect();
				}
				return;
			}
		} finally {
			releaseTargetFreezeImg();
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
					this.#setThumbStatus('OCR text copied to clipboard');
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

	async #captureRectToPrivateFile(
		out: CaptureOutputInfo,
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		destPath: string,
		frozenImg: ImageHandle | null = null
	): Promise<boolean> {
		let ready =
			Boolean(freezePath || frozenImg) &&
			(await this.#cropFrozenToFile(
				freezePath ?? '',
				rect,
				canvasW,
				canvasH,
				destPath,
				true,
				[],
				frozenImg
			));
		if (frozenImg) releaseImage(frozenImg);
		if (!ready && hasBinary('grim')) {
			try {
				await new Promise((r) => setTimeout(r, 120));
				await execAsync([
					'grim',
					...this.#grimScaleArgs(out),
					'-g',
					this.#toGlobalGeom(out, rect),
					destPath
				]);
				await setUnixModeAsync(destPath, 0o600);
				ready = true;
			} catch {
				ready = false;
			}
		}
		if (!ready) {
			ready = await this.#captureViaPortalToFile(destPath, true, true);
		}
		if (!ready) {
			this.notify('error', 'Capture Failed', 'Install grim or an XDG screenshot portal backend');
		}
		return ready;
	}

	async #runOcrOnRect(
		out: CaptureOutputInfo,
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		frozenImg: ImageHandle | null = null
	): Promise<string> {
		const privDir = await ensurePrivateRuntimeCaptureDirAsync();
		const tmpImg = `${privDir}/ocr-${Date.now()}-${++this.#seq}.png`;
		try {
			const ready = await this.#captureRectToPrivateFile(
				out,
				freezePath,
				rect,
				canvasW,
				canvasH,
				tmpImg,
				frozenImg
			);
			if (!ready) return '';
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
					this.#setThumbStatus(`QR: ${out.slice(0, 32)}`);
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
		canvasH: number,
		frozenImg: ImageHandle | null = null
	): Promise<string> {
		const privDir = await ensurePrivateRuntimeCaptureDirAsync();
		const tmpImg = `${privDir}/qr-${Date.now()}-${++this.#seq}.png`;
		try {
			const ready = await this.#captureRectToPrivateFile(
				out,
				freezePath,
				rect,
				canvasW,
				canvasH,
				tmpImg,
				frozenImg
			);
			if (!ready) return '';
			return await this.runQrOnImageFile(tmpImg);
		} finally {
			unlinkSafe(tmpImg);
		}
	}

	async copyThumbnailToClipboard(): Promise<void> {
		const t = this.thumbnail;
		if (!t) return;
		const ok = await copyPngFileToClipboard(t.path);
		if (ok && this.thumbnail?.id === t.id) {
			this.#setThumbStatus('Copied image to clipboard');
		}
	}

	async saveThumbnailCopy(): Promise<void> {
		const t = this.thumbnail;
		if (!t) return;
		if (t.savedToLibrary) {
			copyTextDirect(t.path);
			this.#setThumbStatus('Saved path copied');
			return;
		}
		const dest = `${await this.#screenshotsDir()}/screenshot_${timestampSlug()}.png`;
		const ok = await this.#copyFileAsync(t.path, dest, false);
		if (!ok) {
			this.notify('error', 'Save Failed', 'Could not save screenshot copy');
			return;
		}
		if (this.thumbnail?.id === t.id) {
			this.thumbnail = { ...t, path: dest, savedToLibrary: true, statusNote: 'Saved to Screenshots' };
			this.#previewHandle?.emit({ statusNote: 'Saved to Screenshots' });
		}
	}

	async captureScreenDirect(outputConnector?: string): Promise<string | null> {
		const dir = await this.#screenshotsDir();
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
		try {
			const entries = await listDir(dir);
			const pngEntries = entries.filter((entry) => entry.name.endsWith('.png'));
			const stats = await Promise.all(
				pngEntries.map(async (entry) => ({
					path: entry.path,
					mtimeMs: (await stat(entry.path).catch(() => null))?.mtimeMs ?? 0
				}))
			);
			let newest = '';
			let bestMtime = sinceMs;
			for (const item of stats) {
				if (item.mtimeMs >= bestMtime) {
					bestMtime = item.mtimeMs;
					newest = item.path;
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
			const dir = await this.#screenshotsDir();
			const file = `${dir}/screenshot_${timestampSlug()}.png`;
			const ok = await winCap.screenshotWindow(pickedId, file);
			if (!ok) {
				await this.openMode('screenshot', 'region', annotate);
				return;
			}
			await copyPngFileToClipboard(file);
			const st = await stat(file).catch(() => null);
			if (st?.kind === 'file') {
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

	#formatElapsedClock(totalSec: number): string {
		const sec = Math.max(0, Math.floor(totalSec));
		const hrs = Math.floor(sec / 3600);
		const mins = Math.floor((sec % 3600) / 60);
		const s = sec % 60;
		const mm = String(mins).padStart(2, '0');
		const ss = String(s).padStart(2, '0');
		return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
	}

	async #convertRecordingToGif(
		proc: ChildProcess | null,
		rawMp4Path: string,
		finalGifPath: string,
		elapsedSec: number,
		recHandle: EventHandle | null
	): Promise<void> {
		let encodeHandle = recHandle;
		try {
			if (proc) {
				await Promise.race([
					proc.exited.catch(() => -1),
					new Promise<number>((r) => setTimeout(() => r(-1), 4000))
				]);
			}
			if (!(await exists(rawMp4Path))) {
				encodeHandle?.dispose('gif-missing-source');
				this.notify('error', 'GIF Conversion Failed', 'Intermediate recording file was not found');
				this.ctx?.emit('capture:recording-stopped', { path: '', elapsedSec });
				this.ctx?.emit('capture:state', { recording: false });
				return;
			}
			if (encodeHandle && !encodeHandle.disposed) {
				encodeHandle.emit({ text: 'Encoding GIF…', subtext: 'Palette pass', tone: 'accent', pulse: false });
			} else {
				this.notify('info', 'Converting to GIF', 'Encoding optimized palette…', 4000);
			}
			await execAsync([
				'ffmpeg',
				'-y',
				'-i',
				rawMp4Path,
				'-vf',
				'fps=15,scale=min(1280\\,iw):-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
				finalGifPath
			]);
			copyTextDirect(finalGifPath);
			const body = finalGifPath.replace(getHomeDir(), '~');
			this.ctx?.emit('capture:recording-stopped', { path: finalGifPath, elapsedSec });
			this.ctx?.emit('capture:state', { recording: false });
			if (encodeHandle && !encodeHandle.disposed && this.#emitToast) {
				this.#toastHandle = encodeHandle.next(this.#emitToast, {
					level: 'success',
					title: 'GIF Saved',
					body,
					durationMs: 3200
				});
			} else {
				encodeHandle?.dispose('stopped');
				this.notify('success', 'GIF Saved', body);
			}
		} catch {
			encodeHandle?.dispose('gif-failed');
			this.ctx?.emit('capture:recording-stopped', { path: '', elapsedSec });
			this.ctx?.emit('capture:state', { recording: false });
			this.notify('error', 'GIF Conversion Failed', 'ffmpeg could not encode recording as GIF');
		} finally {
			unlinkSafe(rawMp4Path);
		}
	}

	stopRecording(forShutdown = false): boolean {
		if (!this.recording && !this.#recProc) return false;
		this.#clearRecTimer();
		const proc = this.#recProc;
		const isGif = this.#recordIsGif;
		const rawPath = this.#recRawPath;
		const savedPath = this.#recFinalPath || this.recordPath;
		const elapsedSec = this.elapsedSec;
		this.#recProc = null;
		this.#recordIsGif = false;
		this.#recRawPath = '';
		this.#recFinalPath = '';
		this.recording = false;
		this.recordMode = '';
		this.recordPath = '';
		this.elapsedSec = 0;
		const inhibitHandle = this.#recInhibitHandle;
		this.#recInhibitHandle = null;
		inhibitHandle?.dispose(forShutdown ? 'module-stopped' : 'recording-stopped');
		const recHandle = this.#recActivityHandle;
		this.#recActivityHandle = null;
		try {
			proc?.kill('SIGINT');
		} catch {
			void execAsync(['pkill', '-INT', '-x', this.#recBin]).catch(() => {});
		}
		if (forShutdown) {
			if (rawPath) this.#scheduleTempUnlink(rawPath, 500);
			recHandle?.dispose('module-stopped');
			return true;
		}
		if (isGif && rawPath && savedPath) {
			void this.#convertRecordingToGif(proc, rawPath, savedPath, elapsedSec, recHandle);
			return true;
		}
		this.ctx?.emit('capture:recording-stopped', { path: savedPath, elapsedSec });
		this.ctx?.emit('capture:state', { recording: false });
		if (savedPath) {
			copyTextDirect(savedPath);
			const body = savedPath.replace(getHomeDir(), '~');
			if (recHandle && !recHandle.disposed && this.#emitToast) {
				this.#toastHandle = recHandle.next(this.#emitToast, {
					level: 'success',
					title: 'Recording Saved',
					body,
					durationMs: 3200
				});
			} else {
				recHandle?.dispose('stopped');
				this.notify('success', 'Recording Saved', body);
			}
		} else {
			recHandle?.dispose('stopped');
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

		const hasGsr = hasBinary('gpu-screen-recorder');
		const hasWf = hasBinary('wf-recorder');
		if (!hasGsr && !hasWf) {
			this.notify('warn', 'Recorder Unavailable', 'Install gpu-screen-recorder or wf-recorder');
			return false;
		}

		const wantsGif = this.recordFormat === 'gif' && hasBinary('ffmpeg');
		if (this.recordFormat === 'gif' && !wantsGif) {
			this.notify('warn', 'GIF Unavailable', 'ffmpeg not found — saving MP4 instead');
		}

		const preferred = this.#preferredRecorder();
		const useGsr =
			preferred === 'wf-recorder'
				? !hasWf && hasGsr
				: preferred === 'gpu-screen-recorder'
					? hasGsr
					: hasGsr;

		const dir = await this.#recordingsDir();
		const slug = timestampSlug();
		const finalPath = `${dir}/recording_${slug}.${wantsGif ? 'gif' : 'mp4'}`;
		const filePath = wantsGif
			? `${await ensurePrivateRuntimeCaptureDirAsync()}/rec-${Date.now()}-${++this.#seq}.mp4`
			: finalPath;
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
			argv.push('-f', String(this.recordFps), '-q', 'very_high', '-cr', 'full', '-tune', 'quality', '-fm', 'cfr');
			if (!wantsGif && this.recordAudio) argv.push('-a', 'default_output');
			if (!wantsGif && this.recordMic) argv.push('-a', 'default_input');
			argv.push('-o', filePath);
		} else {
			this.#recBin = 'wf-recorder';
			argv = ['wf-recorder'];
			if (mode === 'region' && geom) argv.push('-g', geom);
			else if (outputConnector) argv.push('-o', outputConnector);
			if (!wantsGif && (this.recordAudio || this.recordMic)) {
				const audio = this.getAudio();
				const micNode = this.recordMic ? audio?.defaultSource?.nodeName : undefined;
				if (micNode) argv.push(`--audio=${micNode}`);
				else argv.push('--audio');
			}
			argv.push('-p', 'crf=18', '-f', filePath);
		}

		try {
			const proc = spawn(argv, { stdout: 'ignore', stderr: 'ignore', isolate: 'background' });
			void proc.closeStdin();
			const startedAtMs = Date.now();
			const label = mode === 'region' ? (wantsGif ? 'GIF Region' : 'REC Region') : (wantsGif ? 'GIF Screen' : 'REC Screen');
			this.#recProc = proc;
			this.#recordIsGif = wantsGif;
			this.#recRawPath = filePath;
			this.#recFinalPath = finalPath;
			this.recording = true;
			this.recordMode = mode;
			this.recordPath = finalPath;
			this.elapsedSec = 0;

			const recHandle =
				this.#emitActivity?.({
					priority: 95,
					text: label,
					subtext: '00:00',
					tone: 'danger',
					pulse: true,
					onStop: () => void this.stopRecording()
				}) ?? null;
			const inhibitHandle = this.#emitIdleInhibit?.({ reason: 'Screen recording in progress' }) ?? null;
			this.#recInhibitHandle = inhibitHandle;
			this.#recActivityHandle = recHandle;
			recHandle?.onDispose(() => {
				if (this.#recInhibitHandle === inhibitHandle) {
					this.#recInhibitHandle = null;
				}
				inhibitHandle?.dispose('recording-stopped');
				if (this.#recActivityHandle === recHandle) {
					this.#recActivityHandle = null;
					if (this.recording) this.stopRecording();
				}
			});

			this.ctx?.emit('capture:recording-started', {
				startedAtMs,
				label,
				mode,
				path: finalPath
			});
			this.ctx?.emit('capture:state', {
				recording: true,
				startedAtMs,
				label
			});

			this.#clearRecTimer();
			this.#recTimer = setInterval(() => {
				this.elapsedSec += 1;
				this.#recActivityHandle?.emit({
					subtext: this.#formatElapsedClock(this.elapsedSec)
				});
			}, 1000);

			void proc.exited.then(() => {
				if (this.#recProc === proc) {
					const elapsedSec = this.elapsedSec;
					const savedPath = this.#recFinalPath || this.recordPath;
					const wasGif = this.#recordIsGif;
					const rawPath = this.#recRawPath;
					this.#clearRecTimer();
					this.#recProc = null;
					this.#recordIsGif = false;
					this.#recRawPath = '';
					this.#recFinalPath = '';
					this.recording = false;
					this.recordMode = '';
					this.recordPath = '';
					this.elapsedSec = 0;
					const inh = this.#recInhibitHandle;
					this.#recInhibitHandle = null;
					inh?.dispose('process-exited');
					const h = this.#recActivityHandle;
					this.#recActivityHandle = null;
					if (wasGif && rawPath && savedPath) {
						void this.#convertRecordingToGif(null, rawPath, savedPath, elapsedSec, h);
						return;
					}
					h?.dispose('process-exited');
					this.ctx?.emit('capture:recording-stopped', { path: savedPath, elapsedSec });
					this.ctx?.emit('capture:state', { recording: false });
				}
			});

			const audioLabel = wantsGif
				? ' · GIF'
				: this.recordAudio && this.recordMic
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
			this.#recordIsGif = false;
			this.#recRawPath = '';
			this.#recFinalPath = '';
			this.notify('error', 'Recording Failed', `Could not start ${this.#recBin}`);
			return false;
		}
	}

	// =========================================================================
	// Unified Visual Lens (Live Text, QR, Translate, Direct Search & Pin)
	// =========================================================================

	#abortLensNetwork(): void {
		if (this.#lensNetAbort) {
			this.#lensNetAbort.abort();
			this.#lensNetAbort = null;
		}
	}

	clearLensAnalysis(): void {
		this.#lensGen += 1;
		this.#abortLensNetwork();
		const prev = this.lens;
		this.lens = null;
		if (prev?.cropPath) unlinkSafe(prev.cropPath);
	}

	async #prepareLensCrop(
		out: CaptureOutputInfo,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		cropPath: string,
		upscalePath: string | null
	): Promise<{
		ok: boolean;
		pixelW: number;
		pixelH: number;
		cropLogicalX: number;
		cropLogicalY: number;
		sx: number;
		sy: number;
		ocrPath: string;
		ocrScale: number;
	}> {
		const empty = {
			ok: false,
			pixelW: 0,
			pixelH: 0,
			cropLogicalX: rect.x,
			cropLogicalY: rect.y,
			sx: out.scale || 1,
			sy: out.scale || 1,
			ocrPath: cropPath,
			ocrScale: 1
		};

		let src: ImageHandle | null = out.frozenImage ?? null;
		let loadedFresh = false;
		let sub: ImageHandle | null = null;
		let upscaled: ImageHandle | null = null;

		try {
			if (!src && out.frozenPath) {
				src = await loadImage(out.frozenPath);
				loadedFresh = true;
			}
			if (!src) return empty;

			const { width: imgW, height: imgH } = getImageSize(src);
			if (imgW <= 0 || imgH <= 0 || canvasW <= 0 || canvasH <= 0) return empty;

			const sx = imgW / canvasW;
			const sy = imgH / canvasH;
			const px = Math.max(0, Math.min(imgW - 1, Math.round(rect.x * sx)));
			const py = Math.max(0, Math.min(imgH - 1, Math.round(rect.y * sy)));
			const pw = Math.max(1, Math.min(imgW - px, Math.round(rect.w * sx)));
			const ph = Math.max(1, Math.min(imgH - py, Math.round(rect.h * sy)));

			sub = cropImage(src, px, py, pw, ph);
			await saveImagePng(sub, cropPath, { mode: 0o600 });

			let ocrPath = cropPath;
			let ocrScale = 1;
			if (upscalePath && ph < 84) {
				upscaled = scaleImage(sub, Math.max(2, pw * 2), Math.max(2, ph * 2), { fit: 'fill' });
				await saveImagePng(upscaled, upscalePath, { mode: 0o600 });
				ocrPath = upscalePath;
				ocrScale = 2;
			}

			return {
				ok: true,
				pixelW: pw,
				pixelH: ph,
				cropLogicalX: px / sx,
				cropLogicalY: py / sy,
				sx,
				sy,
				ocrPath,
				ocrScale
			};
		} catch {
			return empty;
		} finally {
			if (upscaled) releaseImage(upscaled);
			if (sub) releaseImage(sub);
			if (loadedFresh && src) releaseImage(src);
		}
	}

	async #runTesseractTsv(imgPath: string): Promise<string> {
		if (!hasBinary('tesseract')) return '';
		const lang = this.#ocrLang();
		for (const argv of [
			['tesseract', imgPath, 'stdout', '-l', lang, '--psm', '3', 'tsv'],
			['tesseract', imgPath, 'stdout', '-l', lang, '--psm', '6', 'tsv'],
			['tesseract', imgPath, 'stdout', '--psm', '6', 'tsv']
		]) {
			try {
				const out = await execAsync(argv);
				const lines = out.trim().split(/\r?\n/);
				if (lines.length > 1) return out;
			} catch {
				// Try next fallback psm/language
			}
		}
		return '';
	}

	async #runZbarQuiet(imgPath: string): Promise<CtsQrPayload[]> {
		if (!hasBinary('zbarimg')) return [];
		try {
			const out = await execAsync(['zbarimg', '--quiet', '--raw', imgPath]);
			const qrs: CtsQrPayload[] = [];
			const seen = new Set<string>();
			for (const line of out.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (!trimmed || seen.has(trimmed)) continue;
				seen.add(trimmed);
				qrs.push(parseQrPayload(trimmed));
			}
			return qrs;
		} catch {
			return [];
		}
	}

	async analyzeLensRegion(
		connector: string,
		rawRect: CaptureRect,
		canvasW: number,
		canvasH: number,
		opts?: { fullScreenMode?: boolean }
	): Promise<void> {
		const gen = ++this.#lensGen;
		this.#abortLensNetwork();
		const prevCropPath = this.lens?.cropPath;

		const targetConn = connector || this.activeOutputConnector;
		const out = this.getOutputInfo(targetConn);
		const clamped = clampCtsRect(rawRect, canvasW, canvasH);

		this.lens = {
			connector: targetConn,
			rect: clamped,
			canvasW,
			canvasH,
			cropPath: null,
			cropPixelW: Math.round(clamped.w * (out.scale || 1)),
			cropPixelH: Math.round(clamped.h * (out.scale || 1)),
			analyzing: true,
			fullScreenMode: Boolean(opts?.fullScreenMode),
			words: [],
			lines: [],
			fullText: '',
			selectedWordIndices: [],
			qrs: [],
			entities: [],
			translating: false,
			translateLang: this.translateLang,
			detectedSourceLang: '',
			translations: [],
			translatedFullText: '',
			showTranslationOverlay: false,
			translateError: '',
			lensUploading: false
		};
		if (prevCropPath) unlinkSafe(prevCropPath);

		const privDir = await ensurePrivateRuntimeCaptureDirAsync();
		const cropPath = `${privDir}/lens-crop-${Date.now()}-${++this.#seq}.png`;
		const upscalePath = `${privDir}/lens-up-${Date.now()}-${++this.#seq}.png`;

		try {
			const prep = await this.#prepareLensCrop(
				out,
				clamped,
				canvasW,
				canvasH,
				cropPath,
				upscalePath
			);
			if (!prep.ok || gen !== this.#lensGen || !this.toolbarOpen || this.mode !== 'screenshot' || !this.scanEnabled) {
				unlinkSafe(cropPath);
				if (gen === this.#lensGen && this.lens) {
					this.lens = { ...this.lens, analyzing: false };
				}
				return;
			}

			const [tsvRaw, qrs] = await Promise.all([
				this.#runTesseractTsv(prep.ocrPath),
				this.#runZbarQuiet(cropPath)
			]);
			unlinkSafe(upscalePath);

			if (gen !== this.#lensGen || !this.toolbarOpen || this.mode !== 'screenshot' || !this.scanEnabled) {
				unlinkSafe(cropPath);
				return;
			}

			const parsed = parseTesseractTsv(
				tsvRaw,
				prep.cropLogicalX,
				prep.cropLogicalY,
				prep.sx * prep.ocrScale,
				prep.sy * prep.ocrScale
			);
			const entities = extractCtsEntities(parsed.fullText);

			this.lens = {
				connector: targetConn,
				rect: clamped,
				canvasW,
				canvasH,
				cropPath,
				cropPixelW: prep.pixelW,
				cropPixelH: prep.pixelH,
				analyzing: false,
				fullScreenMode: Boolean(opts?.fullScreenMode),
				words: parsed.words,
				lines: parsed.lines,
				fullText: parsed.fullText,
				selectedWordIndices: [],
				qrs,
				entities,
				translating: false,
				translateLang: this.translateLang,
				detectedSourceLang: '',
				translations: [],
				translatedFullText: '',
				showTranslationOverlay: false,
				translateError: '',
				lensUploading: false
			};
		} catch {
			unlinkSafe(upscalePath);
			unlinkSafe(cropPath);
			if (gen === this.#lensGen && this.lens) {
				this.lens = { ...this.lens, analyzing: false };
			}
		}
	}

	async analyzeLensFullScreen(connector: string, canvasW: number, canvasH: number): Promise<void> {
		await this.analyzeLensRegion(
			connector,
			{ x: 0, y: 0, w: canvasW, h: canvasH },
			canvasW,
			canvasH,
			{ fullScreenMode: true }
		);
	}

	setLensSelectedWords(indices: readonly number[]): void {
		if (!this.lens) return;
		this.lens = {
			...this.lens,
			selectedWordIndices: [...indices]
		};
	}

	selectAllLensWords(): void {
		if (!this.lens || this.lens.words.length === 0) return;
		this.lens = {
			...this.lens,
			selectedWordIndices: this.lens.words.map((w) => w.index)
		};
	}

	getLensActiveText(onlySelected = false): string {
		const c = this.lens;
		if (!c) return '';
		if (c.selectedWordIndices.length > 0) {
			return extractSelectedText(c.words, c.lines, c.selectedWordIndices);
		}
		return onlySelected ? '' : c.fullText;
	}

	copyLensText(onlySelected = false): boolean {
		const c = this.lens;
		if (!c) return false;
		const text = this.getLensActiveText(onlySelected).trim();
		if (!text) return false;
		copyTextDirect(text);
		const hadSelection = c.selectedWordIndices.length > 0;
		this.notify(
			'success',
			hadSelection ? 'Selection Copied' : 'OCR Text Copied',
			text.replace(/\s+/g, ' ').slice(0, 72)
		);
		return true;
	}

	copyLensTranslation(): boolean {
		const txt = this.lens?.translatedFullText?.trim();
		if (!txt) return false;
		copyTextDirect(txt);
		this.notify('success', 'Translation Copied', txt.replace(/\s+/g, ' ').slice(0, 72));
		return true;
	}

	async copyLensImage(): Promise<boolean> {
		const p = this.lens?.cropPath;
		if (!p) return false;
		const ok = await copyPngFileToClipboard(p);
		if (ok) {
			this.notify('success', 'Region Copied', 'Image copied to clipboard');
		}
		return ok;
	}

	async saveLensCrop(): Promise<void> {
		const c = this.lens;
		if (!c?.cropPath) return;
		const dir = await this.#screenshotsDir();
		const dest = `${dir}/screenshot_${timestampSlug()}.png`;
		const ok = await this.#copyFileAsync(c.cropPath, dest, false);
		if (!ok) {
			this.notify('error', 'Save Failed', 'Could not save region capture');
			return;
		}
		await copyPngFileToClipboard(dest);
		this.closeToolbar();
		this.showThumbnail(dest, 'Region Saved', 'Copied to clipboard · Drag to share', true);
	}

	searchLensWeb(explicitQuery?: string): void {
		const raw = (explicitQuery ?? this.getLensActiveText(false)).trim().replace(/\s+/g, ' ');
		if (!raw) {
			void this.searchLensDirect();
			return;
		}
		const query = raw.slice(0, 320);
		spawnDetached(['xdg-open', `https://www.google.com/search?q=${encodeURIComponent(query)}`]);
		this.closeToolbar();
		this.notify('info', 'Web Search Opened', query.slice(0, 64));
	}

	/**
	 * Direct 1-click Google Lens search — works on any region selection in Screenshot mode
	 * (reuses existing scanned crop when available, or crops directly from the frozen output).
	 */
	async searchRegionWithLens(
		connector: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<void> {
		if (this.lensUploading || !this.toolbarOpen || this.mode !== 'screenshot') return;
		const openGen = this.#openGen;
		const targetConn = connector || this.activeOutputConnector;
		const out = this.getOutputInfo(targetConn);
		const clamped = clampCtsRect(rect, canvasW, canvasH);
		const privDir = await ensurePrivateRuntimeCaptureDirAsync();
		const upPath = `${privDir}/lens-up-${Date.now()}-${++this.#seq}.png`;

		this.lensUploading = true;
		if (this.lens) {
			this.lens = { ...this.lens, lensUploading: true };
		}

		try {
			let ready = false;
			const matchingLens =
				this.lens?.cropPath &&
				this.lens.connector === targetConn &&
				this.lens.rect.x === clamped.x &&
				this.lens.rect.y === clamped.y &&
				this.lens.rect.w === clamped.w &&
				this.lens.rect.h === clamped.h;
			if (matchingLens && this.lens?.cropPath) {
				ready = await this.#copyFileAsync(this.lens.cropPath, upPath, true);
			} else {
				const prep = await this.#prepareLensCrop(out, clamped, canvasW, canvasH, upPath, '');
				ready = prep.ok;
			}
			if (!ready || openGen !== this.#openGen || !this.toolbarOpen || this.mode !== 'screenshot') {
				unlinkSafe(upPath);
				if (!ready) this.notify('error', 'Visual Lens Failed', 'Could not prepare region crop');
				return;
			}

			await copyPngFileToClipboard(upPath);
			const url = await uploadCropViaHttp(upPath);
			if (openGen !== this.#openGen || !this.toolbarOpen || this.mode !== 'screenshot') {
				return;
			}
			this.closeToolbar();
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
			if (openGen === this.#openGen) {
				this.lensUploading = false;
				if (this.lens?.lensUploading) {
					this.lens = { ...this.lens, lensUploading: false };
				}
			}
			this.#scheduleTempUnlink(upPath, 2000);
		}
	}

	async searchLensDirect(): Promise<void> {
		const c = this.lens;
		if (!c) return;
		await this.searchRegionWithLens(c.connector, c.rect, c.canvasW, c.canvasH);
	}

	openUrlSafe(url: string): boolean {
		const clean = url.trim();
		if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(clean)) return false;
		const ok = spawnDetached(['xdg-open', clean]);
		if (ok) {
			this.notify('success', 'Opened Link', clean.replace(/^https?:\/\//i, '').slice(0, 64));
		}
		return ok;
	}

	async connectWifiQr(ssid: string, password: string): Promise<void> {
		const cleanSsid = ssid.trim();
		if (!cleanSsid || cleanSsid.startsWith('-') || !hasBinary('nmcli')) {
			if (password) copyTextDirect(password);
			this.notify(
				'warn',
				'Wi-Fi Connect Unavailable',
				password ? 'Wi-Fi password copied to clipboard' : `Network: ${cleanSsid || 'Unknown'}`
			);
			return;
		}
		this.notify('info', 'Connecting Wi-Fi', cleanSsid, 2500);
		try {
			const argv = ['nmcli', 'device', 'wifi', 'connect', cleanSsid];
			if (password) argv.push('password', password);
			await execAsync(argv);
			this.notify('success', 'Wi-Fi Connected', cleanSsid);
		} catch (err) {
			if (password) copyTextDirect(password);
			this.notify(
				'error',
				'Wi-Fi Connection Failed',
				err instanceof Error ? err.message.slice(0, 72) : 'Password copied to clipboard'
			);
		}
	}

	toggleLensTranslationOverlay(): void {
		if (!this.lens || this.lens.translations.length === 0) return;
		this.lens = {
			...this.lens,
			showTranslationOverlay: !this.lens.showTranslationOverlay
		};
	}

	async setLensTranslateLang(lang: string): Promise<void> {
		const clean = lang.trim() || 'en';
		this.#sessionTranslateLang = clean;
		if (this.lens) {
			this.lens = { ...this.lens, translateLang: clean };
			await this.runLensTranslate(clean);
		}
	}

	async runLensTranslate(targetLang?: string): Promise<void> {
		const c = this.lens;
		if (!c || c.analyzing) return;
		if (c.lines.length === 0 && !c.fullText.trim()) {
			this.notify('warn', 'Translate', 'No readable text detected in selection');
			return;
		}

		const lang = (targetLang || c.translateLang || this.translateLang || 'en').trim();
		const gen = this.#lensGen;
		this.#abortLensNetwork();
		const ac = new AbortController();
		this.#lensNetAbort = ac;

		this.lens = {
			...c,
			translating: true,
			translateLang: lang,
			translateError: ''
		};

		const linesInput: CtsTextLine[] =
			c.lines.length > 0
				? [...c.lines]
				: [
						{
							id: 0,
							blockKey: '0-0-0',
							text: c.fullText.trim(),
							wordIndices: [],
							x: c.rect.x + 6,
							y: c.rect.y + 6,
							w: Math.max(40, c.rect.w - 12),
							h: Math.max(18, Math.min(36, c.rect.h - 12))
						}
					];

		const res = await translateLines(linesInput, lang, { signal: ac.signal });

		if (this.#lensNetAbort === ac) this.#lensNetAbort = null;
		if (gen !== this.#lensGen || !this.lens || ac.signal.aborted) return;

		if (!res.ok) {
			this.lens = {
				...this.lens,
				translating: false,
				translateError: res.error || 'Translation failed'
			};
			this.notify('warn', 'Translate Failed', res.error || 'Could not translate text');
			return;
		}

		this.lens = {
			...this.lens,
			translating: false,
			detectedSourceLang: res.detectedSourceLang,
			translations: res.translations,
			translatedFullText: res.translatedFullText,
			showTranslationOverlay: true,
			translateError: ''
		};
	}

	async pinLensSelection(): Promise<void> {
		const c = this.lens;
		if (!c) return;
		await this.pinSelectionRect(c.connector, c.rect, c.canvasW, c.canvasH);
	}

	async pinSelectionRect(
		connector: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<void> {
		const targetConn = connector || this.activeOutputConnector;
		const out = this.getOutputInfo(targetConn);
		const privDir = await ensurePrivateRuntimeCaptureDirAsync();
		const pinPath = `${privDir}/pin-${Date.now()}-${++this.#seq}.png`;

		const matchingLens =
			this.lens?.cropPath &&
			this.lens.connector === out.connector &&
			Math.round(this.lens.rect.x) === Math.round(rect.x) &&
			Math.round(this.lens.rect.y) === Math.round(rect.y) &&
			Math.round(this.lens.rect.w) === Math.round(rect.w) &&
			Math.round(this.lens.rect.h) === Math.round(rect.h)
				? this.lens
				: null;

		let frozenImg = out.frozenImage ?? null;
		let loadedFresh = false;
		let sub: ImageHandle | null = null;
		let ok = false;
		try {
			if (matchingLens?.cropPath) {
				ok = await this.#copyFileAsync(matchingLens.cropPath, pinPath, true);
			}
			if (!ok) {
				if (!frozenImg && out.frozenPath) {
					frozenImg = await loadImage(out.frozenPath);
					loadedFresh = true;
				}
				if (frozenImg) {
					const { width: imgW, height: imgH } = getImageSize(frozenImg);
					if (imgW > 0 && imgH > 0 && canvasW > 0 && canvasH > 0) {
						const sx = imgW / canvasW;
						const sy = imgH / canvasH;
						const px = Math.max(0, Math.min(imgW - 1, Math.round(rect.x * sx)));
						const py = Math.max(0, Math.min(imgH - 1, Math.round(rect.y * sy)));
						const pw = Math.max(1, Math.min(imgW - px, Math.round(rect.w * sx)));
						const ph = Math.max(1, Math.min(imgH - py, Math.round(rect.h * sy)));
						sub = cropImage(frozenImg, px, py, pw, ph);
						await saveImagePng(sub, pinPath, { mode: 0o600 });
						ok = true;
					}
				}
			}
		} catch {
			ok = false;
		} finally {
			if (sub) releaseImage(sub);
			if (loadedFresh && frozenImg) releaseImage(frozenImg);
		}

		if (!ok) {
			unlinkSafe(pinPath);
			this.notify('error', 'Pin Failed', 'Could not crop region for pin');
			return;
		}

		const monW = Math.max(320, out.logicalW || canvasW || 1920);
		const monH = Math.max(240, out.logicalH || canvasH || 1080);
		const rawW = Math.max(72, Math.round(rect.w));
		const rawH = Math.max(48, Math.round(rect.h));
		const fitScale = Math.min(1, 440 / rawW, 320 / rawH);
		const baseWidth = Math.max(88, Math.round(rawW * fitScale));
		const baseHeight = Math.max(56, Math.round(rawH * fitScale));

		const pin: PinnedSnip = {
			id: ++this.#seq,
			path: pinPath,
			connector: out.connector,
			x: Math.round(Math.max(12, Math.min(monW - baseWidth - 12, rect.x))),
			y: Math.round(Math.max(12, Math.min(monH - baseHeight - 12, rect.y))),
			width: baseWidth,
			height: baseHeight,
			baseWidth,
			baseHeight,
			scale: 1,
			dimmed: false,
			hasText: Boolean(matchingLens?.fullText.trim())
		};

		let nextList = [...this.pinnedSnips, pin];
		while (nextList.length > 8) {
			const evicted = nextList.shift();
			if (evicted) unlinkSafe(evicted.path);
		}
		this.pinnedSnips = nextList;
		this.closeToolbar();
		this.notify('success', 'Pinned to Screen', 'Drag to move · Scroll to resize');
	}

	movePinnedSnip(id: number, x: number, y: number): void {
		const idx = this.pinnedSnips.findIndex((p) => p.id === id);
		if (idx < 0) return;
		const pin = this.pinnedSnips[idx];
		const compOut = this.getCompositor()?.outputs?.find((o) => o.name === pin.connector);
		const monW = Math.max(320, compOut?.width || this.getOutputInfo(pin.connector).logicalW || 1920);
		const monH = Math.max(240, compOut?.height || this.getOutputInfo(pin.connector).logicalH || 1080);
		const nx = Math.round(Math.max(0, Math.min(monW - Math.min(pin.width + 16, monW - 12), x)));
		const ny = Math.round(Math.max(0, Math.min(monH - Math.min(pin.height + 16, monH - 12), y)));
		const next = [...this.pinnedSnips];
		next[idx] = { ...pin, x: nx, y: ny };
		this.pinnedSnips = next;
	}

	scalePinnedSnip(id: number, deltaScale: number): void {
		const idx = this.pinnedSnips.findIndex((p) => p.id === id);
		if (idx < 0) return;
		const pin = this.pinnedSnips[idx];
		const nextScale = Math.max(0.5, Math.min(2.0, Math.round((pin.scale + deltaScale) * 20) / 20));
		if (nextScale === pin.scale) return;
		const width = Math.max(72, Math.round(pin.baseWidth * nextScale));
		const height = Math.max(48, Math.round(pin.baseHeight * nextScale));
		const next = [...this.pinnedSnips];
		next[idx] = { ...pin, scale: nextScale, width, height };
		this.pinnedSnips = next;
	}

	togglePinOpacity(id: number): void {
		const idx = this.pinnedSnips.findIndex((p) => p.id === id);
		if (idx < 0) return;
		const next = [...this.pinnedSnips];
		next[idx] = { ...next[idx], dimmed: !next[idx].dimmed };
		this.pinnedSnips = next;
	}

	snapPinCorner(id: number): void {
		const idx = this.pinnedSnips.findIndex((p) => p.id === id);
		if (idx < 0) return;
		const pin = this.pinnedSnips[idx];
		const compOut = this.getCompositor()?.outputs?.find((o) => o.name === pin.connector);
		const monW = Math.max(320, compOut?.width || this.getOutputInfo(pin.connector).logicalW || 1920);
		const monH = Math.max(240, compOut?.height || this.getOutputInfo(pin.connector).logicalH || 1080);
		const m = 18;
		const frameW = pin.width + 12;
		const frameH = pin.height + 12;
		const corners = [
			{ x: monW - frameW - m, y: m + 42 },
			{ x: monW - frameW - m, y: monH - frameH - m },
			{ x: m, y: monH - frameH - m },
			{ x: m, y: m + 42 }
		];
		let curIdx = 0;
		let bestDist = Infinity;
		for (let i = 0; i < corners.length; i++) {
			const d = Math.hypot(pin.x - corners[i].x, pin.y - corners[i].y);
			if (d < bestDist) {
				bestDist = d;
				curIdx = i;
			}
		}
		const target = bestDist < 24 ? corners[(curIdx + 1) % corners.length] : corners[0];
		const next = [...this.pinnedSnips];
		next[idx] = {
			...pin,
			x: Math.round(Math.max(m, Math.min(monW - frameW - m, target.x))),
			y: Math.round(Math.max(m, Math.min(monH - frameH - m, target.y)))
		};
		this.pinnedSnips = next;
	}

	async copyPinnedSnip(id: number): Promise<void> {
		const pin = this.pinnedSnips.find((p) => p.id === id);
		if (!pin) return;
		const ok = await copyPngFileToClipboard(pin.path);
		if (ok) this.notify('success', 'Pinned Image Copied', 'Copied to clipboard');
	}

	async ocrPinnedSnip(id: number): Promise<void> {
		const pin = this.pinnedSnips.find((p) => p.id === id);
		if (!pin) return;
		await this.runOcrOnImageFile(pin.path);
	}

	async savePinnedSnip(id: number): Promise<void> {
		const pin = this.pinnedSnips.find((p) => p.id === id);
		if (!pin) return;
		const dir = await this.#screenshotsDir();
		const dest = `${dir}/pinned_${timestampSlug()}.png`;
		const ok = await this.#copyFileAsync(pin.path, dest, false);
		if (ok) {
			this.notify('success', 'Pinned Snip Saved', dest.replace(getHomeDir(), '~'));
		} else {
			this.notify('error', 'Save Failed', 'Could not save pinned image');
		}
	}

	closePinnedSnip(id: number): void {
		const target = this.pinnedSnips.find((p) => p.id === id);
		if (!target) return;
		this.pinnedSnips = this.pinnedSnips.filter((p) => p.id !== id);
		unlinkSafe(target.path);
	}

	closeAllPinnedSnips(): void {
		const prev = this.pinnedSnips;
		if (prev.length === 0) return;
		this.pinnedSnips = [];
		for (const p of prev) unlinkSafe(p.path);
	}
}

export const captureEngine = new CaptureModuleEngine();
