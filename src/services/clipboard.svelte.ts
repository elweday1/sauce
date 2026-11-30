/**
 * Native Wayland Clipboard History Service backed by `cliphist` + `wl-copy` / `wl-paste`.
 *
 * - Zero idle overhead: only queries `cliphist list` when the Clipboard subpage opens.
 * - Supports pinned text snippets persisted to `~/.local/state/shell/clipboard_pins.json`.
 * - Decodes image entries lazily to `${XDG_RUNTIME_DIR}/shell-clip-thumbs/` for live previews.
 * - Detached `wl-copy` spawns so the Wayland clipboard daemon never blocks our pipes.
 */

import { copyToClipboard, execAsync, getGI } from 'svelte-gjs';
import { readShellState, writeShellState } from '../shell/lib/state-store.js';
import { toast } from './toast.svelte.ts';

export interface ClipboardEntry {
	id: string;
	rawLine: string;
	preview: string;
	isImage: boolean;
	imageMeta?: string;
	thumbPath?: string | null;
	pinned?: boolean;
}

export interface PinnedClip {
	id: string;
	text: string;
	pinnedAt: number;
}

function getThumbDir(): string {
	const GLib = getGI('GLib', '2.0');
	const rt = GLib?.get_user_runtime_dir?.() || '/tmp';
	return `${rt}/shell-clip-thumbs`;
}

function spawnDetachedShell(cmd: string): void {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.Subprocess) return;
	try {
		const proc = new Gio.Subprocess({
			argv: ['bash', '-lc', cmd],
			flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
		});
		proc.init(null);
	} catch {
		// ignore
	}
}

export class ClipboardService {
	readonly hasCliphist: boolean = Boolean(getGI('GLib', '2.0')?.find_program_in_path?.('cliphist'));

	entries = $state<ClipboardEntry[]>([]);
	pins = $state<PinnedClip[]>([]);
	loading = $state(false);
	query = $state('');

	constructor() {
		const saved = readShellState<PinnedClip[]>('clipboard_pins.json', []);
		if (Array.isArray(saved)) {
			this.pins = saved.filter((p) => p && typeof p.text === 'string').slice(0, 24);
		}
	}

	#savePins(): void {
		writeShellState('clipboard_pins.json', $state.snapshot(this.pins));
	}

	async refresh(): Promise<void> {
		this.loading = true;
		try {
			if (!this.hasCliphist) {
				const cur = await execAsync(['wl-paste', '--no-newline']).catch(() => '');
				this.entries = cur.trim()
					? [{ id: 'current', rawLine: cur, preview: cur.trim().slice(0, 140), isImage: false }]
					: [];
				return;
			}
			const out = await execAsync(['cliphist', 'list']);
			const lines = out
				.split('\n')
				.map((l) => l.trimEnd())
				.filter(Boolean)
				.slice(0, 80);

			const parsed: ClipboardEntry[] = [];
			const imgEntries: ClipboardEntry[] = [];
			for (const line of lines) {
				const tab = line.indexOf('\t');
				if (tab <= 0) continue;
				const id = line.slice(0, tab).trim();
				const rest = line.slice(tab + 1);
				const imgMatch = rest.match(/^\[\[\s*binary data\s+([^\]]+)\s*\]\]$/i);
				const isImage = Boolean(imgMatch && /(png|jpe?g|webp|bmp|gif)/i.test(imgMatch[1]));
				const entry: ClipboardEntry = {
					id,
					rawLine: line,
					preview: isImage ? `Image (${imgMatch?.[1]?.trim() ?? 'binary'})` : rest.trim(),
					isImage,
					imageMeta: imgMatch?.[1]?.trim(),
					thumbPath: null
				};
				parsed.push(entry);
				if (isImage && imgEntries.length < 8) imgEntries.push(entry);
			}
			this.entries = parsed;

			// Lazily decode up to 8 image thumbnails in background
			if (imgEntries.length > 0) {
				void this.#decodeThumbs(imgEntries);
			}
		} catch {
			// cliphist empty or unavailable
		} finally {
			this.loading = false;
		}
	}

	async #decodeThumbs(items: ClipboardEntry[]): Promise<void> {
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.mkdir_with_parents) return;
		const dir = getThumbDir();
		try {
			GLib.mkdir_with_parents(dir, 0o700);
		} catch {
			return;
		}
		for (const item of items) {
			const ext = /jpe?g/i.test(item.imageMeta ?? '')
				? 'jpg'
				: /webp/i.test(item.imageMeta ?? '')
					? 'webp'
					: 'png';
			const target = `${dir}/${item.id}.${ext}`;
			if (!GLib.file_test(target, GLib.FileTest.EXISTS)) {
				await execAsync([
					'bash',
					'-lc',
					`cliphist decode ${JSON.stringify(item.id)} > ${JSON.stringify(target)} 2>/dev/null || rm -f ${JSON.stringify(target)}`
				]).catch(() => {});
			}
			if (GLib.file_test(target, GLib.FileTest.EXISTS)) {
				this.entries = this.entries.map((e) => (e.id === item.id ? { ...e, thumbPath: target } : e));
			}
		}
	}

	copyEntry(entry: ClipboardEntry): void {
		if (!this.hasCliphist || entry.id === 'current') {
			copyToClipboard(entry.preview);
			toast.info('Clipboard', 'Copied to clipboard');
			return;
		}
		spawnDetachedShell(`cliphist decode ${JSON.stringify(entry.id)} | wl-copy >/dev/null 2>&1 &`);
		toast.info('Clipboard', entry.isImage ? 'Copied image to clipboard' : 'Copied to clipboard');
	}

	copyPinned(pin: PinnedClip): void {
		copyToClipboard(pin.text);
		toast.info('Pinned Clip', 'Copied to clipboard');
	}

	async pinEntry(entry: ClipboardEntry): Promise<void> {
		if (entry.isImage) {
			toast.warn('Pin Unavailable', 'Only text clips can be pinned');
			return;
		}
		let fullText = entry.preview;
		if (this.hasCliphist && entry.id !== 'current') {
			const decoded = await execAsync(['cliphist', 'decode', entry.id]).catch(() => '');
			if (decoded) fullText = decoded;
		}
		if (this.pins.some((p) => p.text === fullText)) {
			toast.info('Already Pinned', 'Snippet is already in your pins');
			return;
		}
		this.pins = [
			{ id: `pin-${Date.now()}`, text: fullText, pinnedAt: Date.now() },
			...this.pins
		].slice(0, 24);
		this.#savePins();
		toast.info('Pinned Clip', 'Saved to pinned snippets');
	}

	unpin(id: string): void {
		this.pins = this.pins.filter((p) => p.id !== id);
		this.#savePins();
	}

	async deleteEntry(entry: ClipboardEntry): Promise<void> {
		this.entries = this.entries.filter((e) => e.id !== entry.id);
		if (!this.hasCliphist) return;
		await execAsync([
			'bash',
			'-lc',
			`printf '%s\n' ${JSON.stringify(entry.rawLine)} | cliphist delete`
		]).catch(() => {});
	}

	async wipeHistory(): Promise<void> {
		this.entries = [];
		if (this.hasCliphist) {
			await execAsync(['cliphist', 'wipe']).catch(() => {});
		}
		spawnDetachedShell(`rm -rf ${JSON.stringify(getThumbDir())}`);
		toast.info('Clipboard Cleared', 'History wiped (pins preserved)');
	}
}

export const clipboardService = new ClipboardService();
