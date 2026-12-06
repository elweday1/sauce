/**
 * Runtime Sauce Hook: System Sound Feedback (`~/.config/sauce/hooks/sounds.mjs`).
 *
 * Plays freedesktop sound-theme cues via `canberra-gtk-play` on key shell events.
 */
const SOUND_MAP = {
	'capture:saved': 'screen-capture',
	'storage:drive-added': 'device-added',
	'storage:drive-removed': 'device-removed',
	'battery:low': 'battery-low',
	'notifications:critical': 'dialog-warning',
	'lock:engaged': 'service-logout'
};

export default Object.entries(SOUND_MAP).map(([event, soundId]) => ({
	name: `sound:${soundId}`,
	on: event,
	debounce: 120,
	async run(_payload, sauce) {
		await sauce.exec(['canberra-gtk-play', '-i', soundId], { timeoutMs: 2500 });
	}
}));
