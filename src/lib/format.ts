/**
 * Pure formatting utilities shared across DMS bar services and widgets.
 */

export function formatTime12H(hhmm: string, use12H = true): string {
	if (!hhmm) return '';
	const clean = hhmm.split(' ')[0] ?? hhmm;
	if (!use12H) return clean;

	const parts = clean.split(':');
	if (parts.length < 2) return clean;

	let hours = parseInt(parts[0], 10);
	const minutes = parts[1];
	if (Number.isNaN(hours)) return clean;

	const ampm = hours >= 12 ? 'PM' : 'AM';
	hours = hours % 12;
	if (hours === 0) hours = 12;
	return `${hours < 10 ? '0' : ''}${hours}:${minutes} ${ampm}`;
}

export function formatCountdown(totalSeconds: number, showSeconds = false): string {
	if (totalSeconds <= 0) return showSeconds ? '00:00' : '0 min';
	const h = Math.floor(totalSeconds / 3600);
	const m = Math.floor((totalSeconds % 3600) / 60);
	const s = totalSeconds % 60;
	const mm = m < 10 ? `0${m}` : `${m}`;
	const ss = s < 10 ? `0${s}` : `${s}`;

	if (showSeconds) {
		return h > 0 ? `${h < 10 ? '0' : ''}${h}:${mm}:${ss}` : `${mm}:${ss}`;
	}
	return h > 0 ? `${h < 10 ? '0' : ''}${h}:${mm}` : `${m} min`;
}

export function truncate(text: string, maxLen: number): string {
	if (!text) return '';
	return text.length > maxLen ? `${text.slice(0, Math.max(1, maxLen - 1))}…` : text;
}

export function formatUptime(totalMinutes: number): string {
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const mins = totalMinutes % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${mins}m`;
	return `${mins}m`;
}

export function hexToRgba(hex: string, alpha: number): string {
	const clean = hex.replace('#', '').trim();
	if (clean.length !== 6) return `rgba(29, 29, 32, ${alpha})`;
	const r = parseInt(clean.slice(0, 2), 16);
	const g = parseInt(clean.slice(2, 4), 16);
	const b = parseInt(clean.slice(4, 6), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
