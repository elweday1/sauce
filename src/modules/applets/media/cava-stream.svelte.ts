/**
 * Real-Time PipeWire/PulseAudio CAVA Spectrum Stream (`src/modules/applets/media/cava-stream.svelte.ts`).
 *
 * - Uses the industry-standard `cava` CLI binary resolved through the centralized `#host` binary registry.
 * - ZERO idle CPU and ZERO running subprocess when paused, stopped, locked, DPMS-off, or disabled:
 *   starts `cava` only while `active === true` and kills it cleanly the instant playback stops.
 * - Writes its ephemeral config inside `${XDG_RUNTIME_DIR}/shell/` (`0700`/`0600`, never `/tmp`).
 */

import { getGI } from '#gtk';
import { resolveBinary } from '#host';

export const CAVA_BAR_COUNT = 6;
const REST_LEVELS: readonly number[] = [0.18, 0.18, 0.18, 0.18, 0.18, 0.18];

const CAVA_CONFIG_TEXT = `[general]
bars = ${CAVA_BAR_COUNT}
framerate = 16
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
noise_reduction = 28
[eq]
1 = 1.0
2 = 1.0
3 = 0.95
4 = 1.25
5 = 1.55
6 = 2.1
`;

function ensureCavaConfigFile(): string | null {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	if (!GLib || !Gio) return null;
	try {
		const runtimeDir = GLib.get_user_runtime_dir?.();
		if (!runtimeDir || runtimeDir === '/tmp' || runtimeDir.startsWith('/tmp/')) return null;
		const dir = `${runtimeDir}/shell`;
		GLib.mkdir_with_parents?.(dir, 0o700);
		const confPath = `${dir}/cava-bar.conf`;
		GLib.file_set_contents?.(confPath, CAVA_CONFIG_TEXT);
		try {
			const file = Gio.File.new_for_path(confPath);
			file.set_attribute_uint32?.('unix::mode', 0o600, Gio.FileQueryInfoFlags.NONE, null);
		} catch {
			// non-fatal
		}
		return confPath;
	} catch {
		return null;
	}
}

export class CavaSpectrumStream {
	levels = $state.raw<readonly number[]>(REST_LEVELS);
	running = $state(false);

	#proc: any = null;
	#cancellable: any = null;
	#stream: any = null;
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
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!cavaBin || !confPath || !Gio?.Subprocess || !Gio?.DataInputStream) return;

		try {
			const proc = new Gio.Subprocess({
				argv: [cavaBin, '-p', confPath],
				flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);

			// Always reap exited child processes cleanly so cava never lingers as a zombie
			proc.wait_async?.(null, () => {
				if (this.#proc === proc) {
					this.#handleUnexpectedExit(proc);
				}
			});

			const stdoutPipe = proc.get_stdout_pipe();
			if (!stdoutPipe) {
				try {
					proc.send_signal?.(15);
				} catch {
					proc.force_exit?.();
				}
				return;
			}

			const cancellable = new Gio.Cancellable();
			const dataStream = new Gio.DataInputStream({ base_stream: stdoutPipe });

			this.#proc = proc;
			this.#cancellable = cancellable;
			this.#stream = dataStream;
			this.running = true;

			const readNext = () => {
				if (this.#proc !== proc || !this.#wantActive) return;
				dataStream.read_line_async(
					GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
					cancellable,
					(_s: any, res: any) => {
						if (this.#proc !== proc) return;
						try {
							const [lineBytes] = dataStream.read_line_finish_utf8(res);
							if (lineBytes === null || lineBytes === undefined) {
								this.#handleUnexpectedExit(proc);
								return;
							}
							this.#parseLine(String(lineBytes));
							readNext();
						} catch {
							this.#handleUnexpectedExit(proc);
						}
					}
				);
			};

			readNext();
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
		const cancellable = this.#cancellable;
		const stream = this.#stream;
		this.#proc = null;
		this.#cancellable = null;
		this.#stream = null;
		this.running = false;

		try {
			cancellable?.cancel?.();
		} catch {
			// ignore
		}
		try {
			stream?.close?.(null);
		} catch {
			// ignore
		}
		if (!proc) return;

		let sentTerm = false;
		if (typeof proc.send_signal === 'function') {
			try {
				proc.send_signal(15);
				sentTerm = true;
			} catch {
				sentTerm = false;
			}
		}

		if (sentTerm) {
			this.#killTimer = setTimeout(() => {
				this.#killTimer = null;
				try {
					if (!proc.get_if_exited?.() && !proc.get_if_signaled?.()) {
						proc.force_exit?.();
					}
				} catch {
					// ignore
				}
			}, 400);
		} else {
			try {
				proc.force_exit?.();
			} catch {
				// ignore
			}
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
}
