/**
 * Dash Clock Tools: Countdown Timer, Pomodoro, Stopwatch & Local ICS / Khal Calendar Agenda.
 *
 * - Zero idle CPU: intervals only run while a timer or stopwatch is actively ticking.
 * - Emits `timer-done` hook & persistent toast when countdown/Pomodoro completes.
 * - Reads upcoming 7-day calendar events from `khal` (if installed) or local `.ics` files
 *   in `~/.config/shell/agenda.ics` & `~/.local/share/calendars/`.
 */

import { execAsync, getGI, readFileText } from 'svelte-gjs';
import { toast } from './toast.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export type TimerKind = 'timer' | 'pomodoro';
export type PomodoroPhase = 'focus' | 'break';

export interface AgendaEvent {
	id: string;
	title: string;
	dateLabel: string;
	timeLabel: string;
	location?: string;
	startMs: number;
}

export function formatMmSs(totalSec: number): string {
	const s = Math.max(0, Math.ceil(totalSec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rem = s % 60;
	if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
	return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatStopwatch(ms: number): string {
	const totalTenths = Math.max(0, Math.floor(ms / 100));
	const tenths = totalTenths % 10;
	const totalSec = Math.floor(totalTenths / 10);
	const sec = totalSec % 60;
	const min = Math.floor(totalSec / 60);
	return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenths}`;
}

function parseIcsDate(raw: string): { date: Date; allDay: boolean } | null {
	const clean = raw.trim();
	const mAll = clean.match(/^(\d{4})(\d{2})(\d{2})$/);
	if (mAll) {
		return {
			date: new Date(Number(mAll[1]), Number(mAll[2]) - 1, Number(mAll[3]), 0, 0, 0),
			allDay: true
		};
	}
	const mDt = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
	if (!mDt) return null;
	const [, y, mo, d, h, mi, s, isUtc] = mDt;
	const date = isUtc
		? new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
		: new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
	return Number.isNaN(date.getTime()) ? null : { date, allDay: false };
}

function formatAgendaDateLabel(d: Date, now: Date): string {
	const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const startEv = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const diffDays = Math.round((startEv - startToday) / 86_400_000);
	if (diffDays === 0) return 'Today';
	if (diffDays === 1) return 'Tomorrow';
	return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

export function parseIcsEvents(icsText: string, now = new Date()): AgendaEvent[] {
	const unfolded = icsText.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
	const blocks = unfolded.split('BEGIN:VEVENT').slice(1);
	const startWindow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const endWindow = startWindow + 8 * 86_400_000;
	const out: AgendaEvent[] = [];

	for (let i = 0; i < blocks.length; i++) {
		const body = blocks[i].split('END:VEVENT')[0] ?? '';
		const lines = body.split(/\r?\n/);
		let summary = '';
		let dtStartRaw = '';
		let location = '';
		for (const line of lines) {
			if (line.startsWith('SUMMARY')) summary = line.slice(line.indexOf(':') + 1).trim();
			else if (line.startsWith('DTSTART')) dtStartRaw = line.slice(line.indexOf(':') + 1).trim();
			else if (line.startsWith('LOCATION')) location = line.slice(line.indexOf(':') + 1).trim();
		}
		if (!summary || !dtStartRaw) continue;
		const parsed = parseIcsDate(dtStartRaw);
		if (!parsed) continue;
		const ts = parsed.date.getTime();
		if (ts < startWindow || ts > endWindow) continue;
		const hh = String(parsed.date.getHours()).padStart(2, '0');
		const mm = String(parsed.date.getMinutes()).padStart(2, '0');
		out.push({
			id: `ics-${i}-${ts}`,
			title: summary.replace(/\\,/g, ',').replace(/\\n/g, ' '),
			dateLabel: formatAgendaDateLabel(parsed.date, now),
			timeLabel: parsed.allDay ? 'All day' : `${hh}:${mm}`,
			location: location || undefined,
			startMs: ts
		});
	}
	return out;
}

function collectIcsPaths(dirPath: string, depth = 0): string[] {
	if (depth > 3) return [];
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.Dir?.open) return [];
	const files: string[] = [];
	try {
		const dir = GLib.Dir.open(dirPath, 0);
		let name: string | null;
		while ((name = dir.read_name()) !== null) {
			const full = `${dirPath}/${name}`;
			if (name.endsWith('.ics')) files.push(full);
			else if (GLib.file_test(full, GLib.FileTest.IS_DIR)) {
				files.push(...collectIcsPaths(full, depth + 1));
			}
		}
		dir.close?.();
	} catch {
		// directory absent
	}
	return files;
}

export class ClockToolsService {
	// Countdown Timer / Pomodoro
	timerKind = $state<TimerKind>('timer');
	pomodoroPhase = $state<PomodoroPhase>('focus');
	timerLabel = $state('Timer');
	timerTotalSec = $state(15 * 60);
	timerRemainingSec = $state(15 * 60);
	timerRunning = $state(false);
	pomodoroCycles = $state(0);

	// Stopwatch
	swElapsedMs = $state(0);
	swRunning = $state(false);
	swLaps = $state<string[]>([]);

	// Agenda
	agenda = $state<AgendaEvent[]>([]);

	#timerEndMs = 0;
	#timerTick: ReturnType<typeof setInterval> | null = null;
	#swStartMs = 0;
	#swBaseMs = 0;
	#swTick: ReturnType<typeof setInterval> | null = null;

	barBadgeText = $derived.by(() => {
		if (this.timerRunning) {
			const icon = this.timerKind === 'pomodoro' ? (this.pomodoroPhase === 'focus' ? '🍅' : '☕') : '⏱';
			return `${icon} ${formatMmSs(this.timerRemainingSec)}`;
		}
		if (this.swRunning) {
			return `⏱ ${formatMmSs(Math.floor(this.swElapsedMs / 1000))}`;
		}
		return '';
	});

	timerProgress = $derived(
		this.timerTotalSec > 0 ? Math.max(0, Math.min(1, 1 - this.timerRemainingSec / this.timerTotalSec)) : 0
	);

	#stopTimerInterval(): void {
		if (this.#timerTick) {
			clearInterval(this.#timerTick);
			this.#timerTick = null;
		}
	}

	startTimer(minutes: number, label = 'Timer', kind: TimerKind = 'timer'): void {
		const sec = Math.max(10, Math.round(minutes * 60));
		this.timerKind = kind;
		this.timerLabel = label;
		this.timerTotalSec = sec;
		this.timerRemainingSec = sec;
		this.resumeTimer();
	}

	startPomodoro(phase: PomodoroPhase = 'focus'): void {
		this.pomodoroPhase = phase;
		const mins = phase === 'focus' ? 25 : 5;
		this.startTimer(mins, phase === 'focus' ? 'Focus' : 'Break', 'pomodoro');
	}

	resumeTimer(): void {
		if (this.timerRemainingSec <= 0) this.timerRemainingSec = this.timerTotalSec;
		this.#stopTimerInterval();
		this.#timerEndMs = Date.now() + this.timerRemainingSec * 1000;
		this.timerRunning = true;
		this.#timerTick = setInterval(() => {
			const rem = (this.#timerEndMs - Date.now()) / 1000;
			if (rem <= 0) {
				this.#stopTimerInterval();
				this.timerRunning = false;
				this.timerRemainingSec = 0;
				this.#onTimerComplete();
			} else {
				this.timerRemainingSec = rem;
			}
		}, 500);
	}

	pauseTimer(): void {
		if (!this.timerRunning) return;
		this.#stopTimerInterval();
		this.timerRemainingSec = Math.max(0, (this.#timerEndMs - Date.now()) / 1000);
		this.timerRunning = false;
	}

	toggleTimer(): void {
		if (this.timerRunning) this.pauseTimer();
		else this.resumeTimer();
	}

	resetTimer(): void {
		this.#stopTimerInterval();
		this.timerRunning = false;
		this.timerRemainingSec = this.timerTotalSec;
	}

	bumpTimer(deltaMinutes: number): void {
		const nextSec = Math.max(60, Math.round(this.timerRemainingSec + deltaMinutes * 60));
		this.timerRemainingSec = nextSec;
		if (nextSec > this.timerTotalSec) this.timerTotalSec = nextSec;
		if (this.timerRunning) {
			this.#timerEndMs = Date.now() + nextSec * 1000;
		}
	}

	#onTimerComplete(): void {
		const label = this.timerLabel;
		const kind = this.timerKind;
		if (kind === 'pomodoro') {
			if (this.pomodoroPhase === 'focus') {
				this.pomodoroCycles++;
				toast.info('Focus Session Complete', 'Time for a 5-minute break', 0);
				this.pomodoroPhase = 'break';
				this.timerTotalSec = 5 * 60;
				this.timerRemainingSec = 5 * 60;
				this.timerLabel = 'Break';
			} else {
				toast.info('Break Finished', 'Ready for your next 25-minute focus block', 0);
				this.pomodoroPhase = 'focus';
				this.timerTotalSec = 25 * 60;
				this.timerRemainingSec = 25 * 60;
				this.timerLabel = 'Focus';
			}
		} else {
			toast.info('Timer Done', `${label} finished`, 0);
		}
		shellHooks.emit('timer-done', { label, kind });
	}

	// Stopwatch controls
	toggleStopwatch(): void {
		if (this.swRunning) {
			if (this.#swTick) {
				clearInterval(this.#swTick);
				this.#swTick = null;
			}
			this.#swBaseMs = this.swElapsedMs;
			this.swRunning = false;
		} else {
			this.#swStartMs = Date.now();
			this.swRunning = true;
			this.#swTick = setInterval(() => {
				this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
			}, 100);
		}
	}

	lapStopwatch(): void {
		if (!this.swRunning && this.swElapsedMs <= 0) return;
		this.swLaps = [formatStopwatch(this.swElapsedMs), ...this.swLaps].slice(0, 6);
	}

	resetStopwatch(): void {
		if (this.#swTick) {
			clearInterval(this.#swTick);
			this.#swTick = null;
		}
		this.swRunning = false;
		this.#swBaseMs = 0;
		this.swElapsedMs = 0;
		this.swLaps = [];
	}

	async refreshAgenda(): Promise<void> {
		const GLib = getGI('GLib', '2.0');
		const home = GLib?.get_home_dir?.() ?? '';
		const now = new Date();
		const events: AgendaEvent[] = [];

		// 1. Optional `khal` CLI if installed
		if (GLib?.find_program_in_path?.('khal')) {
			try {
				const out = await execAsync([
					'khal',
					'list',
					'--format',
					'{start-date}|{start-time}|{title}|{location}',
					'today',
					'7d'
				]);
				const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
				for (let i = 0; i < lines.length; i++) {
					const parts = lines[i].split('|');
					if (parts.length < 3) continue;
					const [dStr, tStr, title, loc] = parts;
					if (!title) continue;
					events.push({
						id: `khal-${i}`,
						title: title.trim(),
						dateLabel: dStr.trim(),
						timeLabel: tStr.trim() || 'All day',
						location: loc?.trim() || undefined,
						startMs: Date.now() + i * 1000
					});
				}
			} catch {
				// khal unconfigured
			}
		}

		// 2. Local `.ics` files (`~/.config/shell/agenda.ics`, `~/.local/share/calendars/`)
		if (home && events.length === 0) {
			const paths: string[] = [];
			const single = `${home}/.config/shell/agenda.ics`;
			if (GLib?.file_test?.(single, GLib.FileTest.EXISTS)) paths.push(single);
			paths.push(...collectIcsPaths(`${home}/.local/share/calendars`));
			paths.push(...collectIcsPaths(`${home}/.local/share/evolution/calendar`));

			for (const p of paths.slice(0, 12)) {
				const txt = readFileText(p);
				if (txt) events.push(...parseIcsEvents(txt, now));
			}
			events.sort((a, b) => a.startMs - b.startMs);
		}

		this.agenda = events.slice(0, 6);
	}
}

export const clockTools = new ClockToolsService();
