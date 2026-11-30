/**
 * Prayer Times service matching Nasser's `prayerTimes` DMS plugin pixel-for-pixel:
 * - Reads cached 7-day Aladhan schedule from `~/.local/state/dms/plugins/prayerTimes_state.json`
 * - Uses exact Material Symbols Rounded icon names (`bedtime`, `wb_sunny`, `light_mode`, `wb_twilight`, `moon_stars`)
 * - Live working `refresh()` fetching fresh 7-day data from Aladhan API
 */

import { getGI, monitorFile, poll } from 'svelte-gjs';
import { fetchJson } from '../lib/http.js';
import { formatCountdown, formatTime12H } from '../lib/format.js';
import { getHomeDir, readJsonFile } from '../lib/theme.js';
import { shellConfig } from './config.svelte.ts';

export interface PrayerEntry {
	label: string;
	time24: string;
	timeFormatted: string;
	iconName: string;
	isCurrent: boolean;
	isNext: boolean;
}

export interface PrayerState {
	available: boolean;
	use12H: boolean;
	showSeconds: boolean;
	iconOnly: boolean;
	dateHijri: string;
	dateGreg: string;
	currName: string;
	nextName: string;
	nextTimeFormatted: string;
	countdownText: string;
	barName: string;
	barDeltaText: string;
	isElapsed: boolean;
	progressFraction: number;
	isUrgent: boolean;
	currIconName: string;
	entries: PrayerEntry[];
}

function formatHhMm(totalSeconds: number): string {
	const clamped = Math.max(0, Math.floor(totalSeconds));
	const h = Math.floor(clamped / 3600);
	const m = Math.floor((clamped % 3600) / 60);
	return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Exact Material Symbols Rounded icon names from PrayerWidget.qml
const PRAYER_MAT_ICONS: Record<string, string> = {
	Imsak: 'moon_stars',
	Fajr: 'bedtime',
	Sunrise: 'wb_twilight',
	Dhuhr: 'wb_sunny',
	Asr: 'light_mode',
	Maghrib: 'wb_twilight',
	Isha: 'bedtime'
};

function stripTz(val: string | undefined): string {
	return val ? (val.split(' ')[0] ?? '') : '';
}

function toSeconds(hhmm: string): number {
	const [h = '0', m = '0'] = hhmm.split(':');
	return parseInt(h, 10) * 3600 + parseInt(m, 10) * 60;
}

function determinePeriod(nowHHMM: string, t: Record<string, string>) {
	if (nowHHMM < t.Fajr) return { curr: 'Isha', next: 'Fajr', nextTime: t.Fajr };
	if (nowHHMM < t.Dhuhr) return { curr: 'Fajr', next: 'Dhuhr', nextTime: t.Dhuhr };
	if (nowHHMM < t.Asr) return { curr: 'Dhuhr', next: 'Asr', nextTime: t.Asr };
	if (nowHHMM < t.Maghrib) return { curr: 'Asr', next: 'Maghrib', nextTime: t.Maghrib };
	if (nowHHMM < t.Isha) return { curr: 'Maghrib', next: 'Isha', nextTime: t.Isha };
	return { curr: 'Isha', next: 'Fajr', nextTime: t.Fajr };
}

const homeDir = getHomeDir();
const pluginSettingsPath = `${homeDir}/.config/dms/plugin_settings.json`;
const stateFilePath = `${homeDir}/.local/state/dms/plugins/prayerTimes_state.json`;

// Zero-poll in-memory caches updated only when files actually change on disk
const cachedSettings = monitorFile<any>(
	pluginSettingsPath,
	readJsonFile<any>(pluginSettingsPath)?.prayerTimes ?? {},
	(content) => {
		if (!content) return {};
		try {
			return JSON.parse(content)?.prayerTimes ?? {};
		} catch {
			return {};
		}
	}
);

const cachedStateFile = monitorFile<any>(
	stateFilePath,
	readJsonFile<any>(stateFilePath) ?? {},
	(content) => {
		if (!content) return {};
		try {
			return JSON.parse(content) ?? {};
		} catch {
			return {};
		}
	}
);

export class PrayerService {
	#customCalendarData = $state<any[] | null>(null);
	refreshing = $state(false);
	#use12HOverride = $state<boolean | null>(null);
	#iconOnlyOverride = $state<boolean | null>(null);
	#liveTick = $state(0);
	#popoverOpen = false;
	#popoverTimerId: number | null = null;
	#prayerBox: ReturnType<typeof poll<PrayerState>>;

	constructor() {
		this.#prayerBox = poll<PrayerState>(10000, this.#computeState(), () => this.#computeState());
	}

	#computeState(): PrayerState {
		void this.#liveTick;
		const pluginSettings = cachedSettings.current ?? {};
		const use12H = this.#use12HOverride ?? (pluginSettings.use12H ?? true);
		const showSeconds = pluginSettings.showSeconds ?? false;
		const iconOnly = this.#iconOnlyOverride ?? (pluginSettings.iconOnly ?? false);
		const notifyThresholdSec = (Number(pluginSettings.notifyMinutes) || 15) * 60;

		const stateFile = cachedStateFile.current ?? {};
		const calendarData: any[] = this.#customCalendarData ?? stateFile?.calendarData ?? [];

		const now = new Date();
		const dd = String(now.getDate()).padStart(2, '0');
		const mm = String(now.getMonth() + 1).padStart(2, '0');
		const yyyy = now.getFullYear();
		const todayStr = `${dd}-${mm}-${yyyy}`;

		const todayEntry =
			calendarData.find((e) => e?.date?.gregorian?.date === todayStr) ?? calendarData[0] ?? null;

		if (!todayEntry?.timings) {
			return {
				available: false,
				use12H,
				showSeconds,
				iconOnly,
				dateHijri: '',
				dateGreg: now.toDateString(),
				currName: '',
				nextName: '',
				nextTimeFormatted: '',
				countdownText: '',
				barName: '',
				barDeltaText: '',
				isElapsed: false,
				progressFraction: 0,
				isUrgent: false,
				currIconName: 'mosque',
				entries: []
			};
		}

		const timings = {
			Imsak: stripTz(todayEntry.timings.Imsak),
			Fajr: stripTz(todayEntry.timings.Fajr),
			Sunrise: stripTz(todayEntry.timings.Sunrise),
			Dhuhr: stripTz(todayEntry.timings.Dhuhr),
			Asr: stripTz(todayEntry.timings.Asr),
			Maghrib: stripTz(todayEntry.timings.Maghrib),
			Isha: stripTz(todayEntry.timings.Isha)
		};

		const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
		const period = determinePeriod(nowHHMM, timings);

		const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
		let diff = toSeconds(period.nextTime) - nowSec;
		if (diff < 0) diff += 86400;

		const currTimeStr = (timings as Record<string, string>)[period.curr] ?? timings.Fajr;
		let elapsedSec = nowSec - toSeconds(currTimeStr);
		if (elapsedSec < 0) elapsedSec += 86400;
		let span = toSeconds(period.nextTime) - toSeconds(currTimeStr);
		if (span <= 0) span += 86400;
		const progressFraction = Math.max(0, Math.min(1, 1 - diff / span));

		// Show "+HH:MM" for the current prayer during the 30-min post-adhan window (and before Sunrise for Fajr);
		// otherwise show "-HH:MM" remaining until the next prayer.
		const postAdhanWindow =
			elapsedSec >= 0 &&
			elapsedSec <= 30 * 60 &&
			!(period.curr === 'Fajr' && nowHHMM >= timings.Sunrise);
		const barName = postAdhanWindow ? period.curr : period.next;
		const barDeltaText = postAdhanWindow ? `+${formatHhMm(elapsedSec)}` : `-${formatHhMm(diff)}`;

		const hijri = todayEntry.date?.hijri;
		const dateHijri = hijri ? `${hijri.day} ${hijri.month?.en ?? ''} ${hijri.year}` : '';
		const dateGreg = todayEntry.date?.readable ?? '';

		const order = ['Imsak', 'Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'] as const;
		const entries: PrayerEntry[] = order.map((label) => ({
			label,
			time24: timings[label],
			timeFormatted: formatTime12H(timings[label], use12H),
			iconName: PRAYER_MAT_ICONS[label] ?? 'mosque',
			isCurrent: label === period.curr,
			isNext: label === period.next
		}));

		return {
			available: true,
			use12H,
			showSeconds,
			iconOnly,
			dateHijri,
			dateGreg,
			currName: period.curr,
			nextName: period.next,
			nextTimeFormatted: formatTime12H(period.nextTime, use12H),
			countdownText: formatCountdown(diff, this.#popoverOpen ? true : showSeconds),
			barName,
			barDeltaText,
			isElapsed: postAdhanWindow,
			progressFraction,
			isUrgent: diff > 0 && diff <= notifyThresholdSec,
			currIconName: PRAYER_MAT_ICONS[period.curr] ?? 'mosque',
			entries
		};
	}

	get current(): PrayerState {
		void this.#liveTick;
		void this.#use12HOverride;
		void this.#iconOnlyOverride;
		void this.#customCalendarData;
		return this.#popoverOpen ||
			this.#use12HOverride !== null ||
			this.#iconOnlyOverride !== null ||
			this.#customCalendarData !== null
			? this.#computeState()
			: this.#prayerBox.current;
	}

	setPopoverOpen(open: boolean) {
		this.#popoverOpen = open;
		const GLib = getGI('GLib', '2.0');
		if (this.#popoverTimerId !== null) {
			try {
				GLib?.Source?.remove?.(this.#popoverTimerId);
			} catch {
				// ignore
			}
			this.#popoverTimerId = null;
		}
		if (open) {
			this.#liveTick++;
			if (GLib?.timeout_add) {
				this.#popoverTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 1000, () => {
					this.#liveTick++;
					return GLib.SOURCE_CONTINUE ?? true;
				});
			}
		}
	}

	toggle12H() {
		const cur = this.#use12HOverride ?? (cachedSettings.current?.use12H ?? true);
		this.#use12HOverride = !cur;
	}

	toggleIconOnly() {
		const cur = this.#iconOnlyOverride ?? (cachedSettings.current?.iconOnly ?? false);
		this.#iconOnlyOverride = !cur;
	}

	async refresh() {
		if (this.refreshing) return;
		this.refreshing = true;
		try {
			const home = getHomeDir();
			const ps =
				readJsonFile<any>(`${home}/.config/shell/plugin_settings.json`)?.prayerTimes ??
				readJsonFile<any>(`${home}/.config/dms/plugin_settings.json`)?.prayerTimes ??
				{};
			const state =
				readJsonFile<any>(`${home}/.local/state/shell/prayer_state.json`) ??
				readJsonFile<any>(`${home}/.local/state/dms/plugins/prayerTimes_state.json`) ??
				{};
			const loc = shellConfig.current.location;
			const pCfg = shellConfig.current.prayer;
			const lat =
				!loc.auto && loc.latitude !== null
					? String(loc.latitude)
					: ps.lat || state.fetchedLat || '-6.2088';
			const lon =
				!loc.auto && loc.longitude !== null
					? String(loc.longitude)
					: ps.lon || state.fetchedLon || '106.8456';
			const school = pCfg.school === 'hanafi' ? '1' : ps.school || '0';
			const method = pCfg.method ?? 2;
			const from = new Date();
			const to = new Date(from);
			to.setDate(to.getDate() + 6);
			const fmt = (d: Date) =>
				`${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
			const url = `https://api.aladhan.com/v1/calendar/from/${fmt(from)}/to/${fmt(to)}?latitude=${lat}&longitude=${lon}&method=${method}&school=${school}`;
			const json = await fetchJson<any>(url, 8);
			if (json?.code === 200 && Array.isArray(json.data) && json.data.length > 0) {
				this.#customCalendarData = json.data;
				const GLib = getGI('GLib', '2.0');
				const dir = `${home}/.local/state/shell`;
				GLib?.mkdir_with_parents?.(dir, 0o755);
				GLib?.file_set_contents?.(
					`${dir}/prayer_state.json`,
					JSON.stringify({ ...state, calendarData: json.data }, null, 2)
				);
			}
		} catch {
			// keep existing cache
		} finally {
			this.refreshing = false;
		}
	}
}

export const prayer = new PrayerService();
