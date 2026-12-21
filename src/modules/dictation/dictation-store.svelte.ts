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
	#hideTimer: ReturnType<typeof setTimeout> | null = null;
	#disposed = false;

	attachContext(ctx: ModuleContext<Record<string, unknown>> | null): void {
		this.#ctx = ctx;
		this.#disposed = false;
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
		let placeholder = 'Listening…';
		let level: 'info' | 'success' | 'warn' | 'error' = 'info';
		if (this.status === 'loading') placeholder = 'Loading speech model…';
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
		}
		const cfgMethod = cfg?.decodingMethod;
		if (cfgMethod === 'modified_beam_search' || cfgMethod === 'greedy_search') {
			args.push('--decoding-method', cfgMethod);
		}
		const cfgBeam = cfg?.beamSize;
		if (typeof cfgBeam === 'number' && Number.isFinite(cfgBeam) && cfgBeam >= 1) {
			args.push('--beam-size', String(Math.floor(cfgBeam)));
		}
		const cfgHotwords = cfg?.hotwords;
		if (Array.isArray(cfgHotwords)) {
			const cleaned = cfgHotwords
				.filter((w): w is string => typeof w === 'string')
				.map((w) => w.trim())
				.filter(Boolean);
			if (cleaned.length > 0) {
				args.push('--hotwords', cleaned.join('\n'));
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
			case 'started': {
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
					this.text = msg.text;
					if (this.status === 'listening') this.#emitOsd(0);
				}
				break;
			}
			case 'final': {
				const finalText = typeof msg.text === 'string' ? msg.text.trim() : '';
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				if (!finalText) {
					this.visible = false;
					this.status = 'idle';
					this.text = '';
					this.#hideOsd();
					return;
				}
				this.text = finalText;
				this.status = 'done';
				this.#emitOsd(350);
				this.#scheduleHide(350);
				void this.#injectText(finalText);
				break;
			}
			case 'cancelled': {
				this.#clearHideTimer();
				this.visible = false;
				this.status = 'idle';
				this.text = '';
				this.error = null;
				this.level = 0;
				this.bands = [...ZERO_BANDS];
				this.#hideOsd();
				break;
			}
			case 'error': {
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

	async #injectText(value: string): Promise<void> {
		try {
			const res = await exec(['wtype', '--', value], { timeoutMs: 4000 });
			if (res.ok) return;
		} catch {
			// fallback to clipboard below
		}
		try {
			await exec(['wl-copy', '--', value], { timeoutMs: 2500 });
		} catch {
			// ignore
		}
	}

	start(): DictationSnapshot {
		this.#clearHideTimer();
		if (this.status === 'listening' || this.status === 'loading') return this.getSnapshot();
		this.text = '';
		this.error = null;
		this.level = 0;
		this.bands = [...ZERO_BANDS];
		this.visible = true;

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
			this.#pendingStart = false;
			this.visible = false;
			this.status = 'idle';
			this.#hideOsd();
			return this.getSnapshot();
		}
		if (this.status !== 'listening') return this.getSnapshot();
		this.status = 'finishing';
		this.level = 0;
		this.bands = [...ZERO_BANDS];
		this.#emitOsd(0);
		this.#sendCmd('stop');
		return this.getSnapshot();
	}

	cancel(): DictationSnapshot {
		this.#clearHideTimer();
		this.#pendingStart = false;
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
		this.#clearHideTimer();
		this.#pendingStart = false;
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
