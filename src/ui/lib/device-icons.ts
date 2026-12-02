/**
 * Universal Smart Device Classifier & Material Symbols Icon Resolver (`src/lib/device-icons.ts`).
 *
 * Inspects EVERY available hardware signal across Bluetooth (BlueZ), PipeWire/PulseAudio,
 * UPower, and USB/HID to classify virtually any device and assign the most accurate icon:
 *  1. Product / model / brand fingerprints (AirPods, Sony WH/WF, DualSense, Keychron, MX Master, etc.)
 *  2. BLE GAP Appearance (official Bluetooth SIG 16-bit appearance codes)
 *  3. Classic Bluetooth Class of Device (24-bit CoD Major + Minor bitfields)
 *  4. BlueZ / PipeWire standard icon & form-factor hints (`audio-headset`, `input-mouse`, etc.)
 *  5. Bluetooth GATT/SDP Service UUIDs (A2DP, HFP, HID, Heart Rate, Cycling, etc.)
 *  6. PipeWire node name / media class fallbacks (HDMI, DisplayPort, USB mic, internal speakers)
 */

export type DeviceCategory =
	| 'earbuds'
	| 'headphones'
	| 'headset'
	| 'speaker'
	| 'soundbar'
	| 'microphone'
	| 'keyboard'
	| 'mouse'
	| 'trackpad'
	| 'gamepad'
	| 'stylus'
	| 'drawing-tablet'
	| 'phone'
	| 'tablet'
	| 'laptop'
	| 'computer'
	| 'monitor'
	| 'tv'
	| 'watch'
	| 'ring'
	| 'glasses'
	| 'vr'
	| 'car'
	| 'camera'
	| 'webcam'
	| 'printer'
	| 'scanner'
	| 'remote'
	| 'hearing-aid'
	| 'fitness'
	| 'bike'
	| 'tracker'
	| 'router'
	| 'dac'
	| 'bluetooth'
	| 'audio'
	| 'other';

export interface DeviceClassification {
	category: DeviceCategory;
	icon: string;
	label: string;
}

export interface DeviceSignalInput {
	name?: string | null;
	alias?: string | null;
	nodeName?: string | null;
	/** BlueZ `Icon` or PipeWire `device.icon_name` (e.g. `audio-headset`, `input-keyboard`) */
	iconHint?: string | null;
	/** PipeWire `device.form_factor` (e.g. `headset`, `speaker`, `internal`, `webcam`) */
	formFactor?: string | null;
	/** Classic Bluetooth 24-bit Class of Device (`org.bluez.Device1.Class`) */
	deviceClass?: number | null;
	/** BLE GAP 16-bit Appearance (`org.bluez.Device1.Appearance`) */
	appearance?: number | null;
	/** Bluetooth service UUIDs (`org.bluez.Device1.UUIDs`) */
	uuids?: readonly string[] | null;
	/** Optional PipeWire direction hint */
	mediaRole?: 'sink' | 'source' | 'bluetooth';
	isBluetooth?: boolean;
}

const PRESETS: Record<DeviceCategory, DeviceClassification> = {
	earbuds: { category: 'earbuds', icon: 'earbuds', label: 'Earbuds' },
	headphones: { category: 'headphones', icon: 'headphones', label: 'Headphones' },
	headset: { category: 'headset', icon: 'headset_mic', label: 'Headset' },
	speaker: { category: 'speaker', icon: 'speaker', label: 'Speaker' },
	soundbar: { category: 'soundbar', icon: 'speaker_group', label: 'Soundbar' },
	microphone: { category: 'microphone', icon: 'mic', label: 'Microphone' },
	keyboard: { category: 'keyboard', icon: 'keyboard', label: 'Keyboard' },
	mouse: { category: 'mouse', icon: 'mouse', label: 'Mouse' },
	trackpad: { category: 'trackpad', icon: 'touchpad_mouse', label: 'Trackpad' },
	gamepad: { category: 'gamepad', icon: 'sports_esports', label: 'Controller' },
	stylus: { category: 'stylus', icon: 'stylus', label: 'Stylus' },
	'drawing-tablet': { category: 'drawing-tablet', icon: 'draw', label: 'Drawing Tablet' },
	phone: { category: 'phone', icon: 'smartphone', label: 'Phone' },
	tablet: { category: 'tablet', icon: 'tablet_mac', label: 'Tablet' },
	laptop: { category: 'laptop', icon: 'laptop_mac', label: 'Laptop' },
	computer: { category: 'computer', icon: 'computer', label: 'Computer' },
	monitor: { category: 'monitor', icon: 'monitor', label: 'Display' },
	tv: { category: 'tv', icon: 'tv', label: 'TV / HDMI' },
	watch: { category: 'watch', icon: 'watch', label: 'Watch' },
	ring: { category: 'ring', icon: 'radio_button_checked', label: 'Smart Ring' },
	glasses: { category: 'glasses', icon: 'visibility', label: 'Smart Glasses' },
	vr: { category: 'vr', icon: 'vrpano', label: 'VR Headset' },
	car: { category: 'car', icon: 'directions_car', label: 'Car Audio' },
	camera: { category: 'camera', icon: 'photo_camera', label: 'Camera' },
	webcam: { category: 'webcam', icon: 'videocam', label: 'Webcam' },
	printer: { category: 'printer', icon: 'print', label: 'Printer' },
	scanner: { category: 'scanner', icon: 'document_scanner', label: 'Scanner' },
	remote: { category: 'remote', icon: 'settings_remote', label: 'Remote' },
	'hearing-aid': { category: 'hearing-aid', icon: 'hearing', label: 'Hearing Aid' },
	fitness: { category: 'fitness', icon: 'monitor_heart', label: 'Fitness' },
	bike: { category: 'bike', icon: 'pedal_bike', label: 'Cycling' },
	tracker: { category: 'tracker', icon: 'sell', label: 'Tracker' },
	router: { category: 'router', icon: 'router', label: 'Network' },
	dac: { category: 'dac', icon: 'graphic_eq', label: 'Audio Interface' },
	bluetooth: { category: 'bluetooth', icon: 'bluetooth', label: 'Bluetooth' },
	audio: { category: 'audio', icon: 'volume_up', label: 'Audio' },
	other: { category: 'other', icon: 'devices', label: 'Device' }
};

function preset(cat: DeviceCategory): DeviceClassification {
	return PRESETS[cat];
}

/**
 * Layer 1: High-precision product, model & keyword fingerprints.
 * Catches form factors that BlueZ/PipeWire often collapse (e.g. AirPods vs WH-1000XM6 vs gaming headset).
 */
const NAME_RULES: Array<[RegExp, DeviceCategory]> = [
	// True-wireless earbuds / IEMs (check BEFORE generic headphones!)
	[
		/\b(airpods(?!\s*max)|galaxy\s*buds[\w\s]*|pixel\s*buds[\w\s]*|earbuds?|in-?ear|wf-?\d[\w-]*|freebuds[\w\s]*|linkbuds[\w\s]*|nothing\s*ear|ear\s*\(\d\)|ear\s*\(a\)|jabra\s*elite|powerbeats|beats\s*(fit|studio\s*buds|flex)|momentum\s*tw|quietcomfort\s*(ultra\s*)?earbuds|liberty\s*\d|space\s*a\d|moondrop|buds\s*\d|buds\s*(pro|live|fe|plus|air))\b/i,
		'earbuds'
	],
	// Over-ear / on-ear headphones (Sony WH-*, Bose QC/NC, AirPods Max, Sennheiser, etc.)
	[
		/\b(airpods\s*max|wh-?\d[\w-]*|wh-?ch\d[\w-]*|mdr-[\w-]+|bose\s*(qc|nc|quietcomfort|700)|headphones?|studio\s*pro|solo\s*\d|momentum|hd\s*\d{3}[\w-]*|ath-m\d[\w-]*|dt\s*\d{3}[\w-]*|px[78]\w*|bathys|major\s*(iv|v|iii)|monitor\s*ii|anker\s*q\d[\w-]*|soundcore\s*(q|space\s*q|life\s*q)[\w-]*|xm[3-6])\b/i,
		'headphones'
	],
	// Gaming / communication headsets with boom mics
	[
		/\b(headset|arctis|cloud\s*(ii|iii|alpha|flight|stinger)|blackshark|kraken|barracuda|virtuoso|hs\d{2}|astro\s*a\d|logitech\s*g\s*(pro\s*x|733|535|435)|zone\s*vibe|jabra\s*evolve|poly\s*voyager|plantronics)\b/i,
		'headset'
	],
	// Soundbars & multi-room systems
	[/\b(soundbar|sonos\s*(arc|beam|ray)|bose\s*smart\s*soundbar|cinema\s*bar|bar\s*\d\.\d)\b/i, 'soundbar'],
	// Portable / smart speakers
	[
		/\b(homepod|sonos|echo\s*(dot|pop|show|studio)?|nest\s*(audio|mini|hub)|jbl\s*(flip|charge|pulse|go|clip|xtreme|boombox|partybox)|ue\s*(boom|megaboom|wonderboom)|marshall\s*(emberton|stanmore|acton|kilburn|stockwell)|soundlink|megaboom|speaker|subwoofer|b&o\s*beosound|beolit)\b/i,
		'speaker'
	],
	// Game controllers
	[
		/\b(dualsense|dualshock|wireless\s*controller|xbox\s*(wireless|elite|controller)|pro\s*controller|joy-?con|8bitdo|gamepad|stadia\s*controller|steam\s*controller|gulikit|flydigi|gamesir|scuf|backbone|razer\s*kishi|switch\s*pro)\b/i,
		'gamepad'
	],
	// Trackpads (check before mouse!)
	[/\b(trackpad|magic\s*trackpad|touchpad)\b/i, 'trackpad'],
	// Keyboards
	[
		/\b(keyboard|keychron|hhkb|magic\s*keyboard|mx\s*keys|mx\s*mechanical|k\d{3}|nuphy|wooting|anne\s*pro|royal\s*kludge|rk\d{2}|ducky|leopold|varmilo|akko|epomaker|ergodox|moonlander|corne|zsa|bt[\s._-]*\d(\.\d)?[\s._-]*kb|\bkb\b|\bkbd\b)\b/i,
		'keyboard'
	],
	// Mice & trackballs
	[
		/\b(mouse|mx\s*master|mx\s*anywhere|mx\s*vertical|mx\s*ergo|magic\s*mouse|g\s*pro\s*(x|superlight)?|g\d{3}|deathadder|viper|basilisk|orochi|aerox|rival\s*\d|lamzu|pulsar|zowie|trackball|lift\s*vertical|pebble\s*m\d)\b/i,
		'mouse'
	],
	// Styluses & drawing tablets
	[/\b(apple\s*pencil|s\s*pen|surface\s*pen|stylus|slim\s*pen)\b/i, 'stylus'],
	[/\b(wacom|intuos|cintiq|huion|xp-?pen|kamvas|gaomon)\b/i, 'drawing-tablet'],
	// Smartwatches & fitness bands
	[
		/\b(apple\s*watch|galaxy\s*watch|pixel\s*watch|garmin|forerunner|fenix|epix|venu|fitbit|amazfit|mi\s*band|smart\s*band|whoop|coros|suunto|polar\s*(vantage|ignite|pacer)|watch\s*(ultra|\d))\b/i,
		'watch'
	],
	// Smart rings
	[/\b(oura|galaxy\s*ring|ultrahuman\s*ring|ringconn)\b/i, 'ring'],
	// VR / AR headsets & smart glasses
	[/\b(quest\s*[23s]?|vision\s*pro|valve\s*index|psvr|pico\s*\d|vive|hololens)\b/i, 'vr'],
	[/\b(ray-?ban\s*meta|xreal|nreal|rokid|viture|smart\s*glasses|echo\s*frames)\b/i, 'glasses'],
	// Smartphones
	[
		/\b(iphone|pixel\s*\d|galaxy\s*[szafm]\d|oneplus|xperia|xiaomi|redmi|poco|nothing\s*phone|zenfone|rog\s*phone|motorola|razr|huawei\s*p\d|oppo\s*find|vivo\s*x\d|smartphone|phone)\b/i,
		'phone'
	],
	// Tablets
	[/\b(ipad|galaxy\s*tab|pixel\s*tablet|surface\s*pro|kindle|kobo|remarkable|boox|tablet)\b/i, 'tablet'],
	// Laptops & desktops
	[/\b(macbook|thinkpad|xps\s*\d|zenbook|rog\s*(zephyrus|strix|flow)|framework|chromebook|laptop|notebook)\b/i, 'laptop'],
	[/\b(imac|mac\s*(mini|studio|pro)|desktop|workstation)\b/i, 'computer'],
	// Car audio / infotainment
	[
		/\b(carplay|android\s*auto|bmw|mercedes|mbux|audi\s*mmi|toyota|honda|mazda|subaru|ford\s*sync|tesla|volvo|hyundai|kia|porsche|lexus|vw|volkswagen|handsfree\s*link|car\s*(audio|kit|bt|multimedia)|my\s*car)\b/i,
		'car'
	],
	// TVs & streaming boxes
	[/\b(bravia|lg\s*(oled|webos|tv)|samsung\s*(tv|qled|frame)|apple\s*tv|fire\s*tv|chromecast|roku|shield\s*tv|nvidia\s*shield|smart\s*tv|\btv\b)\b/i, 'tv'],
	// Remotes & presenters
	[/\b(remote|presenter|spotlight|clicker|siri\s*remote|fire\s*tv\s*remote)\b/i, 'remote'],
	// Dedicated microphones
	[
		/\b(blue\s*yeti|yeti|shure|mv7|sm7|at2020|rode|nt-?usb|hyperx\s*(quadcast|solocast)|elgato\s*wave|fifine|samson\s*q\d|seiren|snowball|lavalier|dji\s*mic|microphone|\bmic\b)\b/i,
		'microphone'
	],
	// Audio interfaces / DACs
	[/\b(scarlett|focusrite|motu|audient|ssl\s*\d|fiio|qudelix|ifI|topping|schiit|dac|audio\s*interface|goxlr|behringer|steinberg|universal\s*audio)\b/i, 'dac'],
	// Webcams & cameras
	[/\b(webcam|brio|c920|c922|streamcam|facecam|insta360\s*link|obsbot)\b/i, 'webcam'],
	[/\b(gopro|canon\s*eos|sony\s*(a\d|zv-)|fujifilm|nikon|leica|lumix|dji\s*(osmo|pocket|action)|camera)\b/i, 'camera'],
	// Hearing aids
	[/\b(hearing\s*aid|phonak|oticon|starkey|widex|resound|signia)\b/i, 'hearing-aid'],
	// Printers & scanners
	[/\b(printer|laserjet|deskjet|officejet|pixma|ecotank|brother\s*(hl|mfc|dcp)|epson)\b/i, 'printer'],
	[/\b(scanner|scansnap)\b/i, 'scanner'],
	// Trackers / tags
	[/\b(airtag|smarttag|tile|chipolo|pebblebee|tracker)\b/i, 'tracker'],
	// Cycling & fitness sensors
	[/\b(wahoo|kickr|tacx|zwift|cadence|power\s*meter|bike)\b/i, 'bike'],
	[/\b(heart\s*rate|hrm|polar\s*h\d|tickr|scale|blood\s*pressure|oximeter)\b/i, 'fitness']
];

/**
 * Layer 2: BLE GAP Appearance (Bluetooth SIG Assigned Numbers).
 */
function classifyByAppearance(appearance: number): DeviceCategory | null {
	if (!Number.isFinite(appearance) || appearance <= 0) return null;
	// Specific sub-appearances first
	switch (appearance) {
		case 0x03c1:
			return 'keyboard';
		case 0x03c2:
			return 'mouse';
		case 0x03c3:
		case 0x03c4:
			return 'gamepad';
		case 0x03c5:
			return 'drawing-tablet';
		case 0x03c8:
			return 'scanner';
		case 0x03c9:
			return 'trackpad';
		case 0x0840:
			return 'speaker';
		case 0x0841:
			return 'soundbar';
		case 0x0842:
			return 'headphones';
		case 0x0843:
			return 'earbuds';
		case 0x0844:
			return 'headset';
		case 0x0845:
		case 0x0941:
		case 0x0942:
			return 'hearing-aid';
		case 0x0081:
			return 'computer';
		case 0x0083:
			return 'laptop';
		case 0x0084:
			return 'tablet';
	}
	// Category (upper 10 bits: appearance >> 6)
	const category = appearance >> 6;
	switch (category) {
		case 1:
			return 'phone';
		case 2:
			return 'computer';
		case 3:
			return 'watch';
		case 4:
			return 'watch';
		case 5:
			return 'monitor';
		case 6:
			return 'remote';
		case 7:
			return 'glasses';
		case 8:
			return 'tracker';
		case 13:
		case 16:
		case 17:
		case 49:
		case 50:
			return 'fitness';
		case 18:
			return 'bike';
		case 33:
			return 'speaker'; // Audio Sink
		case 34:
			return 'microphone'; // Audio Source
		case 37:
			return 'hearing-aid';
		case 15:
			return 'keyboard'; // Generic HID fallback
		default:
			return null;
	}
}

/**
 * Layer 3: Classic Bluetooth 24-bit Class of Device (CoD).
 * Major Device Class: bits 8..12 `(cod >> 8) & 0x1f`
 * Minor Device Class: bits 2..7 `(cod >> 2) & 0x3f`
 */
function classifyByBluetoothClass(cod: number): DeviceCategory | null {
	if (!Number.isFinite(cod) || cod <= 0) return null;
	const major = (cod >> 8) & 0x1f;
	const minor = (cod >> 2) & 0x3f;

	switch (major) {
		case 0x01: // Computer
			if (minor === 0x03) return 'laptop';
			if (minor === 0x04 || minor === 0x05 || minor === 0x07) return 'tablet';
			return 'computer';
		case 0x02: // Phone
			return 'phone';
		case 0x03: // LAN / Network Access Point
			return 'router';
		case 0x04: // Audio / Video
			switch (minor) {
				case 0x01:
				case 0x02:
					return 'headset';
				case 0x04:
					return 'microphone';
				case 0x05:
				case 0x07:
					return 'speaker';
				case 0x06:
					return 'headphones';
				case 0x08:
					return 'car';
				case 0x09:
				case 0x0f:
					return 'tv';
				case 0x0a:
					return 'soundbar';
				case 0x0b:
				case 0x0c:
				case 0x0d:
					return 'camera';
				case 0x0e:
					return 'monitor';
				case 0x12:
					return 'gamepad';
				default:
					return 'headphones';
			}
		case 0x05: {
			// Peripheral (HID)
			const sub = minor & 0x0f;
			if (sub === 0x01 || sub === 0x02) return 'gamepad';
			if (sub === 0x03) return 'remote';
			if (sub === 0x05) return 'drawing-tablet';
			if (minor & 0x10) return 'keyboard';
			if (minor & 0x20) return 'mouse';
			return 'keyboard';
		}
		case 0x06: // Imaging
			if (minor & 0x20) return 'printer';
			if (minor & 0x10) return 'scanner';
			if (minor & 0x08) return 'camera';
			if (minor & 0x04) return 'monitor';
			return 'printer';
		case 0x07: // Wearable
			if (minor === 0x01) return 'watch';
			if (minor === 0x05) return 'glasses';
			return 'watch';
		case 0x08: // Toy
			return 'gamepad';
		case 0x09: // Health
			return 'fitness';
		default:
			return null;
	}
}

/**
 * Layer 4: Standard freedesktop / BlueZ / PipeWire icon & form-factor names.
 */
function classifyByIconOrFormFactor(
	iconHint?: string | null,
	formFactor?: string | null,
	mediaRole?: 'sink' | 'source' | 'bluetooth'
): DeviceCategory | null {
	const combined = `${iconHint ?? ''} ${formFactor ?? ''}`.toLowerCase();
	if (!combined.trim()) return null;

	if (combined.includes('earbud')) return 'earbuds';
	if (combined.includes('headphone')) return 'headphones';
	if (combined.includes('headset') || combined.includes('hands-free') || combined.includes('handsfree')) {
		return mediaRole === 'source' ? 'headset' : 'headphones';
	}
	if (combined.includes('microphone') || combined.includes('audio-input')) return 'microphone';
	if (combined.includes('speaker') || combined.includes('hifi')) return 'speaker';
	if (combined.includes('keyboard')) return 'keyboard';
	if (combined.includes('touchpad') || combined.includes('trackpad')) return 'trackpad';
	if (combined.includes('mouse')) return 'mouse';
	if (combined.includes('gaming') || combined.includes('joystick') || combined.includes('gamepad')) return 'gamepad';
	if (combined.includes('input-tablet')) return 'drawing-tablet';
	if (combined.includes('tablet')) return 'tablet';
	if (combined.includes('phone') || combined.includes('handset')) return 'phone';
	if (combined.includes('laptop')) return 'laptop';
	if (combined.includes('computer')) return 'computer';
	if (combined.includes('webcam') || combined.includes('camera-web')) return 'webcam';
	if (combined.includes('camera')) return 'camera';
	if (combined.includes('printer')) return 'printer';
	if (combined.includes('scanner')) return 'scanner';
	if (combined.includes('watch')) return 'watch';
	if (/(?:^|[\s_-])car(?:$|[\s_-])/.test(combined)) return 'car';
	if (combined.includes('audio-card')) return mediaRole === 'source' ? 'microphone' : 'speaker';
	if (/(?:^|[\s_-])tv(?:$|[\s_-])/.test(combined)) return 'tv';
	if (combined.includes('display') || combined.includes('monitor')) return 'monitor';
	if (combined.includes('network') || combined.includes('modem')) return 'router';
	if (combined.includes('internal')) return mediaRole === 'source' ? 'microphone' : 'laptop';
	if (combined.includes('portable')) return 'speaker';
	return null;
}

/**
 * Layer 5: Bluetooth 16-bit Service UUIDs (`0000XXXX-0000-1000-8000-00805f9b34fb`).
 */
function classifyByUuids(uuids?: readonly string[] | null): DeviceCategory | null {
	if (!uuids || uuids.length === 0) return null;
	const short = new Set<string>();
	for (const u of uuids) {
		const m = String(u).toLowerCase().match(/^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/);
		if (m) short.add(m[1]);
	}
	if (short.has('180d')) return 'fitness'; // Heart Rate
	if (short.has('1816') || short.has('1818')) return 'bike'; // Cycling Speed / Power
	if (short.has('1812') || short.has('1124')) return 'keyboard'; // HID
	if (short.has('110b') || short.has('110a') || short.has('110d')) {
		return short.has('111e') || short.has('1108') ? 'headphones' : 'speaker';
	}
	if (short.has('111e') || short.has('1108')) return 'headset';
	return null;
}

/**
 * Classifies any Bluetooth, PipeWire audio, or peripheral device into a category,
 * Material Symbols Rounded icon name, and concise human-readable type label.
 */
export function classifyDevice(input: DeviceSignalInput): DeviceClassification {
	const nameBlob = `${input.alias ?? ''} ${input.name ?? ''}`.trim();
	const nodeBlob = String(input.nodeName ?? '').toLowerCase();

	// 1. High-specificity product / brand fingerprints (beats generic BlueZ/PipeWire hints!)
	if (nameBlob) {
		for (const [pattern, cat] of NAME_RULES) {
			if (pattern.test(nameBlob)) {
				// For audio sources that are over-ear headphones (like WH-1000XM6 mic), prefer headset_mic
				if (input.mediaRole === 'source' && cat === 'headphones') {
					return preset('headset');
				}
				return preset(cat);
			}
		}
	}

	// 2. PipeWire HDMI / DisplayPort / USB audio node hints
	if (nodeBlob) {
		if (/hdmi|displayport|\bdp\b/.test(nodeBlob)) return preset('tv');
		if (/webcam|v4l2|camera/.test(nodeBlob)) return preset('webcam');
		if (/usb/.test(nodeBlob) && input.mediaRole === 'source') return preset('microphone');
	}

	// 3. BLE GAP Appearance (very accurate for modern BLE keyboards, mice, earbuds, watches, rings)
	if (input.appearance) {
		const byApp = classifyByAppearance(input.appearance);
		if (byApp) return preset(byApp);
	}

	// 4. Classic Bluetooth Class of Device (24-bit CoD)
	if (input.deviceClass) {
		const byCod = classifyByBluetoothClass(input.deviceClass);
		if (byCod) {
			if (input.mediaRole === 'source' && byCod === 'headphones') return preset('headset');
			return preset(byCod);
		}
	}

	// 5. BlueZ Icon / PipeWire form_factor
	const byHint = classifyByIconOrFormFactor(input.iconHint, input.formFactor, input.mediaRole);
	if (byHint) return preset(byHint);

	// 6. Bluetooth Service UUIDs
	const byUuid = classifyByUuids(input.uuids);
	if (byUuid) return preset(byUuid);

	// 7. Sensible role-aware fallback
	if (input.mediaRole === 'source') return preset('microphone');
	if (input.mediaRole === 'sink') {
		if (/analog|built-?in|ryzen|intel|alc\d|hda|sof/i.test(`${nameBlob} ${nodeBlob}`)) {
			return preset('speaker');
		}
		return preset('speaker');
	}
	if (input.isBluetooth || input.mediaRole === 'bluetooth') return preset('bluetooth');
	return preset('other');
}

/**
 * Returns the exact Material Symbols Rounded battery icon for a 0..100 percentage.
 */
export function batteryLevelIcon(percent: number | null | undefined, charging = false): string {
	if (percent === null || percent === undefined || !Number.isFinite(percent)) return 'battery_unknown';
	if (charging) return 'battery_charging_full';
	if (percent <= 12) return 'battery_alert';
	if (percent <= 24) return 'battery_1_bar';
	if (percent <= 38) return 'battery_2_bar';
	if (percent <= 52) return 'battery_3_bar';
	if (percent <= 68) return 'battery_4_bar';
	if (percent <= 82) return 'battery_5_bar';
	if (percent <= 94) return 'battery_6_bar';
	return 'battery_full';
}

/**
 * Converts a Wi-Fi AP frequency in MHz into a concise band label (`6 GHz`, `5 GHz`, `2.4 GHz`).
 */
export function wifiFrequencyToBand(freqMhz: number | null | undefined): '6 GHz' | '5 GHz' | '2.4 GHz' | '' {
	if (!freqMhz || !Number.isFinite(freqMhz)) return '';
	if (freqMhz >= 5925) return '6 GHz';
	if (freqMhz >= 4900) return '5 GHz';
	if (freqMhz >= 2400) return '2.4 GHz';
	return '';
}

/**
 * Converts a Bluetooth RSSI (dBm) into a 0..100 proximity score and signal icon.
 */
export function rssiToSignal(rssi: number | null | undefined): { percent: number; icon: string } | null {
	if (rssi === null || rssi === undefined || !Number.isFinite(rssi)) return null;
	const clamped = Math.max(-100, Math.min(-35, rssi));
	const percent = Math.round(((clamped + 100) / 65) * 100);
	const icon =
		percent >= 70
			? 'signal_cellular_alt'
			: percent >= 40
				? 'signal_cellular_alt_2_bar'
				: 'signal_cellular_alt_1_bar';
	return { percent, icon };
}
