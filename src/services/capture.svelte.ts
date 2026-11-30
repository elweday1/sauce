/**
 * Native Wayland One-Screen Capture Service — Screenshot, Record, OCR & Visual Lens.
 *
 * Each mode is its own dedicated one-screen interactive overlay (zero tabs, zero external `slurp` handoff):
 * - Static modes (`screenshot`, `ocr`, `lens`) snap a lossless full-resolution frozen frame via `grim`
 *   before mapping the fullscreen overlay so menus/tooltips/animations freeze in place and cropping
 *   via `GdkPixbuf.new_subpixbuf` is instantaneous (`0ms`).
 * - Live `record` mode opens a transparent live-through selection canvas so you adjust region,
 *   audio, mic, FPS, and timer on one screen, then starts `gpu-screen-recorder` / `wf-recorder` directly.
 */

import { copyToClipboard, execAsync, getGI } from 'svelte-gjs';
import { getHomeDir } from '../lib/theme.js';
import { shellConfig } from './config.svelte.ts';
import { toast } from './toast.svelte.ts';

export type CaptureMode = 'screenshot' | 'record' | 'ocr' | 'lens';
export type CaptureScope = 'region' | 'screen' | 'window';
export type CaptureDelay = 0 | 3 | 5;

export interface CaptureRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface OutputGeometry {
	name: string;
	logicalX: number;
	logicalY: number;
	logicalW: number;
	logicalH: number;
	scale: number;
}

function timestampSlug(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureDir(dir: string): void {
	try {
		getGI('GLib', '2.0')?.mkdir_with_parents?.(dir, 0o755);
	} catch {
		// ignore
	}
}

function unlinkSafe(path: string): void {
	if (!path) return;
	try {
		getGI('GLib', '2.0')?.unlink?.(path);
	} catch {
		// ignore
	}
}

function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

function expandHome(p: string): string {
	if (!p) return p;
	const home = getHomeDir();
	if (p === '~') return home;
	if (p.startsWith('~/')) return `${home}/${p.slice(2)}`;
	return p;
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

function openAnnotationEditor(file: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (GLib?.find_program_in_path?.('satty')) {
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
	if (GLib?.find_program_in_path?.('swappy')) {
		return spawnDetached(['swappy', '-f', file, '-o', file]);
	}
	toast.warn('Editor Unavailable', 'Install satty to annotate screenshots');
	return false;
}

function copyPngToClipboard(file: string): void {
	// Spawn detached so wl-copy's background clipboard daemon NEVER holds our stdout pipe open!
	spawnDetached(['bash', '-c', 'wl-copy --type image/png < "$1" >/dev/null 2>&1', '_', file]);
}

function copyTextToClipboard(text: string): void {
	// On Wayland, GTK's Gdk.Clipboard.set() silently fails once our LayerShell overlay closes
	// because no shell window holds Wayland seat focus. Detached `wl-copy` works regardless of focus!
	const GLib = getGI('GLib', '2.0');
	if (GLib?.find_program_in_path?.('wl-copy') && GLib?.file_set_contents) {
		const tmp = `/tmp/shell-clip-${Date.now()}-${Math.floor(Math.random() * 1e6)}.txt`;
		try {
			GLib.file_set_contents(tmp, text);
			if (
				spawnDetached([
					'bash',
					'-c',
					'wl-copy --type "text/plain;charset=utf-8" < "$1" >/dev/null 2>&1; rm -f "$1"',
					'_',
					tmp
				])
			) {
				return;
			}
		} catch {
			unlinkSafe(tmp);
		}
	}
	copyToClipboard(text);
}

async function uploadImageForLens(filePath: string): Promise<string> {
	// Try fast, IPv4-forced temporary image hosts that return direct HTTP 200 image/png URLs.
	const script = `
f="$1"
url=$(curl -4 -fsS --max-time 7 -F "files[]=@$f" "https://uguu.se/upload?output=text" 2>/dev/null | tr -d '\\r\\n' || true)
case "$url" in http://*|https://*) printf '%s' "$url"; exit 0;; esac

url=$(curl -4 -fsS --max-time 7 -F "reqtype=fileupload" -F "time=1h" -F "fileToUpload=@$f" "https://litterbox.catbox.moe/resources/internals/api.php" 2>/dev/null | tr -d '\\r\\n' || true)
case "$url" in http://*|https://*) printf '%s' "$url"; exit 0;; esac

json=$(curl -4 -fsS --max-time 7 -F "file=@$f" "https://tmpfiles.org/api/v1/upload" 2>/dev/null || true)
url=$(printf '%s' "$json" | sed -n 's/.*"url":"\\([^"]*\\)".*/\\1/p' | sed 's|https://tmpfiles.org/|https://tmpfiles.org/dl/|; s|http://tmpfiles.org/|https://tmpfiles.org/dl/|')
case "$url" in http://*|https://*) printf '%s' "$url"; exit 0;; esac

url=$(curl -4 -fsS --max-time 7 -F "file=@$f" "https://x0.at" 2>/dev/null | tr -d '\\r\\n' || true)
case "$url" in http://*|https://*) printf '%s' "$url"; exit 0;; esac
`;
	try {
		return (await execAsync(['bash', '-c', script, '_', filePath])).trim();
	} catch {
		return '';
	}
}

function findNewestScreenshot(dir: string, sinceMs: number): string | null {
	try {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File) return null;
		const folder = Gio.File.new_for_path(dir);
		const enumerator = folder.enumerate_children(
			'standard::name,time::modified',
			Gio.FileQueryInfoFlags.NONE,
			null
		);
		let bestPath: string | null = null;
		let bestMtime = sinceMs - 1000;
		let info: any;
		while ((info = enumerator.next_file(null)) !== null) {
			const name = String(info.get_name?.() ?? '');
			if (!name.toLowerCase().endsWith('.png')) continue;
			const dt = info.get_modification_date_time?.();
			const mtimeMs = dt ? Number(dt.to_unix()) * 1000 : 0;
			if (mtimeMs >= bestMtime) {
				bestMtime = mtimeMs;
				bestPath = `${dir}/${name}`;
			}
		}
		enumerator.close(null);
		return bestPath;
	} catch {
		return null;
	}
}

function readSingleMonitorSync(): OutputGeometry | null {
	try {
		const Gdk = getGI('Gdk', '4.0');
		const display = Gdk?.Display?.get_default?.();
		const monitors = display?.get_monitors?.();
		const count = Number(monitors?.get_n_items?.() ?? 0);
		if (count !== 1) return null;
		const mon = monitors.get_item(0);
		if (!mon) return null;
		const geo = mon.get_geometry?.();
		const scale = Number(mon.get_scale?.() ?? mon.get_scale_factor?.() ?? 1) || 1;
		return {
			name: String(mon.get_connector?.() ?? ''),
			logicalX: Number(geo?.x) || 0,
			logicalY: Number(geo?.y) || 0,
			logicalW: Number(geo?.width) || 1920,
			logicalH: Number(geo?.height) || 1080,
			scale
		};
	} catch {
		return null;
	}
}

async function queryFocusedOutput(): Promise<OutputGeometry> {
	const fast = readSingleMonitorSync();
	if (fast && fast.logicalW > 0 && fast.logicalH > 0) return fast;
	try {
		const raw = await execAsync(['niri', 'msg', '-j', 'focused-output']);
		const parsed = JSON.parse(raw);
		const logical = parsed?.logical ?? {};
		return {
			name: String(parsed?.name ?? ''),
			logicalX: Number(logical.x) || 0,
			logicalY: Number(logical.y) || 0,
			logicalW: Number(logical.width) || 1920,
			logicalH: Number(logical.height) || 1080,
			scale: Number(logical.scale) || 1
		};
	} catch {
		return { name: '', logicalX: 0, logicalY: 0, logicalW: 1920, logicalH: 1080, scale: 1 };
	}
}

export class CaptureService {
	// Active one-screen overlay state (non-tabbed: each IPC launches a focused mode)
	toolbarOpen = $state(false);
	mode = $state<CaptureMode>('screenshot');
	scope = $state<CaptureScope>('region');
	delaySec = $state<CaptureDelay>(0);
	annotateAfter = $state(false);
	recordAudio = $state(true);
	recordMic = $state(false);
	recordFps = $state<30 | 60>(60);

	// Frozen-frame state for static modes (`screenshot`, `ocr`, `lens`)
	frozenPath = $state<string | null>(null);
	frozenTexture = $state.raw<any>(null);
	outputGeo = $state<OutputGeometry>({
		name: '',
		logicalX: 0,
		logicalY: 0,
		logicalW: 1920,
		logicalH: 1080,
		scale: 1
	});

	// Live recording state
	recording = $state(false);
	recordMode = $state<'region' | 'screen' | ''>('');
	recordPath = $state('');
	elapsedSec = $state(0);

	elapsedFormatted = $derived.by(() => {
		const m = Math.floor(this.elapsedSec / 60);
		const s = this.elapsedSec % 60;
		return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
	});

	#recProc: any = null;
	#recBin: 'gpu-screen-recorder' | 'wf-recorder' = 'gpu-screen-recorder';
	#recTimer: ReturnType<typeof setInterval> | null = null;
	#opening = false;

	#clearTimer(): void {
		if (this.#recTimer) {
			clearInterval(this.#recTimer);
			this.#recTimer = null;
		}
	}

	#clearFrozenFrame(): void {
		this.frozenTexture = null;
		if (this.frozenPath) {
			unlinkSafe(this.frozenPath);
			this.frozenPath = null;
		}
	}

	#screenshotsDir(): string {
		const dir = expandHome(
			shellConfig.current.capture.screenshotsDir || `${getHomeDir()}/Pictures/Screenshots`
		);
		ensureDir(dir);
		return dir;
	}

	#recordingsDir(): string {
		const dir = expandHome(
			shellConfig.current.capture.recordingsDir || `${getHomeDir()}/Videos/Recordings`
		);
		ensureDir(dir);
		return dir;
	}

	/**
	 * Opens the one-screen interactive overlay directly in `targetMode` (no tabs!).
	 * For `record`: if already recording, stops immediately instead of reopening.
	 * For static modes (`screenshot`, `ocr`, `lens`): snaps an uncompressed (`-l 0`) frozen frame
	 * (~55ms) and preloads a GPU `Gdk.Texture` (~9ms) so the overlay opens instantaneously.
	 */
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
			this.#clearFrozenFrame();

			this.mode = targetMode;
			if (targetMode === 'screenshot') {
				this.annotateAfter = Boolean(initialAnnotate);
			}
			if (initialScope) {
				this.scope = initialScope;
			} else if (targetMode === 'ocr' || targetMode === 'lens') {
				this.scope = 'region';
			} else if (targetMode === 'record' && this.scope === 'window') {
				this.scope = 'region';
			}

			const out = await queryFocusedOutput();
			this.outputGeo = out;

			// Snap full-resolution frozen backdrop with `-l 0` (uncompressed PNG: ~55ms vs 386ms!)
			if (targetMode !== 'record') {
				const freezePath = `/tmp/shell-cap-freeze-${Date.now()}.png`;
				const argv = out.name
					? ['grim', '-l', '0', '-o', out.name, freezePath]
					: ['grim', '-l', '0', freezePath];
				try {
					await execAsync(argv);
					const GLib = getGI('GLib', '2.0');
					if (GLib?.file_test?.(freezePath, GLib.FileTest.IS_REGULAR)) {
						this.frozenPath = freezePath;
						try {
							const Gdk = getGI('Gdk', '4.0');
							if (Gdk?.Texture?.new_from_filename) {
								this.frozenTexture = Gdk.Texture.new_from_filename(freezePath);
							}
						} catch {
							this.frozenTexture = null;
						}
					}
				} catch {
					// Fallback cleanly to transparent live scrim if grim fails
				}
			}

			this.toolbarOpen = true;
		} finally {
			this.#opening = false;
		}
	}

	openToolbar(initialMode: CaptureMode = 'screenshot'): void {
		void this.openMode(initialMode);
	}

	closeToolbar(): void {
		this.toolbarOpen = false;
		this.#clearFrozenFrame();
	}

	toggleToolbar(initialMode?: CaptureMode): boolean {
		if (this.toolbarOpen && (!initialMode || this.mode === initialMode)) {
			this.closeToolbar();
			return false;
		}
		void this.openMode(initialMode ?? this.mode);
		return true;
	}

	cycleDelay(): CaptureDelay {
		this.delaySec = this.delaySec === 0 ? 3 : this.delaySec === 3 ? 5 : 0;
		return this.delaySec;
	}

	/**
	 * Losslessly crops a logical selection rect from the frozen full-res PNG using `GdkPixbuf`.
	 */
	#cropFrozenToFile(
		freezePath: string,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number,
		destPath: string
	): boolean {
		const GdkPixbuf = getGI('GdkPixbuf', '2.0');
		if (!GdkPixbuf?.Pixbuf?.new_from_file) return false;
		try {
			const src = GdkPixbuf.Pixbuf.new_from_file(freezePath);
			if (!src) return false;
			const imgW = src.get_width();
			const imgH = src.get_height();
			if (imgW <= 0 || imgH <= 0 || canvasW <= 0 || canvasH <= 0) return false;

			const sx = imgW / canvasW;
			const sy = imgH / canvasH;
			const px = Math.max(0, Math.min(imgW - 1, Math.round(rect.x * sx)));
			const py = Math.max(0, Math.min(imgH - 1, Math.round(rect.y * sy)));
			const pw = Math.max(1, Math.min(imgW - px, Math.round(rect.w * sx)));
			const ph = Math.max(1, Math.min(imgH - py, Math.round(rect.h * sy)));

			const sub = src.new_subpixbuf(px, py, pw, ph);
			if (!sub) return false;
			sub.savev(destPath, 'png', [], []);
			return true;
		} catch {
			return false;
		}
	}

	#toGlobalGeom(rect: CaptureRect): string {
		const gx = Math.round(this.outputGeo.logicalX + rect.x);
		const gy = Math.round(this.outputGeo.logicalY + rect.y);
		const gw = Math.max(2, Math.round(rect.w));
		const gh = Math.max(2, Math.round(rect.h));
		return `${gx},${gy} ${gw}x${gh}`;
	}

	async #waitDelay(hasOverlayVisible = true): Promise<void> {
		if (this.delaySec <= 0) {
			if (hasOverlayVisible) await sleep(130);
			return;
		}
		toast.info('Capture Countdown', `Capturing in ${this.delaySec}s…`);
		await sleep(this.delaySec * 1000);
	}

	/**
	 * Executes the active one-screen mode using the user's on-screen selection rect!
	 * Zero `slurp` handoff — everything happens cleanly in one step.
	 */
	async commitSelection(
		rect: CaptureRect | null,
		canvasW: number,
		canvasH: number,
		forceAnnotate = false
	): Promise<void> {
		const mode = this.mode;
		const scope = this.scope;
		const delay = this.delaySec;
		const annotate = forceAnnotate || this.annotateAfter;
		const freezePath = this.frozenPath;
		const outName = this.outputGeo.name;

		// Hide overlay immediately (keep freezePath alive until cropped!)
		this.toolbarOpen = false;
		this.frozenPath = null;
		this.frozenTexture = null;

		try {
			if (mode === 'screenshot') {
				if (scope === 'window') {
					await this.#waitDelay(true);
					await this.screenshotWindow(annotate);
					return;
				}

				const dir = this.#screenshotsDir();
				const file = `${dir}/screenshot_${timestampSlug()}${annotate ? '_edit' : ''}.png`;

				if (delay > 0 || !freezePath) {
					await this.#waitDelay(true);
					if (scope === 'screen' || !rect || rect.w < 4 || rect.h < 4) {
						const argv = outName ? ['grim', '-o', outName, file] : ['grim', file];
						await execAsync(argv);
					} else {
						const geom = this.#toGlobalGeom(rect);
						await execAsync(['grim', '-g', geom, file]);
					}
				} else {
					// 0ms lossless crop directly from frozen frame!
					const cropRect =
						scope === 'screen' || !rect || rect.w < 4 || rect.h < 4
							? { x: 0, y: 0, w: canvasW, h: canvasH }
							: rect;
					const ok = this.#cropFrozenToFile(freezePath, cropRect, canvasW, canvasH, file);
					if (!ok) {
						const geom = this.#toGlobalGeom(cropRect);
						await execAsync(['grim', '-g', geom, file]);
					}
				}

				copyPngToClipboard(file);

				if (annotate) {
					if (openAnnotationEditor(file)) return;
				}
				toast.info(
					scope === 'screen' ? 'Screen Captured' : 'Screenshot Saved',
					'Copied & saved to ~/Pictures/Screenshots'
				);
				return;
			}

			if (mode === 'record') {
				if (this.recording) {
					this.stopRecording();
					return;
				}
				await this.#waitDelay(true);
				const recGeom =
					scope === 'region' && rect && rect.w >= 8 && rect.h >= 8
						? this.#toGlobalGeom(rect)
						: undefined;
				await this.startRecording(recGeom ? 'region' : 'screen', recGeom);
				return;
			}

			if (mode === 'ocr') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				await this.#runOcrOnRect(freezePath, rect, canvasW, canvasH);
				return;
			}

			if (mode === 'lens') {
				if (!rect || rect.w < 6 || rect.h < 6) return;
				await this.#runLensOnRect(freezePath, rect, canvasW, canvasH);
			}
		} finally {
			if (freezePath) unlinkSafe(freezePath);
		}
	}

	async #runOcrOnRect(
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<string> {
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.find_program_in_path?.('tesseract')) {
			toast.warn('OCR Unavailable', 'Install tesseract to extract text from screen');
			return '';
		}
		const tmpImg = `/tmp/shell-ocr-${Date.now()}.png`;
		try {
			const cropped =
				freezePath && this.#cropFrozenToFile(freezePath, rect, canvasW, canvasH, tmpImg);
			if (!cropped) {
				await sleep(120);
				await execAsync(['grim', '-g', this.#toGlobalGeom(rect), tmpImg]);
			}
			const lang = shellConfig.current.capture.ocrLang || 'eng';
			const out = await execAsync([
				'bash',
				'-lc',
				`tesseract ${shellQuote(tmpImg)} stdout -l ${shellQuote(lang)} --psm 6 2>/dev/null || tesseract ${shellQuote(tmpImg)} stdout --psm 6 2>/dev/null`
			]);
			const text = out.trim();
			if (text) {
				copyTextToClipboard(text);
				const preview = text.replace(/\s+/g, ' ').slice(0, 68);
				toast.info('Text Copied to Clipboard', preview);
			} else {
				toast.warn('OCR', 'No text detected in selection');
			}
			return text;
		} catch {
			toast.warn('OCR', 'Could not read text from selection');
			return '';
		} finally {
			unlinkSafe(tmpImg);
		}
	}

	async #runLensOnRect(
		freezePath: string | null,
		rect: CaptureRect,
		canvasW: number,
		canvasH: number
	): Promise<boolean> {
		const tmpImg = `/tmp/shell-lens-${Date.now()}.png`;
		try {
			const cropped =
				freezePath && this.#cropFrozenToFile(freezePath, rect, canvasW, canvasH, tmpImg);
			if (!cropped) {
				await sleep(120);
				await execAsync(['grim', '-g', this.#toGlobalGeom(rect), tmpImg]);
			}
			copyPngToClipboard(tmpImg);
			toast.info('Visual Lens', 'Uploading selection to Google Lens…');

			const uploadUrl = await uploadImageForLens(tmpImg);
			if (uploadUrl.startsWith('http')) {
				const lensUrl = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(uploadUrl)}`;
				spawnDetached(['xdg-open', lensUrl]);
				return true;
			}
			spawnDetached(['xdg-open', 'https://lens.google.com/']);
			toast.info('Image Ready in Clipboard', 'Upload unavailable — press Ctrl+V in Google Lens');
			return true;
		} catch {
			spawnDetached(['xdg-open', 'https://lens.google.com/']);
			return false;
		} finally {
			// Delay cleanup briefly so detached wl-copy finishes reading tmpImg even if upload returned fast
			setTimeout(() => unlinkSafe(tmpImg), 2500);
		}
	}

	// Direct one-shot helpers (for headless/instant IPC shortcuts)
	async screenshotFull(): Promise<void> {
		const dir = this.#screenshotsDir();
		const file = `${dir}/screenshot_${timestampSlug()}.png`;
		try {
			await execAsync(['grim', file]);
			copyPngToClipboard(file);
			toast.info('Screen Captured', 'Copied & saved to ~/Pictures/Screenshots');
		} catch {
			spawnDetached(['niri', 'msg', 'action', 'screenshot-screen']);
		}
	}

	async screenshotWindow(annotate = false): Promise<void> {
		const dir = this.#screenshotsDir();
		const startedAt = Date.now();
		try {
			await execAsync(['niri', 'msg', 'action', 'screenshot-window']);
			if (annotate) {
				await sleep(240);
				const newest = findNewestScreenshot(dir, startedAt);
				if (newest && openAnnotationEditor(newest)) {
					return;
				}
			}
			toast.info('Window Captured', 'Captured active window');
		} catch {
			await this.openMode('screenshot', 'region');
		}
	}

	async screenshotEdit(): Promise<void> {
		await this.openMode('screenshot', 'region', true);
	}

	stopRecording(): boolean {
		if (!this.recording && !this.#recProc) return false;
		this.#clearTimer();
		const savedPath = this.recordPath;
		try {
			this.#recProc?.send_signal?.(2);
		} catch {
			try {
				execAsync(['pkill', '-INT', '-x', this.#recBin]).catch(() => {});
			} catch {
				// ignore
			}
		}
		this.#recProc = null;
		this.recording = false;
		this.recordMode = '';
		this.elapsedSec = 0;
		if (savedPath) {
			copyTextToClipboard(savedPath);
			toast.info('Recording Saved', savedPath.replace(getHomeDir(), '~'));
		}
		return true;
	}

	async startRecording(mode: 'region' | 'screen', explicitGeom?: string): Promise<boolean> {
		if (this.recording) {
			this.stopRecording();
			return false;
		}
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.Subprocess) return false;

		const pref = shellConfig.current.capture.recorder;
		const hasGsr = Boolean(GLib?.find_program_in_path?.('gpu-screen-recorder'));
		const hasWf = Boolean(GLib?.find_program_in_path?.('wf-recorder'));
		const useGsr = pref === 'wf-recorder' ? false : pref === 'gpu-screen-recorder' ? hasGsr : hasGsr;
		if (!useGsr && !hasWf) {
			toast.warn('Recorder Unavailable', 'Install gpu-screen-recorder or wf-recorder');
			return false;
		}

		const geom = explicitGeom ?? '';
		const dir = this.#recordingsDir();
		const filePath = `${dir}/recording_${timestampSlug()}.mp4`;

		let argv: string[];
		if (useGsr) {
			this.#recBin = 'gpu-screen-recorder';
			argv = ['gpu-screen-recorder'];
			if (mode === 'region' && geom) {
				const m = geom.match(/^(\d+),(\d+)\s+(\d+)x(\d+)$/);
				if (m) {
					argv.push('-w', 'region', '-region', `${m[3]}x${m[4]}+${m[1]}+${m[2]}`);
				} else {
					argv.push('-w', 'screen');
				}
			} else {
				argv.push('-w', 'screen');
			}
			argv.push('-f', String(this.recordFps));
			if (this.recordAudio) argv.push('-a', 'default_output');
			if (this.recordMic) argv.push('-a', 'default_input');
			argv.push('-o', filePath);
		} else {
			this.#recBin = 'wf-recorder';
			argv = ['wf-recorder'];
			if (mode === 'region' && geom) argv.push('-g', geom);
			if (this.recordAudio) argv.push('-a');
			argv.push('-f', filePath);
		}

		try {
			const proc = new Gio.Subprocess({
				argv,
				flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			this.#recProc = proc;
			this.recording = true;
			this.recordMode = mode;
			this.recordPath = filePath;
			this.elapsedSec = 0;

			this.#clearTimer();
			this.#recTimer = setInterval(() => {
				this.elapsedSec += 1;
			}, 1000);

			proc.wait_check_async(null, () => {
				if (this.#recProc === proc) {
					this.#clearTimer();
					this.#recProc = null;
					this.recording = false;
					this.recordMode = '';
					this.elapsedSec = 0;
				}
			});

			toast.info(
				'Recording Started',
				`${mode === 'region' ? 'Region' : 'Screen'} · ${this.recordFps}fps${this.recordAudio ? ' · Audio' : ''}`
			);
			return true;
		} catch {
			toast.error('Recording Failed', `Could not start ${this.#recBin}`);
			return false;
		}
	}
}

export const capture = new CaptureService();
