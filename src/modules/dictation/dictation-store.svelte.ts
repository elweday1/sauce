/**
 * Native Live Dictation Store (`src/modules/dictation/dictation-store.svelte.ts`).
 *
 * Spawns the compiled C `dictation` helper (`libsherpa-onnx-c-api.so` via `dlopen`) lazily
 * on first use (0 MB boot RAM, 0ms shell boot cost) with ZERO Python / venv / numpy overhead.
 * Audio capture starts immediately while the ONNX model loads in parallel with RAM pre-buffering,
 * and the helper auto-unloads the model after idle inactivity. Streams live transcripts and
 * 7-band Goertzel audio energies into the single unified shell OSD (`osd:show` / `osd:hide`
 * with `kind: 'live'`) so dictation never stacks on top of Volume/Brightness OSDs.
 */

import { findNativeBinary } from '#host/native';
import { exec, spawn } from '#sys/process';
import type { ChildProcess } from '#sys/types';
import type { ModuleContext } from '#host';
import { dictationDictionary } from './dictionary-store.svelte.ts';
import { formatStructuredTranscript } from './format-transcript.ts';
import { applyDictionaryCasing, encodeHotwordsForModel, getDefaultModelDir } from './hotwords-bpe.ts';

export type DictationStatus = 'idle' | 'loading' | 'listening' | 'finishing' | 'done' | 'error';

export interface DictationSnapshot {
	status: DictationStatus;
	visible: boolean;
	text: string;
	level: number;
	bands: number[];
	error: string | null;
	model: string | null;
}

const ZERO_BANDS = [0, 0, 0, 0, 0, 0, 0];

export class DictationStore {
	status = $state<DictationStatus>('idle');
	visible = $state(false);
	text = $state('');
	level = $state(0);
	bands = $state<number[]>([...ZERO_BANDS]);
	error = $state<string | null>(null);
	model = $state<string | null>(null);

	#ctx: ModuleContext<Record<string, unknown>> | null = null;
	#proc: ChildProcess | null = null;
	#ready = false;
	#pendingStart = false;
	#pendingStop = false;
	#reloadPending = false;
	#sessionSeq = 0;
	#preloadTimer: ReturnType<typeof setTimeout> | null = null;
	#finishTimer: ReturnType<typeof setTimeout> | null = null;
	#hideTimer: ReturnType<typeof setTimeout> | null = null;
	#clipRestoreTimer: ReturnType<typeof setTimeout> | null = null;
	#savedClip: string | null = null;
	#imeProc: ChildProcess | null = null;
	#imeAvailable = false;
	#imeActive = false;
	#imePreeditActive = false;
	#lastImePreedit = '';
	#disposed = false;

	#clearFinishTimer(): void {
		if (this.#finishTimer !== null) {
			clearTimeout(this.#finishTimer);
			this.#finishTimer = null;
		}
	}

	#armFinishWatchdog(): void {
		this.#clearFinishTimer();
		const seq = this.#sessionSeq;
		this.#finishTimer = setTimeout(() => {
			this.#finishTimer = null;
			if (this.#disposed || seq !== this.#sessionSeq || this.status !== 'finishing') return;
			this.visible = false;
			this.status = 'idle';
			this.text = '';
			this.level = 0;
			this.bands = [...ZERO_BANDS];
			this.#hideOsd();
			if (this.#reloadPending) this.reloadDaemon();
		}, 4000);
	}

	#getDictionary(): string[] {
		const out: string[] = [];
		const seen = new Set<string>();
		const push = (w: unknown) => {
			if (typeof w !== 'string') return;
			const cleaned = w.trim().replace(/\s+/g, ' ');
			if (!cleaned) return;
			const key = cleaned.toLowerCase();
			if (seen.has(key)) return;
			seen.add(key);
			out.push(cleaned);
		};
		for (const w of dictationDictionary.getWords()) push(w);
		const cfgHotwords = this.#ctx?.config?.hotwords;
		if (Array.isArray(cfgHotwords)) {
			for (const w of cfgHotwords) push(w);
		}
		return out;
	}

	#isLiveTypingEnabled(): boolean {
		return this.#ctx?.config?.liveTyping !== false;
	}

	#ensureIme(): void {
		if (!this.#isLiveTypingEnabled() || this.#imeProc || this.#disposed) return;
		const bin = findNativeBinary('osk');
		if (!bin) return;
		let proc: ChildProcess;
		try {
			proc = spawn([bin], { stdout: 'pipe', stderr: 'ignore', isolate: false });
		} catch {
			return;
		}
		this.#imeProc = proc;
		this.#imeAvailable = false;
		this.#imeActive = false;
		this.#imePreeditActive = false;

		void (async () => {
			try {
				for await (const line of proc.stdoutLines) {
					if (this.#disposed || this.#imeProc !== proc) break;
					const trimmed = line.trim();
					if (!trimmed) continue;
					let msg: Record<string, any>;
					try {
						msg = JSON.parse(trimmed);
					} catch {
						continue;
					}
					if (msg.type === 'ready') {
						this.#imeAvailable = Boolean(msg.inputMethod ?? msg.im);
						this.#imeActive = Boolean(this.#imeAvailable && msg.active);
					} else if (msg.type === 'activate') {
						this.#imeAvailable = true;
						this.#imeActive = true;
					} else if (msg.type === 'deactivate') {
						this.#imeActive = false;
						this.#imePreeditActive = false;
					}
				}
			} catch {
				// stream closed
			}
		})();

		void proc.exited.then(() => {
			if (this.#imeProc === proc) {
				this.#imeProc = null;
				this.#imeAvailable = false;
				this.#imeActive = false;
				this.#imePreeditActive = false;
			}
		});
	}

	#disposeIme(): void {
		const proc = this.#imeProc;
		this.#imeProc = null;
		this.#imeAvailable = false;
		this.#imeActive = false;
		this.#imePreeditActive = false;
		if (proc) {
			void proc.writeStdin('{"cmd":"quit"}\n').catch(() => {});
			try {
				proc.kill('SIGTERM');
			} catch {
				// ignore
			}
		}
	}

	#sendImeCmd(payload: Record<string, unknown>): boolean {
		const proc = this.#imeProc;
		if (!proc || !this.#imeAvailable || !this.#imeActive) return false;
		void proc.writeStdin(`${JSON.stringify(payload)}\n`).catch(() => {});
		return true;
	}

	#clearImePreedit(): void {
		if (!this.#imePreeditActive) return;
		this.#imePreeditActive = false;
		this.#lastImePreedit = '';
		this.#sendImeCmd({ cmd: 'preedit', text: '' });
	}

	#sendImePreedit(text: string): void {
		if (!this.#isLiveTypingEnabled() || text === this.#lastImePreedit) return;
		if (this.#sendImeCmd({ cmd: 'preedit', text })) {
			this.#lastImePreedit = text;
			this.#imePreeditActive = text.length > 0;
		}
	}

	reloadDaemon(): void {
		if (this.#disposed || !this.#ctx) return;
		if (!this.#isLiveTypingEnabled()) {
			this.#disposeIme();
		} else {
			this.#ensureIme();
		}
		if (this.status === 'listening' || this.status === 'loading' || this.status === 'finishing') {
			this.#reloadPending = true;
			return;
		}
		this.#reloadPending = false;
		const proc = this.#proc;
		this.#proc = null;
		this.#ready = false;
		this.#pendingStart = false;
		this.#pendingStop = false;
		if (proc) {
			void proc.writeStdin('{"cmd":"quit"}\n').catch(() => {});
			try {
				proc.kill('SIGTERM');
			} catch {
				// ignore
			}
		}
		if (this.#ctx.config?.preload !== false) {
			this.#ensureDaemon();
		}
	}

	#clearPreloadTimer(): void {
		if (this.#preloadTimer !== null) {
			clearTimeout(this.#preloadTimer);
			this.#preloadTimer = null;
		}
	}

	attachContext(ctx: ModuleContext<Record<string, unknown>> | null): void {
		this.#clearPreloadTimer();
		this.#ctx = ctx;
		this.#disposed = false;
		if (ctx && ctx.config?.preload !== false) {
			this.#preloadTimer = setTimeout(() => {
				this.#preloadTimer = null;
				if (!this.#disposed && this.#ctx === ctx) {
					this.#ensureDaemon();
				}
			}, 1500);
		}
	}

	getSnapshot(): DictationSnapshot {
		return {
			status: this.status,
			visible: this.visible,
			text: this.text,
			level: this.level,
			bands: [...this.bands],
			error: this.error,
			model: this.model
		};
	}

	#emitOsd(durationMs = 0): void {
		const c = this.#ctx;
		if (!c) return;
		let placeholder = 'Listening';
		let level: 'info' | 'success' | 'warn' | 'error' = 'info';
		if (this.status === 'loading') placeholder = 'Preparing…';
		else if (this.status === 'finishing') placeholder = 'Finalizing…';
		else if (this.status === 'error') {
			placeholder = this.error || 'Dictation error';
			level = 'error';
		} else if (this.status === 'done') {
			placeholder = 'Typed';
			level = 'success';
		}
		c.emit('osd:show', {
			id: 'dictation',
			kind: 'live',
			level,
			title: this.text,
			placeholder,
			bands: [...this.bands],
			active: this.status === 'listening',
			durationMs
		});
	}

	#hideOsd(): void {
		this.#ctx?.emit('osd:hide', { id: 'dictation' });
	}

	#clearHideTimer(): void {
		if (this.#hideTimer !== null) {
			clearTimeout(this.#hideTimer);
			this.#hideTimer = null;
		}
	}

	#scheduleHide(delayMs: number): void {
		this.#clearHideTimer();
		this.#hideTimer = setTimeout(() => {
			this.#hideTimer = null;
			if (this.status === 'done' || this.status === 'error' || this.status === 'idle') {
				this.visible = false;
				this.status = 'idle';
				this.text = '';
				this.error = null;
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				this.#hideOsd();
			}
		}, delayMs);
	}

	#sendCmd(cmd: 'start' | 'stop' | 'cancel' | 'quit'): void {
		const proc = this.#proc;
		if (!proc) return;
		void proc.writeStdin(`${JSON.stringify({ cmd })}\n`).catch(() => {});
	}

	#ensureDaemon(): boolean {
		if (this.#proc) return true;
		const bin = findNativeBinary('dictation');
		if (!bin) {
			this.status = 'error';
			this.error = 'Missing native dictation helper';
			this.visible = true;
			this.#emitOsd(2600);
			this.#scheduleHide(2600);
			return false;
		}
		const args = [bin];
		const cfg = this.#ctx?.config;
		const cfgModel = cfg?.modelDir;
		if (typeof cfgModel === 'string' && cfgModel.trim()) {
			args.push('--model-dir', cfgModel.trim());
		}
		const cfgThreads = cfg?.threads;
		if (typeof cfgThreads === 'number' && Number.isFinite(cfgThreads) && cfgThreads >= 1) {
			args.push('--threads', String(Math.floor(cfgThreads)));
		}
		const cfgIdleUnload = cfg?.idleUnloadSec;
		if (typeof cfgIdleUnload === 'number' && Number.isFinite(cfgIdleUnload) && cfgIdleUnload >= 0) {
			args.push('--idle-unload-sec', String(Math.floor(cfgIdleUnload)));
		} else {
			args.push('--idle-unload-sec', '0');
		}
		if (cfg?.preload !== false) {
			args.push('--preload');
		}
		if (cfg?.avoidBluetoothMic !== false) {
			const audio = this.#ctx?.useOptional<{
				defaultSource?: { isBluetooth?: boolean; nodeName?: string | null } | null;
				sources?: ReadonlyArray<{ isBluetooth?: boolean; nodeName?: string | null }>;
			}>('audio');
			const targetNodeName =
				audio?.defaultSource && !audio.defaultSource.isBluetooth && audio.defaultSource.nodeName
					? audio.defaultSource.nodeName
					: audio?.sources?.find((s) => !s.isBluetooth && s.nodeName)?.nodeName;
			if (targetNodeName) {
				args.push('--target-source', targetNodeName);
			}
		}
		const cfgMethod = cfg?.decodingMethod;
		if (cfgMethod === 'modified_beam_search' || cfgMethod === 'greedy_search') {
			args.push('--decoding-method', cfgMethod);
		}
		const cfgBeam = cfg?.beamSize;
		if (typeof cfgBeam === 'number' && Number.isFinite(cfgBeam) && cfgBeam >= 1) {
			args.push('--beam-size', String(Math.floor(cfgBeam)));
		}
		const dictionary = this.#getDictionary();
		if (dictionary.length > 0) {
			const modelDir =
				typeof cfgModel === 'string' && cfgModel.trim() ? cfgModel.trim() : getDefaultModelDir();
			const encoded = encodeHotwordsForModel(dictionary, modelDir);
			if (encoded) {
				args.push('--hotwords', encoded);
				const rawScore = Number(cfg?.hotwordsScore);
				const score = Number.isFinite(rawScore) ? Math.max(0.5, Math.min(5.0, rawScore)) : 2.0;
				args.push('--hotwords-score', String(score));
			}
		}

		let proc: ChildProcess;
		try {
			proc = spawn(args, { stdout: 'pipe', stderr: 'pipe', isolate: false });
		} catch (err) {
			this.status = 'error';
			this.error = err instanceof Error ? err.message : 'Failed to launch dictation helper';
			this.visible = true;
			this.#emitOsd(2600);
			this.#scheduleHide(2600);
			return false;
		}

		this.#proc = proc;
		this.#ready = false;

		void (async () => {
			try {
				for await (const line of proc.stdoutLines) {
					if (this.#disposed || this.#proc !== proc) break;
					this.#handleLine(line);
				}
			} catch {
				// stream closed
			}
		})();

		void (async () => {
			try {
				for await (const line of proc.stderrLines) {
					if (line.trim()) console.warn('[dictation]', line.trim());
				}
			} catch {
				// ignore
			}
		})();

		void proc.exited.then(() => {
			if (this.#proc === proc) {
				this.#proc = null;
				this.#ready = false;
				this.#pendingStart = false;
				this.#pendingStop = false;
				if (this.status === 'loading' || this.status === 'listening' || this.status === 'finishing') {
					this.status = 'error';
					this.error = 'Dictation helper exited unexpectedly';
					this.#emitOsd(2400);
					this.#scheduleHide(2400);
				}
			}
		});

		return true;
	}

	#handleLine(raw: string): void {
		const trimmed = raw.trim();
		if (!trimmed) return;
		let msg: Record<string, any>;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}

		switch (msg.type) {
			case 'ready': {
				this.#ready = true;
				this.model = typeof msg.model === 'string' ? msg.model : null;
				if (this.#pendingStart) {
					this.#pendingStart = false;
					this.#sendCmd('start');
				}
				break;
			}
			case 'model_ready': {
				if (typeof msg.model === 'string' && msg.model) {
					this.model = msg.model;
				}
				break;
			}
			case 'started': {
				if (this.#pendingStop) {
					this.#pendingStop = false;
					this.status = 'finishing';
					this.#armFinishWatchdog();
					this.level = 0;
					this.bands = [...ZERO_BANDS];
					this.#emitOsd(0);
					this.#sendCmd('stop');
					break;
				}
				if (this.status === 'finishing' || this.status === 'idle') break;
				this.status = 'listening';
				this.error = null;
				this.#emitOsd(0);
				break;
			}
			case 'audio': {
				if (this.status === 'listening') {
					const nextLevel = typeof msg.level === 'number' && Number.isFinite(msg.level) ? msg.level : 0;
					let changed = Math.abs(nextLevel - this.level) > 0.004;
					this.level = nextLevel;
					if (Array.isArray(msg.bands) && msg.bands.length >= 7) {
						for (let i = 0; i < 7; i++) {
							const raw = msg.bands[i];
							const v = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
							if (v !== this.bands[i]) {
								this.bands[i] = v;
								changed = true;
							}
						}
					}
					if (changed) this.#emitOsd(0);
				}
				break;
			}
			case 'unloaded': {
				// Helper exited cleanly on idle timeout to return 100% of ONNX RAM to the OS.
				// Detach immediately when idle/done so a racing start() respawns cleanly in ~3ms.
				if (this.status === 'idle' || this.status === 'done') {
					this.#proc = null;
					this.#ready = false;
					this.#pendingStart = false;
				} else {
					this.#ready = false;
				}
				break;
			}
			case 'partial': {
				if (typeof msg.text === 'string' && msg.text.trim()) {
					const dictionary = this.#getDictionary();
					this.text = dictionary.length > 0 ? applyDictionaryCasing(msg.text, dictionary) : msg.text;
					if (this.status === 'listening') {
						this.#emitOsd(0);
						this.#sendImePreedit(this.text);
					}
				}
				break;
			}
			case 'final': {
				this.#clearFinishTimer();
				const rawFinal = typeof msg.text === 'string' ? msg.text.trim() : '';
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				if (!rawFinal) {
					this.#clearImePreedit();
					this.visible = false;
					this.status = 'idle';
					this.text = '';
					this.#hideOsd();
					if (this.#reloadPending) this.reloadDaemon();
					return;
				}
				const cfg = this.#ctx?.config;
				const finalText = formatStructuredTranscript(rawFinal, {
					autoStructure: cfg?.autoStructure !== false,
					autoCleanup: cfg?.autoCleanup !== false,
					dictionary: this.#getDictionary()
				});
				if (!finalText) {
					this.#clearImePreedit();
					this.visible = false;
					this.status = 'idle';
					this.text = '';
					this.#hideOsd();
					if (this.#reloadPending) this.reloadDaemon();
					return;
				}
				this.text = finalText;
				this.status = 'done';
				this.#emitOsd(650);
				this.#scheduleHide(650);
				void this.#injectText(finalText);
				if (this.#reloadPending) this.reloadDaemon();
				break;
			}
			case 'cancelled': {
				this.#clearImePreedit();
				this.#clearHideTimer();
				this.#clearFinishTimer();
				this.visible = false;
				this.status = 'idle';
				this.text = '';
				this.error = null;
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				this.#hideOsd();
				if (this.#reloadPending) this.reloadDaemon();
				break;
			}
			case 'error': {
				this.#clearImePreedit();
				this.#clearFinishTimer();
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				this.status = 'error';
				this.error = typeof msg.message === 'string' ? msg.message : 'Dictation error';
				this.visible = true;
				this.#emitOsd(2800);
				this.#scheduleHide(2800);
				break;
			}
		}
	}

	async #writeClipboard(text: string): Promise<boolean> {
		try {
			const proc = spawn(['wl-copy', '--', text], {
				stdout: 'ignore',
				stderr: 'ignore',
				isolate: false
			});
			const exited = await Promise.race([
				proc.exited,
				new Promise<{ code: number }>((resolve) => setTimeout(() => resolve({ code: -1 }), 600))
			]);
			return exited.code === 0;
		} catch {
			return false;
		}
	}

	#clearClipRestoreTimer(): void {
		if (this.#clipRestoreTimer !== null) {
			clearTimeout(this.#clipRestoreTimer);
			this.#clipRestoreTimer = null;
		}
	}

	async #injectText(value: string): Promise<void> {
		if (this.#isLiveTypingEnabled() && this.#imeAvailable && this.#imeActive) {
			this.#imePreeditActive = false;
			this.#lastImePreedit = '';
			if (this.#sendImeCmd({ cmd: 'commit', text: value })) {
				return;
			}
		}
		this.#clearImePreedit();

		const appId =
			this.#ctx?.useOptional<{ focusedWindow?: { appId?: string | null } | null }>('compositor')
				?.focusedWindow?.appId ?? '';
		const isTerminal =
			/^(foot|kitty|alacritty|wezterm|org\.wezfurlong\.wezterm|com\.mitchellh\.ghostty|ghostty|konsole|gnome-terminal|tilix|xterm|st|urxvt|rio|contour)$/i.test(
				appId
			);

		if (this.#clipRestoreTimer !== null) {
			// A previous dictation's restore hasn't fired yet — keep the original pre-dictation clipboard.
			this.#clearClipRestoreTimer();
		} else {
			this.#savedClip = null;
			try {
				const snap = await exec(['wl-paste', '--no-newline'], { timeoutMs: 300 });
				if (snap.ok) this.#savedClip = snap.stdout;
			} catch {
				// empty or non-text clipboard
			}
		}

		const copied = await this.#writeClipboard(value);
		if (copied) {
			await new Promise<void>((resolve) => setTimeout(resolve, 25));
			const pasteArgv = isTerminal
				? ['wtype', '-M', 'ctrl', '-M', 'shift', '-k', 'v', '-m', 'shift', '-m', 'ctrl']
				: ['wtype', '-M', 'ctrl', '-k', 'v', '-m', 'ctrl'];
			try {
				await exec(pasteArgv, { timeoutMs: 1500 });
			} catch {
				// ignore
			}
			const restore = this.#savedClip;
			if (restore !== null && restore !== value) {
				this.#clipRestoreTimer = setTimeout(() => {
					this.#clipRestoreTimer = null;
					this.#savedClip = null;
					void this.#writeClipboard(restore);
				}, 220);
			} else {
				this.#savedClip = null;
			}
			return;
		}

		try {
			await exec(['wtype', '--', value], { timeoutMs: 4000 });
		} catch {
			// ignore
		}
	}

	start(): DictationSnapshot {
		this.#clearHideTimer();
		this.#clearFinishTimer();
		this.#pendingStop = false;
		if (this.status === 'listening' || this.status === 'loading') return this.getSnapshot();
		this.#sessionSeq += 1;
		this.text = '';
		this.error = null;
		this.level = 0;
		this.bands = [...ZERO_BANDS];
		this.visible = true;
		this.#ensureIme();

		if (!this.#ensureDaemon()) return this.getSnapshot();
		if (this.#ready) {
			this.status = 'listening';
			this.#emitOsd(0);
			this.#sendCmd('start');
		} else {
			this.status = 'loading';
			this.#emitOsd(0);
			this.#pendingStart = true;
		}
		return this.getSnapshot();
	}

	stop(): DictationSnapshot {
		if (this.status === 'loading') {
			if (this.#pendingStart) {
				this.#pendingStart = false;
				this.#pendingStop = false;
				this.visible = false;
				this.status = 'idle';
				this.#hideOsd();
				return this.getSnapshot();
			}
			this.#pendingStop = true;
			this.status = 'finishing';
			this.#armFinishWatchdog();
			this.level = 0;
			this.bands = [...ZERO_BANDS];
			this.#emitOsd(0);
			if (this.#ready) {
				this.#pendingStop = false;
				this.#sendCmd('stop');
			}
			return this.getSnapshot();
		}
		if (this.status !== 'listening') return this.getSnapshot();
		this.status = 'finishing';
		this.#armFinishWatchdog();
		this.level = 0;
		this.bands = [...ZERO_BANDS];
		this.#emitOsd(0);
		this.#sendCmd('stop');
		return this.getSnapshot();
	}

	cancel(): DictationSnapshot {
		this.#sessionSeq += 1;
		this.#clearHideTimer();
		this.#clearFinishTimer();
		this.#pendingStart = false;
		this.#pendingStop = false;
		if (this.#proc && (this.status === 'listening' || this.status === 'finishing')) {
			this.#sendCmd('cancel');
		}
		this.visible = false;
		this.status = 'idle';
		this.text = '';
		this.error = null;
		this.level = 0;
		this.bands = [...ZERO_BANDS];
		this.#hideOsd();
		return this.getSnapshot();
	}

	toggle(): DictationSnapshot {
		if (this.status === 'listening' || this.status === 'loading') {
			return this.stop();
		}
		return this.start();
	}

	dispose(): void {
		this.#disposed = true;
		this.#sessionSeq += 1;
		this.#clearPreloadTimer();
		this.#clearFinishTimer();
		this.#clearHideTimer();
		this.#clearClipRestoreTimer();
		this.#disposeIme();
		this.#pendingStart = false;
		this.#pendingStop = false;
		const proc = this.#proc;
		this.#proc = null;
		this.#ready = false;
		if (proc) {
			void proc.writeStdin('{"cmd":"quit"}\n').catch(() => {});
			try {
				proc.kill('SIGTERM');
			} catch {
				// ignore
			}
		}
	}
}

export const dictationStore = new DictationStore();
