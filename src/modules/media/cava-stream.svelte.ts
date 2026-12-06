/**
 * Real-Time PipeWire/PulseAudio CAVA Spectrum Stream (`src/modules/media/cava-stream.svelte.ts`).
 *
 * - Uses the industry-standard `cava` CLI binary resolved through the centralized `#host` binary registry.
 * - ZERO idle CPU and ZERO running subprocess when paused, stopped, locked, DPMS-off, or disabled:
 *   starts `cava` only while `active === true` and kills it cleanly the instant playback stops.
 * - Writes its ephemeral config inside `${XDG_RUNTIME_DIR}/shell/` (`0700`/`0600`, never `/tmp`).
 */

import { resolveBinary } from '#host';
import { paths } from '#sys/desktop';
import { existsSync, writeTextSync } from '#sys/fs';
import { spawn, type ChildProcess } from '#sys/process';

export const CAVA_BAR_COUNT = 6;
const REST_LEVELS: readonly number[] = [0.18, 0.18, 0.18, 0.18, 0.18, 0.18];

const CAVA_CONFIG_TEXT = `[general]
bars = ${CAVA_BAR_COUNT}
framerate = 30
sleep_timer = 0
lower_cutoff_freq = 75
higher_cutoff_freq = 9000
autosens = 1
sensitivity = 180
[output]
method = raw
channels = mono
raw_target = /dev/stdout
data_format = ascii
ascii_max_range = 100
bar_delimiter = 59
[smoothing]
monstercat = 0
waves = 0
noise_reduction = 22
[eq]
1 = 1.0
2 = 1.0
3 = 0.95
4 = 1.25
5 = 1.55
6 = 2.1
`;

let cachedConfPath: string | null = null;
let wroteConfigThisRun = false;

function ensureCavaConfigFile(): string | null {
	if (wroteConfigThisRun && cachedConfPath && existsSync(cachedConfPath)) {
		return cachedConfPath;
	}
	try {
		const runtimeDir = paths.runtime();
		if (!runtimeDir || runtimeDir === '/tmp' || runtimeDir.startsWith('/tmp/')) return null;
		const confPath = paths.runtime('shell', 'cava-bar.conf');
		writeTextSync(confPath, CAVA_CONFIG_TEXT, { mkdir: true, mode: 0o600 });
		cachedConfPath = confPath;
		wroteConfigThisRun = true;
		return confPath;
	} catch {
		return null;
	}
}

export class CavaSpectrumStream {
	levels = $state.raw<readonly number[]>(REST_LEVELS);
	running = $state(false);

	#proc: ChildProcess | null = null;
	#procExited = false;
	#wantActive = false;
	#restartTimer: ReturnType<typeof setTimeout> | null = null;
	#killTimer: ReturnType<typeof setTimeout> | null = null;

	get available(): boolean {
		return resolveBinary('cava') !== null;
	}

	setActive(active: boolean): void {
		const target = Boolean(active && this.available);
		if (target === this.#wantActive) {
			if (target && !this.#proc) this.#start();
			return;
		}
		this.#wantActive = target;
		if (target) {
			this.#start();
		} else {
			this.#stop();
		}
	}

	dispose(): void {
		this.#wantActive = false;
		this.#stop();
	}

	#clearRestartTimer(): void {
		if (this.#restartTimer !== null) {
			clearTimeout(this.#restartTimer);
			this.#restartTimer = null;
		}
	}

	#clearKillTimer(): void {
		if (this.#killTimer !== null) {
			clearTimeout(this.#killTimer);
			this.#killTimer = null;
		}
	}

	#start(): void {
		this.#clearRestartTimer();
		if (this.#proc || !this.#wantActive) return;

		const cavaBin = resolveBinary('cava');
		const confPath = ensureCavaConfigFile();
		if (!cavaBin || !confPath) return;

		try {
			const proc = spawn([cavaBin, '-p', confPath], {
				stdout: 'pipe',
				stderr: 'ignore'
			});

			this.#proc = proc;
			this.#procExited = false;
			this.running = true;

			// Always reap exited child processes cleanly so cava never lingers as a zombie
			void proc.exited.then(() => {
				if (this.#proc === proc) {
					this.#procExited = true;
					this.#handleUnexpectedExit(proc);
				}
			});

			void (async () => {
				try {
					for await (const line of proc.stdoutLines) {
						if (this.#proc !== proc || !this.#wantActive) break;
						this.#parseLine(line);
					}
				} catch {
					// stream closed
				}
				if (this.#proc === proc) {
					this.#handleUnexpectedExit(proc);
				}
			})();
		} catch {
			this.#stop();
		}
	}

	#parseLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		const parts = trimmed.split(';');
		if (parts.length < CAVA_BAR_COUNT) return;
		const next: number[] = new Array(CAVA_BAR_COUNT);
		let changed = false;
		for (let i = 0; i < CAVA_BAR_COUNT; i++) {
			const raw = Number(parts[i]);
			const norm = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw / 100)) : 0;
			// Curve low amplitudes slightly upward so soft vocals remain legible on 15px bars
			const shaped = Math.max(0.16, Math.min(0.98, 0.16 + Math.pow(norm, 0.72) * 0.82));
			// Quantize to 2% steps so identical silence frames emit zero GTK redraws!
			const quantized = Math.round(shaped * 50) / 50;
			next[i] = quantized;
			if (Math.abs(quantized - (this.levels[i] ?? 0.18)) >= 0.02) {
				changed = true;
			}
		}
		if (changed) {
			this.levels = next;
		}
	}

	#handleUnexpectedExit(proc: any): void {
		if (this.#proc !== proc) return;
		this.#teardownProc();
		if (this.#wantActive) {
			this.#restartTimer = setTimeout(() => {
				this.#restartTimer = null;
				if (this.#wantActive) this.#start();
			}, 2500);
		}
	}

	#teardownProc(): void {
		this.#clearKillTimer();
		const proc = this.#proc;
		const alreadyExited = this.#procExited;
		this.#proc = null;
		this.#procExited = false;
		this.running = false;

		if (!proc || alreadyExited) return;

		let exited = false;
		void proc.exited.then(() => {
			exited = true;
		});

		try {
			proc.kill('SIGTERM');
			this.#killTimer = setTimeout(() => {
				this.#killTimer = null;
				if (!exited) {
					proc.kill('SIGKILL');
				}
			}, 400);
		} catch {
			proc.kill('SIGKILL');
		}
	}

	#stop(): void {
		this.#clearRestartTimer();
		this.#teardownProc();
		if (this.levels !== REST_LEVELS) {
			this.levels = REST_LEVELS;
		}
	}
}

let sharedCava: CavaSpectrumStream | null = null;

export function getCavaSpectrumStream(): CavaSpectrumStream {
	if (!sharedCava) sharedCava = new CavaSpectrumStream();
	return sharedCava;
}

export function disposeCavaSpectrumStream(): void {
	sharedCava?.dispose();
	sharedCava = null;
	cachedConfPath = null;
}
