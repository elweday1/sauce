/**
 * Local ICS + `khal` Calendar Capability Provider (`shell.calendar` -> `local`).
 *
 * - Zero import-time side effects: scans sources, initializes preferences storage, and starts
 *   its refresh timer ONLY in `start()`, cancelling all timers cleanly in `stop()`.
 * - Pure TypeScript RFC 5545 `.ics` parser & serializer supporting `DTSTART`/`DTEND`/`DURATION`
 *   (including `TZID`, UTC `Z`, floating local, and `VALUE=DATE` all-day events),
 *   `EXDATE`, `SUMMARY`, `LOCATION`, `DESCRIPTION`, `URL`, `COLOR`, and `RRULE` expansion
 *   (`FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`, `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`) for arbitrary
 *   past or future query ranges via `getEventsInRange(startMs, endMs)`.
 * - Full local `.ics` CRUD (`createEvent`, `updateEvent`, `deleteEvent`) persisted atomically
 *   to `~/.local/share/shell/calendars/local.ics` (`0700` dir, `0600` file).
 * - Generic pluggable `CalendarSource` registry with persisted per-source display preferences
 *   (`calendar_sources_prefs.json`, `0700`/`0600`) and reactive revision tracking.
 * - Optional asynchronous `khal list` ingestion when `khal` is installed in `$PATH`.
 * - Automatic video-conferencing URL extraction (Google Meet, Zoom, Microsoft Teams,
 *   Jitsi, Webex) and automatic `nextMeeting` computation.
 */

import type { SessionContract } from './deps.types.ts';
import type {
	CalendarContract,
	CalendarDayDecoration,
	CalendarEvent,
	CalendarEventInput,
	CalendarFeaturedCard,
	CalendarSource,
	CalendarSourceDisplayPrefs,
	CalendarSourceSummary
} from './types.ts';
import { callDbusMethod } from '#sys/dbus';
import { listDir, readText, readTextSync, writeText, writeTextSync } from '#sys/fs';
import { exec } from '#sys/process';
import { getDataDir, getStateDir, JsonStore, type StorageFsAdapter } from '#sys/storage';
import {
	expandTilde,
	findProgramInPathSync,
	getHomeDir,
	normalizePosixPath
} from '#host/env';
import type { ModuleBehavior, ModuleContext, Unsubscribe } from '#host';

const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const DEFAULT_REFRESH_MS = 15 * 60_000;
const MAX_RRULE_OCCURRENCES = 500;
const MAX_RRULE_ITERATIONS = 4000;
const MAX_SCAN_DEPTH = 3;
const MAX_ICS_FILES = 128;

const LOCAL_SOURCE_ID = 'local';
const LOCAL_DEFAULT_LABEL = 'Local Calendars';
const LOCAL_DEFAULT_ICON = 'event';
const LOCAL_DEFAULT_COLOR = '#64b5f6';
const LOCAL_DEFAULT_CALNAME = 'Personal';

const LOCAL_DEFAULT_DISPLAY: CalendarSourceDisplayPrefs = Object.freeze({
	enabled: true,
	showInMonth: true,
	showDayDecoration: false,
	showInTimeline: true,
	showFeaturedCard: false
});

const WEEKDAY_MAP: Record<string, number> = {
	SU: 0,
	MO: 1,
	TU: 2,
	WE: 3,
	TH: 4,
	FR: 5,
	SA: 6
};

const MEETING_URL_REGEX =
	/https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+(?:\?[^\s<>"')]+)?|(?:[a-z0-9-]+\.)?zoom(?:gov)?\.(?:us|com)\/(?:j|my|w|s|wc\/join)\/[^\s<>"')]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"')]+|teams\.live\.com\/meet\/[^\s<>"')]+|meet\.jit\.si\/[^\s<>"')]+|(?:[a-z0-9-]+\.)?webex\.com\/(?:meet|join|webappng)\/[^\s<>"')]+)/i;

const TEXT_ENCODER = new TextEncoder();
const TZID_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat | null>();
const MAX_TZID_CACHE = 64;

function sanitizeCssColor(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/^#[0-9a-f]{3,8}$/i.test(trimmed) || /^[a-z]{3,24}$/i.test(trimmed)) {
		return trimmed;
	}
	if (/^(?:rgb|hsl)a?\(\s*[0-9.,%\s/+-]+\)$/i.test(trimmed)) {
		return trimmed;
	}
	return undefined;
}

function eventOverlapsRange(
	startMs: number,
	endMs: number,
	windowStartMs: number,
	windowEndMs: number
): boolean {
	if (endMs <= startMs) {
		return startMs >= windowStartMs && startMs <= windowEndMs;
	}
	return startMs <= windowEndMs && endMs > windowStartMs;
}

function toLocalDateKey(ms: number): string {
	const d = new Date(ms);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

type PersistedSourcePrefsMap = Record<string, Partial<CalendarSourceDisplayPrefs>>;

interface ParsedRrule {
	freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
	interval: number;
	count?: number;
	untilMs?: number;
	byDay?: Array<{ ordinal: number | null; weekday: number }>;
}

interface ParsedValarm {
	action: string;
	triggerRelativeMs?: number;
	relatedEnd?: boolean;
	triggerAbsoluteMs?: number;
	description?: string;
}

interface ParsedIcsEventDef {
	uid: string;
	title: string;
	dtStart: { ms: number; allDay: boolean };
	durationMs: number;
	location?: string;
	description?: string;
	urlProp?: string;
	meetingUrl?: string;
	calendarName?: string;
	color?: string;
	rrule: ParsedRrule | null;
	rruleRaw?: string;
	exdates: Set<number>;
	exdatesRaw?: string[];
	dtStampRaw?: string;
	alarms?: ParsedValarm[];
	readOnly: boolean;
	sourceId: string;
}

interface LocalIcsRecord {
	uid: string;
	title: string;
	startMs: number;
	endMs: number;
	allDay: boolean;
	location?: string;
	description?: string;
	meetingUrl?: string;
	calendarName?: string;
	color?: string;
	dtStamp: string;
	rruleRaw?: string;
	exdatesRaw?: string[];
	alarms?: ParsedValarm[];
}

/** Extracts the first recognized video-meeting join URL from freeform text. */
export function extractMeetingUrl(...fields: Array<string | undefined>): string | undefined {
	for (const raw of fields) {
		if (!raw) continue;
		const match = raw.match(MEETING_URL_REGEX);
		if (match?.[0]) {
			return match[0].replace(/[.,;>)"']+$/, '');
		}
	}
	return undefined;
}

/** Escapes text per RFC 5545 Section 3.3.11 (`\\`, `\n`, `\;`, `\,`). */
export function escapeIcsText(raw: string): string {
	return raw
		.replace(/\\/g, '\\\\')
		.replace(/\r\n/g, '\\n')
		.replace(/\r/g, '\\n')
		.replace(/\n/g, '\\n')
		.replace(/;/g, '\\;')
		.replace(/,/g, '\\,');
}

function unescapeIcsText(raw: string): string {
	return raw
		.replace(/\\([nN,;\\])/g, (_match, ch: string) => {
			if (ch === 'n' || ch === 'N') return '\n';
			return ch;
		})
		.trim();
}

function sanitizeIcsSingleLine(raw: string): string {
	return raw.replace(/[\r\n]+/g, ' ').trim();
}

function foldIcsLine(line: string): string {
	if (TEXT_ENCODER.encode(line).byteLength <= 75) return line;
	const parts: string[] = [];
	let current = '';
	let currentBytes = 0;
	let limit = 75;
	for (const ch of line) {
		const chBytes = TEXT_ENCODER.encode(ch).byteLength;
		if (currentBytes + chBytes > limit && current.length > 0) {
			parts.push(current);
			current = ch;
			currentBytes = chBytes;
			limit = 74;
		} else {
			current += ch;
			currentBytes += chBytes;
		}
	}
	if (current.length > 0) parts.push(current);
	return parts.join('\r\n ');
}

function formatIsoDurationMs(ms: number): string {
	if (!Number.isFinite(ms) || ms === 0) return 'PT0S';
	const sign = ms < 0 ? '-' : '';
	const absMs = Math.abs(Math.round(ms));
	if (absMs >= DAY_MS && absMs % DAY_MS === 0) {
		return `${sign}P${absMs / DAY_MS}D`;
	}
	const totalSecs = Math.floor(absMs / 1000);
	const hours = Math.floor(totalSecs / 3600);
	const mins = Math.floor((totalSecs % 3600) / 60);
	const secs = totalSecs % 60;
	let out = `${sign}PT`;
	if (hours > 0) out += `${hours}H`;
	if (mins > 0) out += `${mins}M`;
	if (secs > 0 || (hours === 0 && mins === 0)) out += `${secs}S`;
	return out;
}

function formatIcsUtcDateTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, '0');
	return (
		`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
		`T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
	);
}

function formatIcsLocalDate(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function normalizeEventBounds(
	startMs: number,
	endMs: number,
	allDay: boolean
): { startMs: number; endMs: number } {
	const safeStart = Number.isFinite(startMs) ? startMs : Date.now();
	if (allDay) {
		const s = new Date(safeStart);
		const dayStart = new Date(s.getFullYear(), s.getMonth(), s.getDate(), 0, 0, 0, 0).getTime();
		let dayEnd = dayStart + DAY_MS;
		if (Number.isFinite(endMs) && endMs > dayStart) {
			const e = new Date(endMs);
			const eMidnight = new Date(e.getFullYear(), e.getMonth(), e.getDate(), 0, 0, 0, 0).getTime();
			const hasTimeOfDay =
				e.getHours() !== 0 ||
				e.getMinutes() !== 0 ||
				e.getSeconds() !== 0 ||
				e.getMilliseconds() !== 0;
			const candidateEnd = hasTimeOfDay ? eMidnight + DAY_MS : eMidnight;
			dayEnd = Math.max(dayStart + DAY_MS, candidateEnd);
		}
		return { startMs: dayStart, endMs: dayEnd };
	}

	const normEnd = Number.isFinite(endMs) && endMs > safeStart ? endMs : safeStart + 3600_000;
	return { startMs: safeStart, endMs: normEnd };
}

/** Serializes local event records into a valid RFC 5545 `VCALENDAR` document. */
export function serializeLocalIcs(records: readonly LocalIcsRecord[]): string {
	const lines: string[] = [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'PRODID:-//Shell//Local Calendar//EN',
		'CALSCALE:GREGORIAN',
		`X-WR-CALNAME:${escapeIcsText(LOCAL_DEFAULT_CALNAME)}`
	];

	for (const rec of records) {
		lines.push('BEGIN:VEVENT');
		lines.push(`UID:${sanitizeIcsSingleLine(rec.uid)}`);
		lines.push(`DTSTAMP:${sanitizeIcsSingleLine(rec.dtStamp || formatIcsUtcDateTime(Date.now()))}`);
		if (rec.allDay) {
			lines.push(`DTSTART;VALUE=DATE:${formatIcsLocalDate(rec.startMs)}`);
			lines.push(`DTEND;VALUE=DATE:${formatIcsLocalDate(rec.endMs)}`);
		} else {
			lines.push(`DTSTART:${formatIcsUtcDateTime(rec.startMs)}`);
			lines.push(`DTEND:${formatIcsUtcDateTime(rec.endMs)}`);
		}
		lines.push(`SUMMARY:${escapeIcsText(rec.title || 'Untitled Event')}`);
		if (rec.location) {
			lines.push(`LOCATION:${escapeIcsText(rec.location)}`);
		}
		if (rec.description) {
			lines.push(`DESCRIPTION:${escapeIcsText(rec.description)}`);
		}
		if (rec.meetingUrl) {
			lines.push(`URL:${sanitizeIcsSingleLine(rec.meetingUrl)}`);
		}
		if (rec.calendarName && rec.calendarName !== LOCAL_DEFAULT_CALNAME) {
			lines.push(`X-SHELL-CALENDAR:${escapeIcsText(rec.calendarName)}`);
		}
		if (rec.color) {
			lines.push(`COLOR:${sanitizeIcsSingleLine(rec.color)}`);
		}
		if (rec.rruleRaw) {
			lines.push(`RRULE:${sanitizeIcsSingleLine(rec.rruleRaw)}`);
		}
		if (rec.exdatesRaw && rec.exdatesRaw.length > 0) {
			for (const ex of rec.exdatesRaw) {
				lines.push(sanitizeIcsSingleLine(ex));
			}
		}
		if (rec.alarms && rec.alarms.length > 0) {
			for (const alarm of rec.alarms) {
				if (alarm.action.toUpperCase() !== 'DISPLAY') continue;
				lines.push('BEGIN:VALARM');
				lines.push('ACTION:DISPLAY');
				if (alarm.triggerAbsoluteMs !== undefined && Number.isFinite(alarm.triggerAbsoluteMs)) {
					lines.push(`TRIGGER;VALUE=DATE-TIME:${formatIcsUtcDateTime(alarm.triggerAbsoluteMs)}`);
				} else {
					const rel = alarm.triggerRelativeMs ?? -15 * 60_000;
					const related = alarm.relatedEnd ? ';RELATED=END' : '';
					lines.push(`TRIGGER${related}:${formatIsoDurationMs(rel)}`);
				}
				lines.push(`DESCRIPTION:${escapeIcsText(alarm.description || rec.title || 'Reminder')}`);
				lines.push('END:VALARM');
			}
		}
		lines.push('END:VEVENT');
	}

	lines.push('END:VCALENDAR');
	return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

function unfoldIcsLines(content: string): string[] {
	const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
	const rawLines = normalized.split('\n');
	const out: string[] = [];
	for (const line of rawLines) {
		if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
			out[out.length - 1] += line.slice(1);
		} else {
			out.push(line);
		}
	}
	return out;
}

function parseIcsPropLine(line: string): {
	name: string;
	params: Record<string, string>;
	value: string;
} | null {
	let colonIdx = -1;
	let inQuote = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"') inQuote = !inQuote;
		else if (ch === ':' && !inQuote) {
			colonIdx = i;
			break;
		}
	}
	if (colonIdx <= 0) return null;

	const left = line.slice(0, colonIdx);
	const value = line.slice(colonIdx + 1);
	const segments: string[] = [];
	let segStart = 0;
	let segQuoted = false;
	for (let i = 0; i < left.length; i++) {
		const ch = left[i];
		if (ch === '"') segQuoted = !segQuoted;
		else if (ch === ';' && !segQuoted) {
			segments.push(left.slice(segStart, i));
			segStart = i + 1;
		}
	}
	segments.push(left.slice(segStart));
	const name = segments[0].trim().toUpperCase();
	const params: Record<string, string> = {};

	for (let i = 1; i < segments.length; i++) {
		const eq = segments[i].indexOf('=');
		if (eq > 0) {
			const k = segments[i].slice(0, eq).trim().toUpperCase();
			const v = segments[i].slice(eq + 1).trim().replace(/^"|"$/g, '');
			params[k] = v;
		}
	}
	return { name, params, value };
}

function getTzFormatter(rawTzid: string): Intl.DateTimeFormat | null {
	if (TZID_FORMATTER_CACHE.has(rawTzid)) {
		return TZID_FORMATTER_CACHE.get(rawTzid) ?? null;
	}

	const cleaned = rawTzid
		.trim()
		.replace(/^\/(?:freeassociation\.sourceforge\.net|softwarestudio\.org\/Tzfile)\//i, '');
	const candidates = cleaned && cleaned !== rawTzid ? [rawTzid, cleaned] : [rawTzid];

	let formatter: Intl.DateTimeFormat | null = null;
	for (const candidate of candidates) {
		try {
			formatter = new Intl.DateTimeFormat(undefined, {
				timeZone: candidate,
				year: 'numeric',
				month: '2-digit',
				day: '2-digit',
				hour: '2-digit',
				minute: '2-digit',
				second: '2-digit',
				hourCycle: 'h23',
				numberingSystem: 'latn'
			});
			break;
		} catch {
			// Try next candidate
		}
	}

	if (TZID_FORMATTER_CACHE.size >= MAX_TZID_CACHE) {
		const oldestKey = TZID_FORMATTER_CACHE.keys().next().value;
		if (oldestKey !== undefined) TZID_FORMATTER_CACHE.delete(oldestKey);
	}
	TZID_FORMATTER_CACHE.set(rawTzid, formatter);
	return formatter;
}

function readZonedPartsAsUtc(dtf: Intl.DateTimeFormat, epochMs: number): number {
	const parts = dtf.formatToParts(new Date(epochMs));
	const getNum = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
	return Date.UTC(
		getNum('year'),
		getNum('month') - 1,
		getNum('day'),
		getNum('hour') % 24,
		getNum('minute'),
		getNum('second')
	);
}

/**
 * Resolves a wall-clock date/time in an IANA timezone (`TZID`) into UTC epoch ms
 * using `Intl.DateTimeFormat`, falling back cleanly to local time if TZID is unknown.
 */
function zonedWallClockToEpochMs(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second: number,
	tzid: string
): number {
	const approxUtc = Date.UTC(year, month - 1, day, hour, minute, second);
	const dtf = getTzFormatter(tzid);
	if (!dtf) {
		return new Date(year, month - 1, day, hour, minute, second).getTime();
	}
	try {
		const pass1 = approxUtc - (readZonedPartsAsUtc(dtf, approxUtc) - approxUtc);
		return approxUtc - (readZonedPartsAsUtc(dtf, pass1) - pass1);
	} catch {
		return new Date(year, month - 1, day, hour, minute, second).getTime();
	}
}

function parseIcsDateValue(
	rawValue: string,
	params: Record<string, string> = {}
): { ms: number; allDay: boolean } | null {
	const v = rawValue.trim();
	const isDateOnly = params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(v);

	const dateMatch = v.match(/^(\d{4})(\d{2})(\d{2})$/);
	if (isDateOnly && dateMatch) {
		const y = Number(dateMatch[1]);
		const mo = Number(dateMatch[2]);
		const d = Number(dateMatch[3]);
		return {
			ms: new Date(y, mo - 1, d, 0, 0, 0, 0).getTime(),
			allDay: true
		};
	}

	const dtMatch = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i);
	if (!dtMatch) return null;

	const y = Number(dtMatch[1]);
	const mo = Number(dtMatch[2]);
	const d = Number(dtMatch[3]);
	const hh = Number(dtMatch[4]);
	const mm = Number(dtMatch[5]);
	const ss = Number(dtMatch[6]);
	const isUtc = Boolean(dtMatch[7]);

	if (isUtc) {
		return { ms: Date.UTC(y, mo - 1, d, hh, mm, ss), allDay: false };
	}

	const tzid = params.TZID?.trim();
	if (tzid) {
		return { ms: zonedWallClockToEpochMs(y, mo, d, hh, mm, ss, tzid), allDay: false };
	}

	return { ms: new Date(y, mo - 1, d, hh, mm, ss).getTime(), allDay: false };
}

function parseIsoDurationMs(raw: string): number {
	const m = raw.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
	if (!m) return 0;
	const sign = m[1] === '-' ? -1 : 1;
	const weeks = Number(m[2] ?? 0);
	const days = Number(m[3] ?? 0);
	const hours = Number(m[4] ?? 0);
	const mins = Number(m[5] ?? 0);
	const secs = Number(m[6] ?? 0);
	return sign * ((((weeks * 7 + days) * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
}

function parseRrule(raw: string): ParsedRrule | null {
	const parts = raw.trim().split(';');
	const map: Record<string, string> = {};
	for (const part of parts) {
		const eq = part.indexOf('=');
		if (eq > 0) {
			map[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim().toUpperCase();
		}
	}

	const freq = map.FREQ;
	if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') {
		return null;
	}

	const intervalRaw = Number(map.INTERVAL ?? 1);
	const interval = Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.floor(intervalRaw) : 1;
	const countRaw = map.COUNT ? Number(map.COUNT) : undefined;
	const count =
		countRaw !== undefined && Number.isFinite(countRaw) && countRaw > 0
			? Math.floor(countRaw)
			: undefined;

	let untilMs: number | undefined;
	if (map.UNTIL) {
		const parsed = parseIcsDateValue(map.UNTIL);
		if (parsed) {
			untilMs = parsed.allDay ? parsed.ms + DAY_MS - 1 : parsed.ms;
		}
	}

	let byDay: Array<{ ordinal: number | null; weekday: number }> | undefined;
	if (map.BYDAY) {
		const list: Array<{ ordinal: number | null; weekday: number }> = [];
		for (const token of map.BYDAY.split(',')) {
			const match = token.trim().match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
			if (!match) continue;
			const ord = match[1] ? Number(match[1]) : null;
			const wd = WEEKDAY_MAP[match[2]];
			if (wd !== undefined) list.push({ ordinal: ord, weekday: wd });
		}
		if (list.length > 0) byDay = list;
	}

	return { freq, interval, count, untilMs, byDay };
}

function expandRruleStarts(
	dtStartMs: number,
	durationMs: number,
	rrule: ParsedRrule,
	windowStartMs: number,
	windowEndMs: number
): number[] {
	const results: number[] = [];
	const maxEnd = rrule.untilMs !== undefined ? Math.min(windowEndMs, rrule.untilMs) : windowEndMs;
	if (dtStartMs > maxEnd) return results;

	const baseDate = new Date(dtStartMs);
	const baseHour = baseDate.getHours();
	const baseMin = baseDate.getMinutes();
	const baseSec = baseDate.getSeconds();
	const baseMs = baseDate.getMilliseconds();

	let totalProduced = 0;

	const pushIfAllowed = (candidateMs: number): boolean => {
		if (candidateMs < dtStartMs) return true;
		if (rrule.untilMs !== undefined && candidateMs > rrule.untilMs) return false;
		totalProduced++;
		if (rrule.count !== undefined && totalProduced > rrule.count) return false;
		if (candidateMs > windowEndMs) return false;
		if (eventOverlapsRange(candidateMs, candidateMs + durationMs, windowStartMs, windowEndMs)) {
			results.push(candidateMs);
		}
		return results.length < MAX_RRULE_OCCURRENCES && totalProduced < MAX_RRULE_ITERATIONS;
	};

	if (rrule.freq === 'DAILY') {
		let cursor = new Date(dtStartMs);
		if (rrule.count === undefined && dtStartMs + durationMs < windowStartMs) {
			const daysBehind = Math.floor((windowStartMs - durationMs - dtStartMs) / DAY_MS);
			const steps = Math.max(0, Math.floor(daysBehind / rrule.interval) - 1);
			if (steps > 0) cursor.setDate(cursor.getDate() + steps * rrule.interval);
		}
		for (let i = 0; i < MAX_RRULE_ITERATIONS; i++) {
			const t = cursor.getTime();
			if (!pushIfAllowed(t)) break;
			cursor = new Date(
				cursor.getFullYear(),
				cursor.getMonth(),
				cursor.getDate() + rrule.interval,
				baseHour,
				baseMin,
				baseSec,
				baseMs
			);
		}
	} else if (rrule.freq === 'WEEKLY') {
		const targetWeekdays = [
			...new Set(rrule.byDay?.map((d) => d.weekday) ?? [baseDate.getDay()])
		].sort((a, b) => a - b);
		const weekZeroStart = new Date(
			baseDate.getFullYear(),
			baseDate.getMonth(),
			baseDate.getDate() - baseDate.getDay(),
			baseHour,
			baseMin,
			baseSec,
			baseMs
		);

		let weekStep = 0;
		if (rrule.count === undefined && dtStartMs + durationMs < windowStartMs) {
			const weeksBehind = Math.floor((windowStartMs - durationMs - dtStartMs) / (7 * DAY_MS));
			weekStep = Math.max(0, Math.floor(weeksBehind / rrule.interval) - 1) * rrule.interval;
		}

		let done = false;
		for (let iter = 0; iter < MAX_RRULE_ITERATIONS && !done; iter++) {
			for (const wd of targetWeekdays) {
				const cand = new Date(
					weekZeroStart.getFullYear(),
					weekZeroStart.getMonth(),
					weekZeroStart.getDate() + weekStep * 7 + wd,
					baseHour,
					baseMin,
					baseSec,
					baseMs
				);
				if (cand.getTime() < dtStartMs) continue;
				if (!pushIfAllowed(cand.getTime())) {
					done = true;
					break;
				}
			}
			weekStep += rrule.interval;
		}
	} else if (rrule.freq === 'MONTHLY') {
		let monthOffset = 0;
		if (rrule.count === undefined && dtStartMs + durationMs < windowStartMs) {
			const winStart = new Date(windowStartMs - durationMs);
			const monthsBehind =
				(winStart.getFullYear() - baseDate.getFullYear()) * 12 +
				(winStart.getMonth() - baseDate.getMonth());
			monthOffset = Math.max(0, Math.floor(monthsBehind / rrule.interval) - 1) * rrule.interval;
		}

		let done = false;
		for (let iter = 0; iter < MAX_RRULE_ITERATIONS && !done; iter++) {
			const targetYear =
				baseDate.getFullYear() + Math.floor((baseDate.getMonth() + monthOffset) / 12);
			const targetMonth = (((baseDate.getMonth() + monthOffset) % 12) + 12) % 12;
			const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();

			const candidates: number[] = [];
			if (rrule.byDay && rrule.byDay.length > 0) {
				for (const spec of rrule.byDay) {
					const matchingDays: number[] = [];
					for (let d = 1; d <= daysInMonth; d++) {
						if (new Date(targetYear, targetMonth, d).getDay() === spec.weekday) {
							matchingDays.push(d);
						}
					}
					if (spec.ordinal === null) {
						for (const d of matchingDays) {
							candidates.push(
								new Date(targetYear, targetMonth, d, baseHour, baseMin, baseSec, baseMs).getTime()
							);
						}
					} else if (spec.ordinal > 0 && spec.ordinal <= matchingDays.length) {
						const d = matchingDays[spec.ordinal - 1];
						candidates.push(
							new Date(targetYear, targetMonth, d, baseHour, baseMin, baseSec, baseMs).getTime()
						);
					} else if (spec.ordinal < 0 && -spec.ordinal <= matchingDays.length) {
						const d = matchingDays[matchingDays.length + spec.ordinal];
						candidates.push(
							new Date(targetYear, targetMonth, d, baseHour, baseMin, baseSec, baseMs).getTime()
						);
					}
				}
				const uniqueSorted = [...new Set(candidates)].sort((a, b) => a - b);
				candidates.length = 0;
				candidates.push(...uniqueSorted);
			} else {
				const dom = Math.min(baseDate.getDate(), daysInMonth);
				candidates.push(
					new Date(targetYear, targetMonth, dom, baseHour, baseMin, baseSec, baseMs).getTime()
				);
			}

			for (const ms of candidates) {
				if (ms < dtStartMs) continue;
				if (!pushIfAllowed(ms)) {
					done = true;
					break;
				}
			}
			monthOffset += rrule.interval;
		}
	} else if (rrule.freq === 'YEARLY') {
		let yearOffset = 0;
		if (rrule.count === undefined && dtStartMs + durationMs < windowStartMs) {
			const winStart = new Date(windowStartMs - durationMs);
			const yearsBehind = winStart.getFullYear() - baseDate.getFullYear();
			yearOffset = Math.max(0, Math.floor(yearsBehind / rrule.interval) - 1) * rrule.interval;
		}
		for (let iter = 0; iter < 500; iter++) {
			const targetYear = baseDate.getFullYear() + yearOffset;
			const targetMonth = baseDate.getMonth();
			const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
			const dom = Math.min(baseDate.getDate(), daysInMonth);
			const ms = new Date(
				targetYear,
				targetMonth,
				dom,
				baseHour,
				baseMin,
				baseSec,
				baseMs
			).getTime();
			if (ms >= dtStartMs && !pushIfAllowed(ms)) break;
			yearOffset += rrule.interval;
		}
	}

	return results;
}

function parseIcsEventDefs(
	content: string,
	options: {
		fallbackCalendarName?: string;
		readOnly?: boolean;
		sourceId?: string;
	} = {}
): ParsedIcsEventDef[] {
	const lines = unfoldIcsLines(content);
	let calendarName = options.fallbackCalendarName;
	let calendarColor: string | undefined;
	const readOnly = options.readOnly ?? true;
	const sourceId = options.sourceId ?? LOCAL_SOURCE_ID;

	let inEvent = false;
	let inAlarm = false;
	let alarmAction = '';
	let alarmTriggerRaw = '';
	let alarmTriggerParams: Record<string, string> = {};
	let alarmDescription = '';
	let alarms: ParsedValarm[] = [];
	let uid = '';
	let summary = '';
	let location = '';
	let description = '';
	let urlProp = '';
	let googleConf = '';
	let status = '';
	let eventColor = '';
	let eventCalName = '';
	let dtStampRaw = '';
	let dtStart: { ms: number; allDay: boolean } | null = null;
	let dtEnd: { ms: number; allDay: boolean } | null = null;
	let durationProp = '';
	let rruleRaw = '';
	let exdates = new Set<number>();
	let exdatesRaw: string[] = [];
	let eventSeq = 0;

	const defs: ParsedIcsEventDef[] = [];

	const resetAlarm = () => {
		alarmAction = '';
		alarmTriggerRaw = '';
		alarmTriggerParams = {};
		alarmDescription = '';
	};

	const flushAlarm = () => {
		if (alarmAction.toUpperCase() !== 'DISPLAY' || !alarmTriggerRaw) return;
		const valType = alarmTriggerParams.VALUE?.toUpperCase();
		const isAbs = valType === 'DATE-TIME' || /^\d{8}T\d{6}/i.test(alarmTriggerRaw);
		if (isAbs) {
			const parsed = parseIcsDateValue(alarmTriggerRaw, alarmTriggerParams);
			if (parsed) {
				alarms.push({
					action: 'DISPLAY',
					triggerAbsoluteMs: parsed.ms,
					...(alarmDescription ? { description: alarmDescription } : {})
				});
			}
		} else {
			const relMs = parseIsoDurationMs(alarmTriggerRaw);
			alarms.push({
				action: 'DISPLAY',
				triggerRelativeMs: relMs,
				relatedEnd: alarmTriggerParams.RELATED?.toUpperCase() === 'END',
				...(alarmDescription ? { description: alarmDescription } : {})
			});
		}
	};

	const resetEvent = () => {
		inAlarm = false;
		resetAlarm();
		alarms = [];
		uid = '';
		summary = '';
		location = '';
		description = '';
		urlProp = '';
		googleConf = '';
		status = '';
		eventColor = '';
		eventCalName = '';
		dtStampRaw = '';
		dtStart = null;
		dtEnd = null;
		durationProp = '';
		rruleRaw = '';
		exdates = new Set<number>();
		exdatesRaw = [];
	};

	const flushEvent = () => {
		if (!dtStart || status.toUpperCase() === 'CANCELLED') return;
		const title = summary || 'Untitled Event';
		const baseUid = uid || `ics_${++eventSeq}_${dtStart.ms}`;

		let durationMs: number;
		if (dtEnd && dtEnd.ms > dtStart.ms) {
			durationMs = dtEnd.ms - dtStart.ms;
		} else if (durationProp) {
			durationMs = Math.max(0, parseIsoDurationMs(durationProp));
		} else {
			durationMs = dtStart.allDay ? DAY_MS : 3600_000;
		}

		const meetingUrl = extractMeetingUrl(googleConf, urlProp, location, description);
		const rrule = rruleRaw ? parseRrule(rruleRaw) : null;
		const resolvedCalName = eventCalName || calendarName;
		const resolvedColor = sanitizeCssColor(eventColor) ?? sanitizeCssColor(calendarColor);

		defs.push({
			uid: baseUid,
			title,
			dtStart,
			durationMs,
			...(location ? { location } : {}),
			...(description ? { description } : {}),
			...(urlProp ? { urlProp } : {}),
			...(meetingUrl ? { meetingUrl } : {}),
			...(resolvedCalName ? { calendarName: resolvedCalName } : {}),
			...(resolvedColor ? { color: resolvedColor } : {}),
			rrule,
			...(rruleRaw ? { rruleRaw } : {}),
			exdates,
			...(exdatesRaw.length > 0 ? { exdatesRaw } : {}),
			...(dtStampRaw ? { dtStampRaw } : {}),
			...(alarms.length > 0 ? { alarms } : {}),
			readOnly,
			sourceId
		});
	};

	for (const line of lines) {
		if (!line) continue;
		const upper = line.trim().toUpperCase();
		if (upper === 'BEGIN:VEVENT') {
			inEvent = true;
			resetEvent();
			continue;
		}
		if (upper === 'END:VEVENT') {
			if (inEvent) flushEvent();
			inEvent = false;
			inAlarm = false;
			continue;
		}
		if (inEvent && upper === 'BEGIN:VALARM') {
			inAlarm = true;
			resetAlarm();
			continue;
		}
		if (inEvent && upper === 'END:VALARM') {
			if (inAlarm) flushAlarm();
			inAlarm = false;
			continue;
		}

		const prop = parseIcsPropLine(line);
		if (!prop) continue;

		if (inEvent && inAlarm) {
			switch (prop.name) {
				case 'ACTION':
					alarmAction = prop.value.trim();
					break;
				case 'TRIGGER':
					alarmTriggerRaw = prop.value.trim();
					alarmTriggerParams = prop.params;
					break;
				case 'DESCRIPTION':
					alarmDescription = unescapeIcsText(prop.value);
					break;
			}
			continue;
		}

		if (!inEvent) {
			if (prop.name === 'X-WR-CALNAME' && prop.value.trim()) {
				calendarName = unescapeIcsText(prop.value);
			} else if (
				(prop.name === 'COLOR' || prop.name === 'X-APPLE-CALENDAR-COLOR') &&
				prop.value.trim()
			) {
				calendarColor = prop.value.trim();
			}
			continue;
		}

		switch (prop.name) {
			case 'UID':
				uid = prop.value.trim();
				break;
			case 'DTSTAMP':
				dtStampRaw = prop.value.trim();
				break;
			case 'SUMMARY':
				summary = unescapeIcsText(prop.value);
				break;
			case 'LOCATION':
				location = unescapeIcsText(prop.value);
				break;
			case 'DESCRIPTION':
				description = unescapeIcsText(prop.value);
				break;
			case 'URL':
				urlProp = prop.value.trim();
				break;
			case 'X-GOOGLE-CONFERENCE':
				googleConf = prop.value.trim();
				break;
			case 'COLOR':
				eventColor = prop.value.trim();
				break;
			case 'X-SHELL-CALENDAR':
				eventCalName = unescapeIcsText(prop.value);
				break;
			case 'STATUS':
				status = prop.value.trim();
				break;
			case 'DTSTART':
				dtStart = parseIcsDateValue(prop.value, prop.params);
				break;
			case 'DTEND':
				dtEnd = parseIcsDateValue(prop.value, prop.params);
				break;
			case 'DURATION':
				durationProp = prop.value.trim();
				break;
			case 'RRULE':
				rruleRaw = prop.value.trim();
				break;
			case 'EXDATE':
				exdatesRaw.push(line.trim());
				for (const item of prop.value.split(',')) {
					const parsed = parseIcsDateValue(item, prop.params);
					if (parsed) exdates.add(parsed.ms);
				}
				break;
		}
	}

	return defs;
}

function expandIcsEventDefs(
	defs: readonly ParsedIcsEventDef[],
	windowStartMs: number,
	windowEndMs: number,
	defaultColor?: string
): CalendarEvent[] {
	const events: CalendarEvent[] = [];
	for (const def of defs) {
		const occurrenceStarts = def.rrule
			? expandRruleStarts(def.dtStart.ms, def.durationMs, def.rrule, windowStartMs, windowEndMs)
			: eventOverlapsRange(def.dtStart.ms, def.dtStart.ms + def.durationMs, windowStartMs, windowEndMs)
				? [def.dtStart.ms]
				: [];

		for (const startMs of occurrenceStarts) {
			if (def.exdates.has(startMs)) continue;
			const resolvedColor = def.color ?? defaultColor;
			events.push({
				id: def.rrule ? `${def.uid}@${startMs}` : def.uid,
				sourceId: def.sourceId,
				title: def.title,
				startMs,
				endMs: startMs + def.durationMs,
				allDay: def.dtStart.allDay,
				style: 'block',
				readOnly: def.readOnly || Boolean(def.rrule),
				...(def.location ? { location: def.location } : {}),
				...(def.description ? { description: def.description } : {}),
				...(def.meetingUrl ? { meetingUrl: def.meetingUrl } : {}),
				...(def.calendarName ? { calendarName: def.calendarName } : {}),
				...(resolvedColor ? { color: resolvedColor } : {})
			});
		}
	}
	return events;
}

/**
 * Pure RFC 5545 `.ics` parser producing {@link CalendarEvent} instances
 * falling within `[windowStartMs, windowEndMs]`.
 */
export function parseIcsEvents(
	content: string,
	windowStartMs: number,
	windowEndMs: number,
	fallbackCalendarName?: string
): CalendarEvent[] {
	const defs = parseIcsEventDefs(content, { fallbackCalendarName, readOnly: true });
	return expandIcsEventDefs(defs, windowStartMs, windowEndMs);
}

function defToLocalRecord(def: ParsedIcsEventDef): LocalIcsRecord {
	const bounds = normalizeEventBounds(def.dtStart.ms, def.dtStart.ms + def.durationMs, def.dtStart.allDay);
	return {
		uid: def.uid,
		title: def.title,
		startMs: bounds.startMs,
		endMs: bounds.endMs,
		allDay: def.dtStart.allDay,
		...(def.location ? { location: def.location } : {}),
		...(def.description ? { description: def.description } : {}),
		...(def.urlProp || def.meetingUrl ? { meetingUrl: def.urlProp || def.meetingUrl } : {}),
		...(def.calendarName ? { calendarName: def.calendarName } : {}),
		...(def.color ? { color: def.color } : {}),
		dtStamp: def.dtStampRaw || formatIcsUtcDateTime(Date.now()),
		...(def.rruleRaw ? { rruleRaw: def.rruleRaw } : {}),
		...(def.exdatesRaw ? { exdatesRaw: def.exdatesRaw } : {}),
		...(def.alarms && def.alarms.length > 0 ? { alarms: def.alarms } : {})
	};
}

function localRecordToDef(rec: LocalIcsRecord): ParsedIcsEventDef {
	const durationMs = Math.max(rec.allDay ? DAY_MS : 60_000, rec.endMs - rec.startMs);
	const rrule = rec.rruleRaw ? parseRrule(rec.rruleRaw) : null;
	const exdates = new Set<number>();
	if (rec.exdatesRaw) {
		for (const rawLine of rec.exdatesRaw) {
			const prop = parseIcsPropLine(rawLine);
			if (!prop) continue;
			for (const item of prop.value.split(',')) {
				const parsed = parseIcsDateValue(item, prop.params);
				if (parsed) exdates.add(parsed.ms);
			}
		}
	}
	const meetingUrl =
		rec.meetingUrl?.trim() || extractMeetingUrl(rec.location, rec.description) || undefined;
	return {
		uid: rec.uid,
		title: rec.title,
		dtStart: { ms: rec.startMs, allDay: rec.allDay },
		durationMs,
		...(rec.location ? { location: rec.location } : {}),
		...(rec.description ? { description: rec.description } : {}),
		...(rec.meetingUrl ? { urlProp: rec.meetingUrl } : {}),
		...(meetingUrl ? { meetingUrl } : {}),
		calendarName: rec.calendarName || LOCAL_DEFAULT_CALNAME,
		...(rec.color ? { color: rec.color } : {}),
		rrule,
		...(rec.rruleRaw ? { rruleRaw: rec.rruleRaw } : {}),
		exdates,
		...(rec.exdatesRaw ? { exdatesRaw: rec.exdatesRaw } : {}),
		...(rec.alarms && rec.alarms.length > 0 ? { alarms: rec.alarms } : {}),
		dtStampRaw: rec.dtStamp,
		readOnly: false,
		sourceId: LOCAL_SOURCE_ID
	};
}

async function writePrivateFileAsync(
	filePath: string,
	text: string,
	signal?: AbortSignal
): Promise<boolean> {
	try {
		await writeText(filePath, text, { atomic: true, mkdir: true, mode: 0o600, signal });
		return true;
	} catch {
		return false;
	}
}

function createPrivateFsAdapter(): StorageFsAdapter {
	return {
		readText(filePath: string): string | null {
			try {
				return readTextSync(filePath);
			} catch {
				return null;
			}
		},
		writeAtomic(filePath: string, text: string): boolean {
			try {
				writeTextSync(filePath, text, { atomic: true, mkdir: true, mode: 0o600 });
				return true;
			} catch {
				return false;
			}
		},
		writeAtomicAsync(filePath: string, text: string): Promise<boolean> {
			return writePrivateFileAsync(filePath, text);
		}
	};
}

async function listDirEntriesAsync(
	dirPath: string,
	signal?: AbortSignal
): Promise<Array<{ name: string; isDir: boolean }>> {
	try {
		const entries = await listDir(dirPath, { signal });
		return entries.map((e) => ({ name: e.name, isDir: e.kind === 'directory' }));
	} catch {
		return [];
	}
}

async function collectIcsFilesAsync(
	roots: string[],
	excludeNormalizedPath?: string,
	signal?: AbortSignal
): Promise<Array<{ path: string; calName: string }>> {
	const found: Array<{ path: string; calName: string }> = [];
	const seen = new Set<string>();

	const walk = async (target: string, depth: number, inheritedName: string): Promise<void> => {
		if (signal?.aborted || found.length >= MAX_ICS_FILES || depth > MAX_SCAN_DEPTH) return;
		const clean = normalizePosixPath(target.replace(/\/+$/, ''));
		if (!clean || seen.has(clean)) return;
		seen.add(clean);

		if (clean.toLowerCase().endsWith('.ics')) {
			if (excludeNormalizedPath && clean === excludeNormalizedPath) return;
			const base = clean.slice(clean.lastIndexOf('/') + 1).replace(/\.ics$/i, '');
			found.push({ path: clean, calName: inheritedName || base });
			return;
		}

		const entries = await listDirEntriesAsync(clean, signal);
		for (const entry of entries) {
			if (signal?.aborted || found.length >= MAX_ICS_FILES) break;
			if (entry.name.startsWith('.')) continue;
			const full = normalizePosixPath(`${clean}/${entry.name}`);
			if (entry.isDir) {
				await walk(full, depth + 1, entry.name);
			} else if (entry.name.toLowerCase().endsWith('.ics')) {
				if (excludeNormalizedPath && full === excludeNormalizedPath) continue;
				const base = entry.name.replace(/\.ics$/i, '');
				found.push({ path: full, calName: inheritedName || base });
			}
		}
	};

	for (const root of roots) {
		if (signal?.aborted) break;
		await walk(expandTilde(root), 0, '');
	}
	return found;
}

async function readFileAsync(filePath: string, signal?: AbortSignal): Promise<string | null> {
	try {
		return await readText(filePath, { signal });
	} catch {
		return null;
	}
}

function parseKhalTimestamp(raw: string): { ms: number; allDay: boolean } | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const dtMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
	if (dtMatch) {
		const y = Number(dtMatch[1]);
		const mo = Number(dtMatch[2]);
		const d = Number(dtMatch[3]);
		if (dtMatch[4] === undefined) {
			return { ms: new Date(y, mo - 1, d, 0, 0, 0, 0).getTime(), allDay: true };
		}
		return {
			ms: new Date(
				y,
				mo - 1,
				d,
				Number(dtMatch[4]),
				Number(dtMatch[5]),
				Number(dtMatch[6] ?? 0)
			).getTime(),
			allDay: false
		};
	}
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? { ms: parsed, allDay: false } : null;
}

function mergeDisplayPrefs(
	base: CalendarSourceDisplayPrefs,
	sourceDefaults?: Partial<CalendarSourceDisplayPrefs>,
	userOverrides?: Partial<CalendarSourceDisplayPrefs>
): CalendarSourceDisplayPrefs {
	const merged: CalendarSourceDisplayPrefs = {
		enabled: userOverrides?.enabled ?? sourceDefaults?.enabled ?? base.enabled,
		showInMonth: userOverrides?.showInMonth ?? sourceDefaults?.showInMonth ?? base.showInMonth,
		showDayDecoration:
			userOverrides?.showDayDecoration ??
			sourceDefaults?.showDayDecoration ??
			base.showDayDecoration,
		showInTimeline:
			userOverrides?.showInTimeline ?? sourceDefaults?.showInTimeline ?? base.showInTimeline,
		showFeaturedCard:
			userOverrides?.showFeaturedCard ?? sourceDefaults?.showFeaturedCard ?? base.showFeaturedCard
	};
	const accent = userOverrides?.accentColor ?? sourceDefaults?.accentColor ?? base.accentColor;
	if (accent) merged.accentColor = accent;
	return merged;
}

class LocalCalendarProvider implements CalendarContract {
	readonly id = 'calendar';
	readonly apiVersion = 1 as const;
	readonly writable = true;

	#ctx: ModuleContext;
	#started = false;
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#nextBoundaryTimer: ReturnType<typeof setTimeout> | null = null;
	#sessionResumeUnsub: Unsubscribe | null = null;
	#pauseUnsubs: Unsubscribe[] = [];
	#lastRefreshAtMs = 0;
	#ioAbort: AbortController | null = null;
	#refreshSeq = 0;
	#upcomingWindowDateKey = '';
	#khalChecked = false;
	#khalBin: string | null = null;
	#refreshIntervalMs: number;
	#configuredPaths: string[];
	#localIcsPath: string;
	#prefsPath: string;
	#useKhal: boolean;

	// Cached event definitions & writable local.ics records
	#localLoaded = false;
	#localLoadPromise: Promise<void> | null = null;
	#localRecords: LocalIcsRecord[] = [];
	#localDefs: ParsedIcsEventDef[] = [];
	#externalIcsDefs: ParsedIcsEventDef[] = [];
	#khalEvents: CalendarEvent[] = [];
	#localOpChain: Promise<void> = Promise.resolve();
	#localMutationSeq = 0;

	// Pluggable external sources & persisted display preferences
	#externalSources = new Map<string, CalendarSource>();
	#prefsStore: JsonStore<PersistedSourcePrefsMap> | null = null;
	#prefsOverrides: PersistedSourcePrefsMap = {};

	// Single next-deadline VALARM notification timer
	#alarmTimer: ReturnType<typeof setTimeout> | null = null;
	#firedAlarmKeys = new Set<string>();

	// Reactive state
	#events = $state.raw<CalendarEvent[]>([]);
	#nextMeeting = $state.raw<CalendarEvent | null>(null);
	#revision = $state(0);

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		const cfgInterval = Number(
			ctx.config.refreshIntervalMs ?? ctx.config['refresh-interval-ms'] ?? DEFAULT_REFRESH_MS
		);
		this.#refreshIntervalMs =
			Number.isFinite(cfgInterval) && cfgInterval >= 60_000 ? cfgInterval : DEFAULT_REFRESH_MS;
		this.#useKhal = ctx.config.khal !== false;

		const rawPaths = ctx.config.paths ?? ctx.config.icsPaths ?? ctx.config['ics-paths'];
		this.#configuredPaths = Array.isArray(rawPaths)
			? rawPaths.map((p) => String(p).trim()).filter(Boolean)
			: typeof rawPaths === 'string' && rawPaths.trim()
				? [rawPaths.trim()]
				: [];

		const cfgLocalIcs = ctx.config.localIcsPath ?? ctx.config['local-ics-path'];
		this.#localIcsPath = normalizePosixPath(
			typeof cfgLocalIcs === 'string' && cfgLocalIcs.trim()
				? expandTilde(cfgLocalIcs.trim())
				: `${getDataDir('shell')}/calendars/local.ics`
		);

		const cfgPrefsPath = ctx.config.prefsPath ?? ctx.config['prefs-path'];
		this.#prefsPath = normalizePosixPath(
			typeof cfgPrefsPath === 'string' && cfgPrefsPath.trim()
				? expandTilde(cfgPrefsPath.trim())
				: `${getStateDir('shell')}/calendar_sources_prefs.json`
		);
	}

	get events(): CalendarEvent[] {
		return this.#events;
	}

	get nextMeeting(): CalendarEvent | null {
		return this.#nextMeeting;
	}

	get revision(): number {
		let rev = this.#revision;
		for (const src of this.#externalSources.values()) {
			if (typeof src.revision === 'number') {
				rev += src.revision;
			}
		}
		return rev;
	}

	get sources(): CalendarSourceSummary[] {
		// Track local reactive state changes (source registration & display prefs)
		void this.#revision;

		const localDisplay = this.#getLocalDisplayPrefs();
		const list: CalendarSourceSummary[] = [
			{
				id: LOCAL_SOURCE_ID,
				label: LOCAL_DEFAULT_LABEL,
				icon: LOCAL_DEFAULT_ICON,
				kind: 'events',
				readOnly: false,
				color: localDisplay.accentColor ?? LOCAL_DEFAULT_COLOR,
				display: localDisplay,
				capabilities: {
					events: true,
					dayDecoration: false,
					featuredCard: false
				}
			}
		];

		for (const src of this.#externalSources.values()) {
			const display = this.#getExternalDisplayPrefs(src);
			list.push({
				id: src.id,
				label: src.label,
				icon: src.icon,
				kind: src.kind,
				readOnly: src.readOnly ?? true,
				color: display.accentColor ?? src.defaultColor,
				display,
				capabilities: {
					events: typeof src.getEvents === 'function',
					dayDecoration: typeof src.getDayDecoration === 'function',
					featuredCard: typeof src.getFeaturedCard === 'function'
				}
			});
		}

		return list;
	}

	#ensurePrefsStore(): void {
		if (this.#prefsStore) return;
		this.#prefsStore = new JsonStore<PersistedSourcePrefsMap>({
			path: this.#prefsPath,
			defaults: {},
			version: 1,
			debounceMs: 120,
			fs: createPrivateFsAdapter()
		});
		const saved = this.#prefsStore.current;
		if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
			this.#prefsOverrides = { ...saved };
		}
	}

	#getLocalDisplayPrefs(): CalendarSourceDisplayPrefs {
		return mergeDisplayPrefs(
			LOCAL_DEFAULT_DISPLAY,
			undefined,
			this.#prefsOverrides[LOCAL_SOURCE_ID]
		);
	}

	#getExternalDisplayPrefs(src: CalendarSource): CalendarSourceDisplayPrefs {
		const base: CalendarSourceDisplayPrefs = {
			enabled: true,
			showInMonth: src.kind === 'events',
			showDayDecoration: typeof src.getDayDecoration === 'function',
			showInTimeline: typeof src.getEvents === 'function',
			showFeaturedCard: typeof src.getFeaturedCard === 'function'
		};
		return mergeDisplayPrefs(base, src.defaultDisplay, this.#prefsOverrides[src.id]);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ioAbort = new AbortController();
		this.#ctx.scope.add(() => this.stop());
		this.#ensurePrefsStore();

		const session = this.#ctx.useOptional<SessionContract>('session');
		if (session?.onResume) {
			this.#sessionResumeUnsub = session.onResume(() => {
				this.#resumeFromPause(true);
			});
		}

		this.#pauseUnsubs.push(
			this.#ctx.on('session:locked', () => {
				this.#pauseBackgroundTimers();
			}),
			this.#ctx.on('suspend', () => {
				this.#pauseBackgroundTimers();
			}),
			this.#ctx.on('wm:outputs-power', (payload: unknown) => {
				if (payload && typeof payload === 'object' && (payload as { on?: unknown }).on === false) {
					this.#pauseBackgroundTimers();
				} else {
					this.#resumeFromPause(false);
				}
			}),
			this.#ctx.on('session:unlocked', () => {
				this.#resumeFromPause(false);
			}),
			this.#ctx.on('resume', () => {
				this.#resumeFromPause(Date.now() - this.#lastRefreshAtMs > 2000);
			}),
			this.#ctx.on('system:resume', () => {
				this.#resumeFromPause(Date.now() - this.#lastRefreshAtMs > 2000);
			}),
			this.#ctx.on('session:idle-resumed', () => {
				this.#resumeFromPause(false);
			})
		);

		void this.#refreshLocalSources().finally(() => {
			this.#armRefreshTimer();
		});
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#refreshSeq += 1;

		try {
			this.#ioAbort?.abort();
		} catch {
			// ignore
		}
		this.#ioAbort = null;

		if (this.#sessionResumeUnsub) {
			try {
				this.#sessionResumeUnsub();
			} catch {
				// ignore
			}
			this.#sessionResumeUnsub = null;
		}
		for (const unsub of this.#pauseUnsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}

		this.#pauseBackgroundTimers();
		if (this.#alarmTimer !== null) {
			clearTimeout(this.#alarmTimer);
			this.#alarmTimer = null;
		}
		this.#prefsStore?.destroy();
		this.#prefsStore = null;
		this.#externalSources.clear();
	}

	#isSessionPaused(): boolean {
		const currentSession = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(currentSession?.locked || currentSession?.dpmsOff || currentSession?.suspended);
	}

	#clearRefreshTimer(): void {
		if (this.#refreshTimer !== null) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
	}

	#clearBoundaryTimer(): void {
		if (this.#nextBoundaryTimer !== null) {
			clearTimeout(this.#nextBoundaryTimer);
			this.#nextBoundaryTimer = null;
		}
	}

	#pauseBackgroundTimers(): void {
		this.#clearRefreshTimer();
		this.#clearBoundaryTimer();
	}

	#armRefreshTimer(): void {
		this.#clearRefreshTimer();
		if (!this.#started || this.#isSessionPaused()) return;
		const nowMs = Date.now();
		const elapsedMs = this.#lastRefreshAtMs > 0 ? Math.max(0, nowMs - this.#lastRefreshAtMs) : 0;
		const remainingMs =
			this.#lastRefreshAtMs > 0
				? Math.max(1000, this.#refreshIntervalMs - elapsedMs)
				: this.#refreshIntervalMs;
		const delayMs = Math.min(2_147_483_000, remainingMs);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			if (!this.#started || this.#isSessionPaused()) return;
			void this.#refreshLocalSources().finally(() => {
				this.#armRefreshTimer();
			});
		}, delayMs);
	}

	#resumeFromPause(forceRefresh = false): void {
		if (!this.#started || this.#isSessionPaused()) return;
		this.#recomputeNextMeeting();
		this.#rearmNextAlarmTimer();
		const stale =
			forceRefresh ||
			this.#lastRefreshAtMs === 0 ||
			Date.now() - this.#lastRefreshAtMs >= this.#refreshIntervalMs;
		if (stale) {
			void this.#refreshLocalSources().finally(() => {
				this.#armRefreshTimer();
			});
		} else {
			this.#armRefreshTimer();
		}
	}

	registerSource(source: CalendarSource): Unsubscribe {
		if (!source || !source.id || source.id === LOCAL_SOURCE_ID) {
			return () => {};
		}
		this.#externalSources.set(source.id, source);
		this.#revision += 1;

		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			if (this.#externalSources.get(source.id) === source) {
				this.#externalSources.delete(source.id);
				this.#revision += 1;
			}
		};
	}

	unregisterSource(id: string): void {
		if (!id || id === LOCAL_SOURCE_ID) return;
		if (this.#externalSources.delete(id)) {
			this.#revision += 1;
		}
	}

	setSourceEnabled(id: string, enabled: boolean): void {
		this.updateSourceDisplay(id, { enabled: Boolean(enabled) });
	}

	updateSourceDisplay(id: string, patch: Partial<CalendarSourceDisplayPrefs>): void {
		if (!id) return;
		this.#ensurePrefsStore();
		const prev = this.#prefsOverrides[id] ?? {};
		const next: Partial<CalendarSourceDisplayPrefs> = { ...prev, ...patch };
		if ('accentColor' in patch) {
			const cleanColor = sanitizeCssColor(patch.accentColor);
			if (cleanColor) next.accentColor = cleanColor;
			else delete next.accentColor;
		}
		this.#prefsOverrides = {
			...this.#prefsOverrides,
			[id]: next
		};
		this.#prefsStore?.set(this.#prefsOverrides);
		if (id === LOCAL_SOURCE_ID) {
			this.#rebuildUpcomingWindow();
		}
		this.#revision += 1;
	}

	#expandLocalRange(startMs: number, endMs: number): CalendarEvent[] {
		const localPrefs = this.#getLocalDisplayPrefs();
		if (!localPrefs.enabled) return [];

		const defaultColor = localPrefs.accentColor ?? LOCAL_DEFAULT_COLOR;
		const writableEvents = expandIcsEventDefs(this.#localDefs, startMs, endMs, defaultColor);
		const readOnlyIcsEvents = expandIcsEventDefs(
			this.#externalIcsDefs,
			startMs,
			endMs,
			defaultColor
		);

		// Deduplicate khal entries against ICS events by (startMs + lowercased title)
		const icsKeys = new Map<string, number>();
		const out: CalendarEvent[] = [...writableEvents, ...readOnlyIcsEvents];
		for (let i = 0; i < out.length; i++) {
			const ev = out[i];
			icsKeys.set(`${ev.startMs}|${ev.title.toLowerCase()}`, i);
		}

		for (const khalEv of this.#khalEvents) {
			if (!eventOverlapsRange(khalEv.startMs, khalEv.endMs, startMs, endMs)) continue;
			const key = `${khalEv.startMs}|${khalEv.title.toLowerCase()}`;
			const existingIdx = icsKeys.get(key);
			if (existingIdx !== undefined) {
				const existing = out[existingIdx];
				if (!existing.meetingUrl && khalEv.meetingUrl) {
					out[existingIdx] = { ...existing, meetingUrl: khalEv.meetingUrl };
				}
				continue;
			}
			icsKeys.set(key, out.length);
			out.push({
				...khalEv,
				sourceId: LOCAL_SOURCE_ID,
				style: khalEv.style ?? 'block',
				readOnly: true,
				color: khalEv.color ?? defaultColor
			});
		}

		return out;
	}

	getEventsInRange(startMs: number, endMs: number): CalendarEvent[] {
		// Track both local mutations and reactive external source revisions
		void this.revision;

		if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
			return [];
		}

		const merged: CalendarEvent[] = this.#expandLocalRange(startMs, endMs);

		for (const src of this.#externalSources.values()) {
			const prefs = this.#getExternalDisplayPrefs(src);
			if (!prefs.enabled || typeof src.getEvents !== 'function') continue;

			try {
				const raw = src.getEvents(startMs, endMs);
				if (!Array.isArray(raw)) continue;
				for (const ev of raw) {
					if (!ev || !eventOverlapsRange(ev.startMs, ev.endMs, startMs, endMs)) continue;
					merged.push({
						...ev,
						sourceId: ev.sourceId ?? src.id,
						readOnly: ev.readOnly ?? (src.readOnly ?? true),
						calendarName: ev.calendarName ?? src.label,
						color: prefs.accentColor ?? ev.color ?? src.defaultColor
					});
				}
			} catch {
				// Isolate errors from external calendar sources
			}
		}

		merged.sort(
			(a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.title.localeCompare(b.title)
		);
		return merged;
	}

	getDayDecorations(dateKey: string, date: Date): CalendarDayDecoration[] {
		void this.revision;

		const out: CalendarDayDecoration[] = [];
		for (const src of this.#externalSources.values()) {
			const prefs = this.#getExternalDisplayPrefs(src);
			if (!prefs.enabled || !prefs.showDayDecoration || typeof src.getDayDecoration !== 'function') {
				continue;
			}
			try {
				const dec = src.getDayDecoration(dateKey, date);
				if (!dec) continue;
				out.push({
					...dec,
					sourceId: dec.sourceId || src.id,
					color: dec.color ?? prefs.accentColor ?? src.defaultColor
				});
			} catch {
				// Isolate errors from external calendar sources
			}
		}
		return out;
	}

	getFeaturedCards(dateKey: string, date: Date): CalendarFeaturedCard[] {
		void this.revision;

		const out: CalendarFeaturedCard[] = [];
		for (const src of this.#externalSources.values()) {
			const prefs = this.#getExternalDisplayPrefs(src);
			if (!prefs.enabled || !prefs.showFeaturedCard || typeof src.getFeaturedCard !== 'function') {
				continue;
			}
			try {
				const card = src.getFeaturedCard(dateKey, date);
				if (!card) continue;
				out.push({
					...card,
					sourceId: card.sourceId || src.id
				});
			} catch {
				// Isolate errors from external calendar sources
			}
		}
		return out;
	}

	#applyLocalRecords(records: LocalIcsRecord[]): void {
		this.#localRecords = records;
		this.#localDefs = records.map(localRecordToDef);
	}

	async #ensureLocalLoaded(): Promise<void> {
		if (this.#localLoaded) return;
		if (!this.#localLoadPromise) {
			const mutSeqAtStart = this.#localMutationSeq;
			this.#localLoadPromise = (async () => {
				const raw = await readFileAsync(this.#localIcsPath, this.#ioAbort?.signal);
				if (this.#localMutationSeq !== mutSeqAtStart) return;
				if (!raw) {
					this.#applyLocalRecords([]);
				} else {
					const defs = parseIcsEventDefs(raw, {
						fallbackCalendarName: LOCAL_DEFAULT_CALNAME,
						readOnly: false,
						sourceId: LOCAL_SOURCE_ID
					});
					this.#applyLocalRecords(defs.map(defToLocalRecord));
				}
				this.#localLoaded = true;
			})().catch((err) => {
				this.#localLoadPromise = null;
				throw err;
			});
		}
		await this.#localLoadPromise;
	}

	#enqueueLocalOp<T>(fn: () => Promise<T>): Promise<T> {
		const task = this.#localOpChain.then(fn, fn);
		this.#localOpChain = task.then(
			() => undefined,
			() => undefined
		);
		return task;
	}

	async #commitLocalRecords(nextRecords: LocalIcsRecord[]): Promise<void> {
		const payload = serializeLocalIcs(nextRecords);
		const ok = await writePrivateFileAsync(this.#localIcsPath, payload);
		if (!ok) {
			throw new Error(`Failed to persist local calendar file "${this.#localIcsPath}"`);
		}
		this.#localMutationSeq += 1;
		this.#localLoaded = true;
		this.#applyLocalRecords(nextRecords);
	}

	#recordToCalendarEvent(rec: LocalIcsRecord): CalendarEvent {
		const localPrefs = this.#getLocalDisplayPrefs();
		const color = rec.color ?? localPrefs.accentColor ?? LOCAL_DEFAULT_COLOR;
		const meetingUrl =
			rec.meetingUrl?.trim() || extractMeetingUrl(rec.location, rec.description) || undefined;
		return {
			id: rec.uid,
			sourceId: LOCAL_SOURCE_ID,
			title: rec.title,
			startMs: rec.startMs,
			endMs: rec.endMs,
			allDay: rec.allDay,
			style: 'block',
			readOnly: false,
			calendarName: rec.calendarName || LOCAL_DEFAULT_CALNAME,
			color,
			...(rec.location ? { location: rec.location } : {}),
			...(rec.description ? { description: rec.description } : {}),
			...(meetingUrl ? { meetingUrl } : {})
		};
	}

	createEvent(input: CalendarEventInput): Promise<CalendarEvent> {
		return this.#enqueueLocalOp(async () => {
			await this.#ensureLocalLoaded();

			const allDay = Boolean(input.allDay);
			const bounds = normalizeEventBounds(input.startMs, input.endMs, allDay);
			const title = (input.title ?? '').trim() || 'Untitled Event';
			const location = input.location?.trim() || undefined;
			const description = input.description?.trim() || undefined;
			const meetingUrl =
				input.meetingUrl?.trim() || extractMeetingUrl(location, description) || undefined;
			const calendarName = input.calendarName?.trim() || LOCAL_DEFAULT_CALNAME;
			const color = sanitizeCssColor(input.color);
			const uid = `shell-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@local`;

			const rec: LocalIcsRecord = {
				uid,
				title,
				startMs: bounds.startMs,
				endMs: bounds.endMs,
				allDay,
				dtStamp: formatIcsUtcDateTime(Date.now()),
				calendarName,
				...(location ? { location } : {}),
				...(description ? { description } : {}),
				...(meetingUrl ? { meetingUrl } : {}),
				...(color ? { color } : {})
			};

			await this.#commitLocalRecords([...this.#localRecords, rec]);
			this.#rebuildUpcomingWindow();
			this.#revision += 1;
			return this.#recordToCalendarEvent(rec);
		});
	}

	updateEvent(id: string, patch: Partial<CalendarEventInput>): Promise<CalendarEvent | null> {
		return this.#enqueueLocalOp(async () => {
			await this.#ensureLocalLoaded();
			const idx = this.#localRecords.findIndex((r) => r.uid === id);
			if (idx < 0) return null;

			const prev = this.#localRecords[idx];
			const allDay = patch.allDay !== undefined ? Boolean(patch.allDay) : prev.allDay;
			const rawStart = patch.startMs !== undefined ? patch.startMs : prev.startMs;
			const rawEnd = patch.endMs !== undefined ? patch.endMs : prev.endMs;
			const bounds = normalizeEventBounds(rawStart, rawEnd, allDay);

			const title =
				patch.title !== undefined ? patch.title.trim() || 'Untitled Event' : prev.title;
			const location =
				'location' in patch ? patch.location?.trim() || undefined : prev.location;
			const description =
				'description' in patch ? patch.description?.trim() || undefined : prev.description;
			const meetingUrl =
				'meetingUrl' in patch
					? patch.meetingUrl?.trim() || extractMeetingUrl(location, description) || undefined
					: prev.meetingUrl || extractMeetingUrl(location, description) || undefined;
			const calendarName =
				'calendarName' in patch
					? patch.calendarName?.trim() || LOCAL_DEFAULT_CALNAME
					: prev.calendarName;
			const color = 'color' in patch ? sanitizeCssColor(patch.color) : prev.color;

			const updated: LocalIcsRecord = {
				...prev,
				title,
				startMs: bounds.startMs,
				endMs: bounds.endMs,
				allDay,
				dtStamp: formatIcsUtcDateTime(Date.now()),
				calendarName,
				location,
				description,
				meetingUrl,
				color
			};

			const nextRecords = [...this.#localRecords];
			nextRecords[idx] = updated;
			await this.#commitLocalRecords(nextRecords);
			this.#rebuildUpcomingWindow();
			this.#revision += 1;
			return this.#recordToCalendarEvent(updated);
		});
	}

	deleteEvent(id: string): Promise<boolean> {
		return this.#enqueueLocalOp(async () => {
			await this.#ensureLocalLoaded();
			const idx = this.#localRecords.findIndex((r) => r.uid === id);
			if (idx < 0) return false;

			const nextRecords = this.#localRecords.filter((r) => r.uid !== id);
			await this.#commitLocalRecords(nextRecords);
			this.#rebuildUpcomingWindow();
			this.#revision += 1;
			return true;
		});
	}

	#recomputeNextMeeting(): void {
		if (this.#nextBoundaryTimer !== null) {
			clearTimeout(this.#nextBoundaryTimer);
			this.#nextBoundaryTimer = null;
		}

		const nowMs = Date.now();
		const todayKey = toLocalDateKey(nowMs);
		if (this.#upcomingWindowDateKey && this.#upcomingWindowDateKey !== todayKey) {
			this.#rebuildUpcomingWindow();
			return;
		}

		const upcoming =
			this.#events.find((e) => !e.allDay && e.style !== 'marker' && e.endMs > nowMs) ?? null;
		this.#nextMeeting = upcoming;

		// Schedule a single zero-polling timer to advance `nextMeeting` on end or roll over at midnight
		if (this.#started && !this.#isSessionPaused() && (upcoming || this.#events.length > 0)) {
			const nowDate = new Date(nowMs);
			const nextMidnightMs = new Date(
				nowDate.getFullYear(),
				nowDate.getMonth(),
				nowDate.getDate() + 1,
				0,
				0,
				0,
				0
			).getTime();
			const targetBoundaryMs = upcoming
				? Math.min(upcoming.endMs + 500, nextMidnightMs + 500)
				: nextMidnightMs + 500;
			const delayMs = Math.max(1000, Math.min(2_147_483_000, targetBoundaryMs - nowMs));
			this.#nextBoundaryTimer = setTimeout(() => {
				this.#nextBoundaryTimer = null;
				if (this.#started) this.#recomputeNextMeeting();
			}, delayMs);
		}
	}

	#rebuildUpcomingWindow(): void {
		const now = new Date();
		this.#upcomingWindowDateKey = toLocalDateKey(now.getTime());
		const windowStartMs = new Date(
			now.getFullYear(),
			now.getMonth(),
			now.getDate(),
			0,
			0,
			0
		).getTime();
		const windowEndMs = windowStartMs + WINDOW_DAYS * DAY_MS;

		const sorted = this.#expandLocalRange(windowStartMs, windowEndMs).sort(
			(a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.title.localeCompare(b.title)
		);
		this.#events = sorted;
		this.#recomputeNextMeeting();
		this.#rearmNextAlarmTimer();
	}

	#collectUpcomingAlarms(nowMs: number): Array<{
		key: string;
		triggerMs: number;
		title: string;
		body: string;
	}> {
		const horizonStart = nowMs - 60_000;
		const horizonEnd = nowMs + 7 * DAY_MS;
		const defs = [...this.#localDefs, ...this.#externalIcsDefs];
		const out: Array<{ key: string; triggerMs: number; title: string; body: string }> = [];

		for (const def of defs) {
			if (!def.alarms || def.alarms.length === 0) continue;
			const occStarts = def.rrule
				? expandRruleStarts(def.dtStart.ms, def.durationMs, def.rrule, nowMs - DAY_MS, horizonEnd + DAY_MS)
				: [def.dtStart.ms];

			for (const startMs of occStarts) {
				if (def.exdates.has(startMs)) continue;
				const endMs = startMs + def.durationMs;
				for (const alarm of def.alarms) {
					if (alarm.action.toUpperCase() !== 'DISPLAY') continue;
					let triggerMs: number | null = null;
					if (alarm.triggerAbsoluteMs !== undefined) {
						triggerMs = alarm.triggerAbsoluteMs;
					} else if (alarm.triggerRelativeMs !== undefined) {
						const anchor = alarm.relatedEnd ? endMs : startMs;
						triggerMs = anchor + alarm.triggerRelativeMs;
					}
					if (triggerMs === null || !Number.isFinite(triggerMs)) continue;
					if (triggerMs < horizonStart || triggerMs > horizonEnd) continue;
					const key = `${def.uid}@${startMs}@${triggerMs}`;
					if (this.#firedAlarmKeys.has(key)) continue;

					const timeStr = new Date(startMs).toLocaleTimeString(undefined, {
						hour: '2-digit',
						minute: '2-digit'
					});
					const bodyParts = [
						alarm.description || (def.location ? `${timeStr} · ${def.location}` : `Starts at ${timeStr}`)
					];
					out.push({
						key,
						triggerMs,
						title: def.title,
						body: bodyParts.join(' — ')
					});
				}
			}
		}

		out.sort((a, b) => a.triggerMs - b.triggerMs);
		return out;
	}

	#rearmNextAlarmTimer(): void {
		if (this.#alarmTimer !== null) {
			clearTimeout(this.#alarmTimer);
			this.#alarmTimer = null;
		}
		if (!this.#started) return;

		const nowMs = Date.now();
		const upcoming = this.#collectUpcomingAlarms(nowMs);
		if (upcoming.length === 0) return;

		const nextTriggerMs = upcoming[0].triggerMs;
		const delayMs = Math.max(0, Math.min(nextTriggerMs - nowMs, 2_147_483_647));

		this.#alarmTimer = setTimeout(() => {
			this.#alarmTimer = null;
			if (!this.#started) return;
			const fireNow = Date.now();
			const candidates = this.#collectUpcomingAlarms(fireNow);
			for (const item of candidates) {
				if (item.triggerMs <= fireNow + 1000) {
					this.#firedAlarmKeys.add(item.key);
					void this.#fireAlarmNotification(item.title, item.body);
				} else {
					break;
				}
			}
			// Cap dedup set memory across long sessions
			if (this.#firedAlarmKeys.size > 512) {
				const arr = [...this.#firedAlarmKeys];
				this.#firedAlarmKeys = new Set(arr.slice(arr.length - 256));
			}
			this.#rearmNextAlarmTimer();
		}, delayMs);
	}

	async #fireAlarmNotification(summary: string, body: string): Promise<void> {
		try {
			await callDbusMethod({
				bus: 'session',
				name: 'org.freedesktop.Notifications',
				path: '/org/freedesktop/Notifications',
				iface: 'org.freedesktop.Notifications',
				method: 'Notify',
				signature: '(susssasa{sv}i)',
				args: ['Calendar', 0, 'x-office-calendar', summary, body, [], {}, 10_000],
				timeoutMs: 2500
			});
		} catch {
			// Notification daemon unavailable
		}
	}

	async #fetchKhalEvents(windowStartMs: number, windowEndMs: number): Promise<CalendarEvent[]> {
		if (!this.#useKhal) return [];
		if (!this.#khalChecked) {
			this.#khalChecked = true;
			this.#khalBin = findProgramInPathSync('khal');
		}
		if (!this.#khalBin) return [];

		const REC = '\x1e';
		const SEP = '\x1f';
		const formatStr =
			REC +
			[
				'{uid}',
				'{title}',
				'{start-date} {start-time}',
				'{end-date} {end-time}',
				'{location}',
				'{description}',
				'{calendar}',
				'{calendar-color}'
			].join(SEP);

		try {
			const res = await exec([
				this.#khalBin,
				'list',
				'--day-format',
				'',
				'--format',
				formatStr,
				'today',
				`${WINDOW_DAYS}d`
			]);
			const raw = res.ok ? res.stdout : '';
			if (!raw.trim()) return [];

			const out: CalendarEvent[] = [];
			let idx = 0;
			const records = raw.includes(REC) ? raw.split(REC) : raw.split('\n');
			for (const record of records) {
				if (!record.includes(SEP)) continue;
				const [uid, title, startRaw, endRaw, location, description, calName, calColor] =
					record.split(SEP);
				const startParsed = parseKhalTimestamp(startRaw ?? '');
				if (!startParsed) continue;
				const endParsed = parseKhalTimestamp(endRaw ?? '');
				const startMs = startParsed.ms;
				const endMs =
					endParsed && endParsed.ms > startMs
						? endParsed.ms
						: startMs + (startParsed.allDay ? DAY_MS : 3600_000);
				if (!eventOverlapsRange(startMs, endMs, windowStartMs, windowEndMs)) continue;

				const cleanLoc = location?.trim() || undefined;
				const cleanDesc = description?.trim() || undefined;
				const cleanCal = calName?.trim() || undefined;
				const cleanColor = sanitizeCssColor(calColor);
				const meetingUrl = extractMeetingUrl(cleanLoc, cleanDesc);
				out.push({
					id: uid?.trim() ? `khal:${uid.trim()}@${startMs}` : `khal:${++idx}@${startMs}`,
					sourceId: LOCAL_SOURCE_ID,
					title: (title ?? '').trim() || 'Untitled Event',
					startMs,
					endMs,
					allDay: startParsed.allDay,
					style: 'block',
					readOnly: true,
					...(cleanLoc ? { location: cleanLoc } : {}),
					...(cleanDesc ? { description: cleanDesc } : {}),
					...(meetingUrl ? { meetingUrl } : {}),
					...(cleanCal ? { calendarName: cleanCal } : {}),
					...(cleanColor ? { color: cleanColor } : {})
				});
			}
			return out;
		} catch {
			return [];
		}
	}

	async #loadExternalIcsDefs(signal?: AbortSignal): Promise<ParsedIcsEventDef[]> {
		const home = getHomeDir();
		const roots =
			this.#configuredPaths.length > 0
				? this.#configuredPaths
				: [
						`${home}/.local/share/evolution/calendar`,
						`${home}/.local/share/calendars`,
						`${home}/.calendars`
					];

		const files = await collectIcsFilesAsync(roots, this.#localIcsPath, signal);
		if (files.length === 0 || !this.#started) return [];

		const perFile = await Promise.all(
			files.map(async (f) => {
				if (signal?.aborted) return [];
				const raw = await readFileAsync(f.path, signal);
				if (!raw) return [];
				return parseIcsEventDefs(raw, {
					fallbackCalendarName: f.calName,
					readOnly: true,
					sourceId: LOCAL_SOURCE_ID
				});
			})
		);
		return perFile.flat();
	}

	async #reloadWritableLocalIcs(signal?: AbortSignal): Promise<void> {
		await this.#enqueueLocalOp(async () => {
			if (!this.#started || signal?.aborted) return;
			const mutSeqAtStart = this.#localMutationSeq;
			const raw = await readFileAsync(this.#localIcsPath, signal);
			if (!this.#started || signal?.aborted) return;
			if (this.#localMutationSeq !== mutSeqAtStart) return;
			this.#localLoaded = true;
			this.#localLoadPromise = Promise.resolve();
			if (!raw) {
				this.#applyLocalRecords([]);
				return;
			}
			const defs = parseIcsEventDefs(raw, {
				fallbackCalendarName: LOCAL_DEFAULT_CALNAME,
				readOnly: false,
				sourceId: LOCAL_SOURCE_ID
			});
			this.#applyLocalRecords(defs.map(defToLocalRecord));
		});
	}

	async #refreshLocalSources(): Promise<void> {
		this.#lastRefreshAtMs = Date.now();
		const seq = ++this.#refreshSeq;
		const signal = this.#ioAbort?.signal;
		const now = new Date();
		const windowStartMs = new Date(
			now.getFullYear(),
			now.getMonth(),
			now.getDate(),
			0,
			0,
			0
		).getTime();
		const windowEndMs = windowStartMs + WINDOW_DAYS * DAY_MS;

		const [khalEvents, externalDefs] = await Promise.all([
			this.#fetchKhalEvents(windowStartMs, windowEndMs),
			this.#loadExternalIcsDefs(signal),
			this.#reloadWritableLocalIcs(signal)
		]);

		if (!this.#started || seq !== this.#refreshSeq) return;

		this.#khalEvents = khalEvents;
		this.#externalIcsDefs = externalDefs;
		this.#rebuildUpcomingWindow();
		this.#revision += 1;
	}

	async refresh(): Promise<void> {
		const externalRefreshes: Array<Promise<void>> = [];
		for (const src of this.#externalSources.values()) {
			const prefs = this.#getExternalDisplayPrefs(src);
			if (prefs.enabled && typeof src.refresh === 'function') {
				externalRefreshes.push(
					Promise.resolve()
						.then(() => src.refresh!())
						.catch(() => {})
				);
			}
		}

		await Promise.all([this.#refreshLocalSources(), ...externalRefreshes]);
		if (this.#started && externalRefreshes.length > 0) {
			this.#revision += 1;
		}
	}
}

export const calendarModule: ModuleBehavior = {
	probe: () => true,
	async start(ctx: ModuleContext) {
		const instance = new LocalCalendarProvider(ctx);
		ctx.provide<CalendarContract>('calendar', instance);
		await instance.start();
		return () => instance.stop();
	}
};

export default calendarModule;
