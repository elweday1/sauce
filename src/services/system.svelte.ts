/**
 * System Hardware & Session Domain Service (`src/services/system.svelte.ts`).
 *
 * Owns:
 * - Display backlight (`/sys/class/backlight` + `org.freedesktop.login1.Session.SetBrightness`
 *   D-Bus + automatic `shell-gamma` Wayland dimming fallback for locked firmware panels)
 * - Keyboard backlight (`/sys/class/leds/*kbd_backlight` + logind D-Bus)
 * - Night Light (`shell-gamma` / `wlsunset` / `gammastep`)
 * - Idle Inhibitor (`systemd-inhibit`), Dark/Light color scheme (`gsettings`)
 * - Disk mounts (`df`, refreshed on demand) and host basics (`username`, `hostname`, `uptime`)
 */

import { execAsync, getGI, readFileText } from 'svelte-gjs';
import { callDbusMethod } from 'svelte-gjs/dbus';
import { osd } from './osd.svelte.ts';
import { logind } from './logind.svelte.ts';
import { toast } from './toast.svelte.ts';

export interface DiskMount {
	mount: string;
	usedGb: number;
	totalGb: number;
	percent: number;
}

const BRIGHTNESS_EXPONENT = 1.35;

function rawToPerceptualPct(cur: number, max: number): number {
	if (max <= 0) return 100;
	const norm = Math.max(0, Math.min(1, cur / max));
	return Math.max(1, Math.min(100, Math.round(Math.pow(norm, 1 / BRIGHTNESS_EXPONENT) * 100)));
}

function perceptualPctToRaw(pct: number, max: number): number {
	const norm = Math.max(0.01, Math.min(1, pct / 100));
	return Math.max(1, Math.min(max, Math.round(Math.pow(norm, BRIGHTNESS_EXPONENT) * max)));
}

function listSysDir(dirPath: string): string[] {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return [];
	const out: string[] = [];
	try {
		const dir = Gio.File.new_for_path(dirPath);
		const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
		let info: any;
		while ((info = en.next_file(null)) !== null) {
			out.push(info.get_name());
		}
		en.close(null);
	} catch {
		// ignore
	}
	return out;
}

function readHostBasics(): { username: string; hostname: string; uptimeMinutes: number } {
	const GLib = getGI('GLib', '2.0');
	const username = GLib?.get_user_name?.() ?? 'user';
	const hostname = GLib?.get_host_name?.() ?? 'linux';
	const upRaw = readFileText('/proc/uptime') ?? '0';
	const uptimeMinutes = Math.floor(Number(upRaw.split(/\s+/)[0] || 0) / 60);
	return { username, hostname, uptimeMinutes };
}

function readSysBacklight(): { percent: number; device: string } {
	const preferred = ['amdgpu_bl1', 'amdgpu_bl0', 'intel_backlight', 'acpi_video0'];
	const discovered = listSysDir('/sys/class/backlight');
	const candidates = [...new Set([...preferred, ...discovered])];
	for (const dir of candidates) {
		const cur = readFileText(`/sys/class/backlight/${dir}/brightness`);
		const max = readFileText(`/sys/class/backlight/${dir}/max_brightness`);
		if (cur !== null && max !== null) {
			const c = Number(cur.trim());
			const m = Number(max.trim());
			if (Number.isFinite(m) && m > 0) {
				const safeMax = m >= 65535 ? 64500 : m;
				return { percent: rawToPerceptualPct(c, safeMax), device: dir };
			}
		}
	}
	return { percent: 100, device: 'display' };
}

function readSysKbdBacklight(): { percent: number; device: string; max: number } {
	const leds = listSysDir('/sys/class/leds').filter((n) => n.includes('kbd_backlight'));
	for (const dev of leds) {
		const cur = readFileText(`/sys/class/leds/${dev}/brightness`);
		const max = readFileText(`/sys/class/leds/${dev}/max_brightness`);
		if (cur !== null && max !== null) {
			const c = Number(cur.trim());
			const m = Number(max.trim());
			if (Number.isFinite(m) && m > 0) {
				return { percent: Math.round((c / m) * 100), device: dev, max: m };
			}
		}
	}
	return { percent: 0, device: '', max: 0 };
}

function findGammaHelper(): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	const prog = (globalThis as any).imports?.system?.programPath;
	if (!prog) return null;
	const dir = GLib.path_get_dirname(prog);
	for (const c of [`${dir}/native/shell-gamma`, `${dir}/../dist/native/shell-gamma`]) {
		if (GLib.file_test(c, GLib.FileTest.IS_EXECUTABLE)) return c;
	}
	return null;
}

async function callLogindSetBrightness(
	subsystem: 'backlight' | 'leds',
	device: string,
	targetRaw: number
): Promise<boolean> {
	const primaryPath = logind.sessionPath || '/org/freedesktop/login1/session/auto';
	const paths =
		primaryPath === '/org/freedesktop/login1/session/auto'
			? [primaryPath]
			: [primaryPath, '/org/freedesktop/login1/session/auto'];

	for (const path of paths) {
		try {
			await callDbusMethod({
				bus: 'system',
				name: 'org.freedesktop.login1',
				path,
				iface: 'org.freedesktop.login1.Session',
				method: 'SetBrightness',
				signature: '(ssu)',
				args: [subsystem, device, targetRaw],
				timeoutMs: 1500
			});
			return true;
		} catch {
			// Try fallback path
		}
	}
	return false;
}

export class SystemService {
	brightness = $state(100);
	brightnessDevice = $state('display');
	kbdBrightness = $state(0);
	kbdDevice = $state('');
	kbdMax = $state(0);

	diskUsedGb = $state(0);
	diskTotalGb = $state(0);
	diskPercent = $state(0);
	diskMounts = $state<DiskMount[]>([]);

	darkMode = $state(true);
	nightMode = $state(false);
	nightTempK = $state(3800);
	idleInhibitor = $state(false);

	username = $state('user');
	hostname = $state('linux');
	uptimeMinutes = $state(0);

	#hwBacklightFrozen = false;
	#gammaProc: any = null;
	#gammaStdin: any = null;
	#lastGammaBrightPct = 100;
	#nightProc: any = null;
	#inhibitProc: any = null;
	#brightTimer: ReturnType<typeof setTimeout> | null = null;
	#pendingBright: { pct: number; device: string } | null = null;
	#lastBrightWriteAt = 0;
	#lastKbdWriteAt = 0;
	#heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	#kbdMonitor: any = null;

	constructor() {
		const bl = readSysBacklight();
		const kbd = readSysKbdBacklight();
		const host = readHostBasics();
		this.brightness = bl.percent;
		this.brightnessDevice = bl.device;
		this.kbdBrightness = kbd.percent;
		this.kbdDevice = kbd.device;
		this.kbdMax = kbd.max;
		this.username = host.username;
		this.hostname = host.hostname;
		this.uptimeMinutes = host.uptimeMinutes;
		this.#lastGammaBrightPct = bl.percent;

		void this.refreshDarkMode();
		void this.refreshDisk();
		this.#watchKbdBacklight();

		// Lightweight in-process `/sys` + `/proc/uptime` heartbeat every 15s (zero subprocesses)
		this.#heartbeatTimer = setInterval(() => this.syncSysfs(), 15_000);
	}

	#watchKbdBacklight(): void {
		if (!this.kbdDevice) return;
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File?.new_for_path) return;
		try {
			const file = Gio.File.new_for_path(`/sys/class/leds/${this.kbdDevice}/brightness`);
			const mon = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
			mon.connect('changed', () => {
				if (Date.now() - this.#lastKbdWriteAt < 500) return;
				const kbd = readSysKbdBacklight();
				if (kbd.percent !== this.kbdBrightness) {
					this.kbdBrightness = kbd.percent;
					osd.showKbdBrightness(kbd.percent);
				}
			});
			this.#kbdMonitor = mon;
		} catch {
			// sysfs inotify unsupported on some kernels
		}
	}

	syncSysfs(): void {
		const host = readHostBasics();
		this.username = host.username;
		this.hostname = host.hostname;
		this.uptimeMinutes = host.uptimeMinutes;

		const now = Date.now();
		if (now - this.#lastBrightWriteAt >= 1800) {
			const bl = readSysBacklight();
			this.brightness = bl.percent;
			this.brightnessDevice = bl.device;
		}
		if (now - this.#lastKbdWriteAt >= 1800) {
			const kbd = readSysKbdBacklight();
			this.kbdBrightness = kbd.percent;
			this.kbdDevice = kbd.device;
			this.kbdMax = kbd.max;
		}
	}

	async refreshDarkMode(): Promise<void> {
		try {
			const schemeOut = await execAsync([
				'gsettings',
				'get',
				'org.gnome.desktop.interface',
				'color-scheme'
			]);
			if (schemeOut) this.darkMode = !/prefer-light/i.test(schemeOut);
		} catch {
			// ignore
		}
	}

	async refreshDisk(): Promise<void> {
		try {
			const dfOut = await execAsync([
				'df',
				'-BG',
				'-x',
				'tmpfs',
				'-x',
				'devtmpfs',
				'-x',
				'efivarfs',
				'-x',
				'squashfs',
				'--output=target,used,size,pcent'
			]);
			const seen = new Set<string>();
			const mounts: DiskMount[] = [];
			for (const line of dfOut.split('\n').slice(1)) {
				const parts = line.trim().split(/\s+/);
				if (parts.length < 4) continue;
				const mount = parts[0];
				const usedGb = parseInt(parts[1], 10) || 0;
				const totalGb = parseInt(parts[2], 10) || 0;
				const percent = parseInt(parts[3], 10) || 0;
				if (totalGb <= 0 || seen.has(mount)) continue;
				seen.add(mount);
				mounts.push({ mount, usedGb, totalGb, percent });
			}
			this.diskMounts = mounts.slice(0, 6);
			const root = mounts.find((m) => m.mount === '/') ?? mounts[0];
			if (root) {
				this.diskUsedGb = root.usedGb;
				this.diskTotalGb = root.totalGb;
				this.diskPercent = root.percent;
			}
		} catch {
			// ignore
		}
	}

	#stopGammaDaemon(): void {
		try {
			if (this.#gammaStdin) {
				this.#gammaStdin.write_all?.(new TextEncoder().encode('quit\n'), null);
				this.#gammaStdin.close?.(null);
			}
		} catch {
			// ignore
		}
		try {
			this.#gammaProc?.force_exit?.();
		} catch {
			// ignore
		}
		this.#gammaStdin = null;
		this.#gammaProc = null;
	}

	#syncGammaDaemon(brightPct: number, nightOn: boolean, tempK: number): boolean {
		this.#lastGammaBrightPct = brightPct;
		const useGammaBright =
			this.#hwBacklightFrozen || !this.brightnessDevice || this.brightnessDevice === 'display';
		const gammaBr = useGammaBright
			? Math.max(
					0.08,
					Math.min(1.0, 0.08 + 0.92 * Math.pow(Math.max(0, Math.min(100, brightPct)) / 100, 1.25))
				)
			: 1.0;
		const kelvin = nightOn ? Math.max(2000, Math.min(6500, Math.round(tempK))) : 6500;

		if (gammaBr >= 0.998 && kelvin >= 6499) {
			this.#stopGammaDaemon();
			return true;
		}

		const Gio = getGI('Gio', '2.0');
		const bin = findGammaHelper();
		if (!bin || !Gio?.Subprocess) return false;

		const cmd = `set ${gammaBr.toFixed(4)} ${kelvin}\n`;
		if (this.#gammaProc && this.#gammaStdin) {
			try {
				this.#gammaStdin.write_all(new TextEncoder().encode(cmd), null);
				this.#gammaStdin.flush?.(null);
				return true;
			} catch {
				this.#stopGammaDaemon();
			}
		}

		try {
			const proc = new Gio.Subprocess({
				argv: [bin, gammaBr.toFixed(4), String(kelvin)],
				flags:
					Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_SILENCE |
					Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			this.#gammaProc = proc;
			this.#gammaStdin = proc.get_stdin_pipe();
			proc.wait_check_async(null, () => {
				if (this.#gammaProc === proc) {
					this.#gammaProc = null;
					this.#gammaStdin = null;
				}
			});
			return true;
		} catch {
			return false;
		}
	}

	#verifyHardwareBacklightMoved(device: string, targetRaw: number, maxRaw: number, pct: number): void {
		if (this.#hwBacklightFrozen) return;
		setTimeout(() => {
			const actualRaw = Number(
				(readFileText(`/sys/class/backlight/${device}/actual_brightness`) ?? '-1').trim()
			);
			if (Number.isFinite(actualRaw) && actualRaw >= 0) {
				if (Math.abs(actualRaw - targetRaw) > maxRaw * 0.025) {
					this.#hwBacklightFrozen = true;
					this.#syncGammaDaemon(this.#lastGammaBrightPct || pct, this.nightMode, this.nightTempK);
				}
			}
		}, 90);
	}

	async #writeBacklight(device: string, pct: number): Promise<void> {
		this.#lastGammaBrightPct = pct;
		if (!device || device === 'display') {
			this.#syncGammaDaemon(pct, this.nightMode, this.nightTempK);
			return;
		}
		const maxRaw = Number((readFileText(`/sys/class/backlight/${device}/max_brightness`) ?? '0').trim());
		if (!Number.isFinite(maxRaw) || maxRaw <= 0) {
			this.#syncGammaDaemon(pct, this.nightMode, this.nightTempK);
			return;
		}
		const safeMax = maxRaw >= 65535 ? 64500 : maxRaw;
		const targetRaw = pct >= 100 ? safeMax : perceptualPctToRaw(pct, safeMax);

		if (this.#hwBacklightFrozen) {
			this.#syncGammaDaemon(pct, this.nightMode, this.nightTempK);
		}

		const ok = await callLogindSetBrightness('backlight', device, targetRaw);
		if (!ok) {
			const GLib = getGI('GLib', '2.0');
			try {
				GLib?.file_set_contents?.(`/sys/class/backlight/${device}/brightness`, `${targetRaw}\n`);
			} catch {
				execAsync(['brightnessctl', 'set', `${pct}%`]).catch(() => {});
			}
		}
		if (pct < 100) {
			this.#verifyHardwareBacklightMoved(device, targetRaw, maxRaw, pct);
		}
	}

	#flushBrightness(): void {
		this.#brightTimer = null;
		if (!this.#pendingBright) return;
		const { pct, device } = this.#pendingBright;
		this.#pendingBright = null;
		void this.#writeBacklight(device, pct);
	}

	setBrightness(percent: number, showOsd = true): void {
		const clamped = Math.max(5, Math.min(100, Math.round(percent)));
		this.#lastBrightWriteAt = Date.now();
		this.brightness = clamped;
		if (showOsd) osd.showBrightness(clamped);
		this.#pendingBright = { pct: clamped, device: this.brightnessDevice };
		if (!this.#brightTimer) {
			this.#flushBrightness();
			this.#brightTimer = setTimeout(() => this.#flushBrightness(), 32);
		}
	}

	setBrightnessQuiet(percent: number): void {
		this.setBrightness(percent, false);
	}

	stepBrightness(deltaPercent: number): void {
		this.setBrightness(this.brightness + deltaPercent);
	}

	setKbdBrightness(percent: number): void {
		if (!this.kbdDevice || this.kbdMax <= 0) return;
		const clamped = Math.max(0, Math.min(100, Math.round(percent)));
		this.#lastKbdWriteAt = Date.now();
		this.kbdBrightness = clamped;
		osd.showKbdBrightness(clamped);
		const raw = Math.max(0, Math.min(this.kbdMax, Math.round((clamped / 100) * this.kbdMax)));
		void callLogindSetBrightness('leds', this.kbdDevice, raw);
	}

	#applyNightLight(enabled: boolean, tempK: number): boolean {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		try {
			this.#nightProc?.force_exit?.();
		} catch {
			// ignore
		}
		this.#nightProc = null;

		if (findGammaHelper()) {
			return this.#syncGammaDaemon(this.#lastGammaBrightPct, enabled, tempK);
		}
		if (!enabled) return false;
		const tool = ['wlsunset', 'gammastep', 'hyprsunset'].find((b) => GLib?.find_program_in_path?.(b));
		if (tool && Gio?.Subprocess) {
			try {
				const t = String(Math.max(2200, Math.min(6000, Math.round(tempK))));
				const dayT = String(Math.min(6500, Number(t) + 700));
				const argv =
					tool === 'wlsunset'
						? ['wlsunset', '-t', t, '-T', dayT]
						: tool === 'gammastep'
							? ['gammastep', '-O', t]
							: ['hyprsunset', '-t', t];
				this.#nightProc = new Gio.Subprocess({ argv, flags: Gio.SubprocessFlags.NONE });
				this.#nightProc.init(null);
				toast.info('Night Light', `${t}K (${tool})`);
				return true;
			} catch {
				this.#nightProc = null;
			}
		} else {
			toast.warn('Night Light', 'Install wlsunset or gammastep for display warmth');
		}
		return false;
	}

	setNightTemp(kelvin: number): void {
		const clamped = Math.max(2200, Math.min(6000, Math.round(kelvin)));
		this.nightTempK = clamped;
		if (this.nightMode) {
			this.#applyNightLight(true, clamped);
		}
	}

	toggleNightMode(): void {
		this.nightMode = !this.nightMode;
		if (!this.nightMode) {
			this.#applyNightLight(false, this.nightTempK);
			toast.info('Night Light', 'Disabled');
			return;
		}
		this.#applyNightLight(true, this.nightTempK);
	}

	toggleIdleInhibitor(): void {
		this.idleInhibitor = !this.idleInhibitor;
		const Gio = getGI('Gio', '2.0');
		if (!this.idleInhibitor) {
			try {
				this.#inhibitProc?.force_exit?.();
			} catch {
				// ignore
			}
			this.#inhibitProc = null;
			toast.info('Idle Inhibitor', 'Disabled');
			return;
		}
		if (Gio?.Subprocess) {
			try {
				this.#inhibitProc = new Gio.Subprocess({
					argv: [
						'systemd-inhibit',
						'--what=idle',
						'--who=shell',
						'--why=User enabled idle inhibitor',
						'sleep',
						'infinity'
					],
					flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
				});
				this.#inhibitProc.init(null);
				toast.info('Idle Inhibitor', 'Preventing sleep & screen blanking');
			} catch {
				this.#inhibitProc = null;
				this.idleInhibitor = false;
			}
		}
	}

	toggleDarkMode(): void {
		this.darkMode = !this.darkMode;
		execAsync([
			'gsettings',
			'set',
			'org.gnome.desktop.interface',
			'color-scheme',
			this.darkMode ? 'prefer-dark' : 'prefer-light'
		]).catch(() => {});
		toast.info('Color Scheme', this.darkMode ? 'Dark Mode' : 'Light Mode');
	}

	stop(): void {
		if (this.#heartbeatTimer) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = null;
		}
		this.#stopGammaDaemon();
		try {
			this.#nightProc?.force_exit?.();
			this.#inhibitProc?.force_exit?.();
		} catch {
			// ignore
		}
	}
}

export const systemService = new SystemService();
