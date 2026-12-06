/**
 * Runtime Sauce Hook: Downloads Watcher (`~/.config/sauce/hooks/downloads.mjs`).
 *
 * Watches `~/Downloads` via native `Gio.FileMonitor` (0 Hz idle) and pops a
 * native Sauce preview card with Open / Show Folder actions when a download finishes.
 */
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PARTIAL_RE = /\.(part|crdownload|tmp|download|partial|filepart)$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

let monitor = null;
let sigId = 0;
const recent = new Map();

function stopMonitor() {
	if (monitor && sigId) {
		try {
			monitor.disconnect(sigId);
		} catch {
			// ignore
		}
	}
	try {
		monitor?.cancel?.();
	} catch {
		// ignore
	}
	monitor = null;
	sigId = 0;
}

export default {
	name: 'downloads',
	on: 'host:started',
	run(_payload, sauce) {
		stopMonitor();
		const dirPath =
			GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
			`${GLib.get_home_dir()}/Downloads`;
		const dir = Gio.File.new_for_path(dirPath);
		if (!dir.query_exists(null)) return;

		monitor = dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
		sigId = monitor.connect('changed', (_m, file, otherFile, eventType) => {
			const target =
				eventType === Gio.FileMonitorEvent.RENAMED ? otherFile : file;
			if (!target) return;
			if (
				eventType !== Gio.FileMonitorEvent.CREATED &&
				eventType !== Gio.FileMonitorEvent.RENAMED &&
				eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT
			) {
				return;
			}
			const fullPath = target.get_path?.();
			const name = target.get_basename?.() || '';
			if (!fullPath || !name || name.startsWith('.') || PARTIAL_RE.test(name)) return;

			const now = Date.now();
			const prev = recent.get(fullPath) ?? 0;
			if (now - prev < 4000) return;
			recent.set(fullPath, now);
			if (recent.size > 64) {
				for (const [k, t] of recent) {
					if (now - t > 15_000) recent.delete(k);
				}
			}

			void (async () => {
				const res = await sauce.request('preview', {
					source: 'downloads',
					icon: 'download_done',
					title: name,
					detail: dirPath,
					...(IMAGE_RE.test(name) ? { media: fullPath } : {}),
					durationMs: 7000,
					actions: [
						{ id: 'open', label: 'Open', icon: 'open_in_new', primary: true },
						{ id: 'folder', label: 'Folder', icon: 'folder_open' }
					]
				});
				if (res?.action === 'open') {
					await sauce.exec(['xdg-open', fullPath]);
				} else if (res?.action === 'folder') {
					await sauce.exec(['xdg-open', dirPath]);
				}
			})();
		});
	},
	dispose() {
		stopMonitor();
		recent.clear();
	}
};
