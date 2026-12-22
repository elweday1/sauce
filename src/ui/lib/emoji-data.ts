/**
 * Shared Categorized 280+ Emoji, NerdFont & Material Symbols Catalog (`src/ui/lib/emoji-data.ts`).
 *
 * Pure zero-dependency TypeScript shared across the Emoji applet and Unified Launcher via `#ui`.
 */

export type EmojiCategoryId =
	| 'all'
	| 'smileys'
	| 'hands'
	| 'status'
	| 'tech'
	| 'nature'
	| 'nerdfont'
	| 'material';

export interface EmojiEntry {
	id: string;
	glyph: string;
	copyText: string;
	name: string;
	category: Exclude<EmojiCategoryId, 'all'>;
	tags: string;
	isMaterialIcon?: boolean;
}

export const EMOJI_CATEGORIES: ReadonlyArray<{ id: EmojiCategoryId; label: string; icon: string }> = [
	{ id: 'all', label: 'All', icon: 'apps' },
	{ id: 'smileys', label: 'Smileys', icon: 'mood' },
	{ id: 'hands', label: 'Hands', icon: 'thumb_up' },
	{ id: 'status', label: 'Status', icon: 'verified' },
	{ id: 'tech', label: 'Tech', icon: 'terminal' },
	{ id: 'nature', label: 'Nature', icon: 'eco' },
	{ id: 'nerdfont', label: 'Nerd', icon: 'code' },
	{ id: 'material', label: 'Icons', icon: 'interests' }
];

type BaseCategory = Exclude<EmojiCategoryId, 'all'>;
type RawTuple = readonly [glyph: string, name: string, tags: string];

function buildGroup(
	category: BaseCategory,
	startIdx: number,
	rows: readonly RawTuple[],
	isMaterialIcon?: boolean
): EmojiEntry[] {
	return rows.map(([glyph, name, tags], offset) => ({
		id: `${category}-${startIdx + offset}`,
		glyph,
		copyText: glyph,
		name,
		category,
		tags: `${name.toLowerCase()} ${tags.toLowerCase()}`,
		...(isMaterialIcon ? { isMaterialIcon: true } : {})
	}));
}

// Primary 229 entries keep stable indices (0..228) for persisted emoji_recent.json IDs.
const GROUPS: ReadonlyArray<readonly [BaseCategory, readonly RawTuple[], boolean?]> = [
	['smileys', [
		['😀', 'Grinning Face', 'smile happy joy grin'],
		['😃', 'Grinning Big Eyes', 'happy smile joy'],
		['😄', 'Grinning Smiling Eyes', 'laugh happy smile'],
		['😁', 'Beaming Face', 'grin smile teeth happy'],
		['😂', 'Tears of Joy', 'laugh lol haha funny cry'],
		['🤣', 'Rolling on Floor Laughing', 'rofl lol haha funny'],
		['😊', 'Smiling Face Blush', 'warm happy blush smile'],
		['😇', 'Smiling Face Halo', 'angel innocent good'],
		['🙂', 'Slightly Smiling', 'smile ok fine'],
		['🙃', 'Upside Down Face', 'silly sarcasm'],
		['😉', 'Winking Face', 'wink joke flirt'],
		['😌', 'Relieved Face', 'calm peace relaxed'],
		['😍', 'Heart Eyes', 'love crush adore'],
		['🥰', 'Smiling with Hearts', 'love warm adore'],
		['😘', 'Blowing Kiss', 'kiss love'],
		['😋', 'Savoring Food', 'yum delicious tasty'],
		['😎', 'Sunglasses', 'cool shades awesome'],
		['🤩', 'Star Struck', 'wow amazing excited'],
		['🥳', 'Partying Face', 'party celebrate birthday'],
		['😏', 'Smirking Face', 'smirk smug sly'],
		['🤔', 'Thinking Face', 'think hmm wonder question'],
		['🤨', 'Raised Eyebrow', 'skeptical doubt hmm'],
		['😐', 'Neutral Face', 'meh flat poker'],
		['🙄', 'Rolling Eyes', 'eyeroll annoyed whatever'],
		['😬', 'Grimacing Face', 'awkward yikes cringe'],
		['😮', 'Open Mouth', 'surprised shock wow'],
		['😲', 'Astonished Face', 'shocked amazed gasp'],
		['😳', 'Flushed Face', 'shy embarrassed blush'],
		['🥺', 'Pleading Face', 'please puppy eyes cute'],
		['😢', 'Crying Face', 'sad tear cry'],
		['😭', 'Loudly Crying', 'sob sad cry tears'],
		['😤', 'Face with Steam', 'angry triumph huff'],
		['😠', 'Angry Face', 'mad annoyed'],
		['😡', 'Pouting Face', 'rage furious mad'],
		['🤯', 'Exploding Head', 'mindblown shock wow'],
		['😱', 'Screaming in Fear', 'scared omg horror'],
		['🥶', 'Cold Face', 'freeze ice chill'],
		['🥵', 'Hot Face', 'heat sweat warm'],
		['😴', 'Sleeping Face', 'sleep tired zzz nap'],
		['🫡', 'Saluting Face', 'salute respect yes sir'],
		['🫠', 'Melting Face', 'melt awkward heat'],
		['🤫', 'Shushing Face', 'shh quiet secret'],
		['🤗', 'Hugging Face', 'hug warm welcome'],
		['💀', 'Skull', 'dead death lmao skeleton'],
		['🤖', 'Robot', 'bot ai tech cyborg']
	]],
	['hands', [
		['👍', 'Thumbs Up', 'yes ok good approve like +1'],
		['👎', 'Thumbs Down', 'no bad dislike -1'],
		['👏', 'Clapping Hands', 'clap applause bravo congrats'],
		['🙌', 'Raising Hands', 'hooray praise celebrate'],
		['🙏', 'Folded Hands', 'please thanks pray namaste'],
		['🤝', 'Handshake', 'deal agree partner meet'],
		['👋', 'Waving Hand', 'hello hi bye wave'],
		['✌️', 'Victory Hand', 'peace two v'],
		['🤞', 'Crossed Fingers', 'luck hope wish'],
		['👌', 'OK Hand', 'ok perfect nice'],
		['🤙', 'Call Me Hand', 'shaka chill'],
		['💪', 'Flexed Biceps', 'strong muscle gym power'],
		['✍️', 'Writing Hand', 'write note edit sign'],
		['👀', 'Eyes', 'look watch see peek'],
		['🧠', 'Brain', 'smart think idea mind'],
		['🫶', 'Heart Hands', 'love appreciate'],
		['👆', 'Pointing Up', 'up point above'],
		['👇', 'Pointing Down', 'down point below'],
		['👉', 'Pointing Right', 'right next arrow'],
		['👈', 'Pointing Left', 'left back arrow'],
		['🎉', 'Party Popper', 'tada celebrate congrats launch'],
		['🏆', 'Trophy', 'win award champion prize'],
		['🥇', 'First Place Medal', 'gold win first'],
		['🎯', 'Direct Hit', 'target goal bullseye focus']
	]],
	['status', [
		['❤️', 'Red Heart', 'love like heart'],
		['🧡', 'Orange Heart', 'love orange'],
		['💛', 'Yellow Heart', 'love yellow'],
		['💚', 'Green Heart', 'love green'],
		['💙', 'Blue Heart', 'love blue'],
		['💜', 'Purple Heart', 'love purple'],
		['🖤', 'Black Heart', 'love dark'],
		['🤍', 'White Heart', 'love pure white'],
		['💔', 'Broken Heart', 'sad breakup'],
		['🔥', 'Fire', 'hot lit flame burn trending'],
		['✨', 'Sparkles', 'magic shine stars clean new'],
		['⭐', 'Star', 'favorite rating'],
		['🌟', 'Glowing Star', 'bright shine'],
		['⚡', 'High Voltage', 'lightning fast zap energy power'],
		['💥', 'Collision', 'boom crash bang'],
		['💯', 'Hundred Points', '100 perfect score agree'],
		['✅', 'Check Mark Button', 'done yes ok pass green'],
		['❌', 'Cross Mark', 'no error fail wrong cancel x'],
		['⚠️', 'Warning', 'alert caution danger warn'],
		['🚫', 'Prohibited', 'no ban block forbidden'],
		['❓', 'Question Mark', 'help ask what'],
		['❗', 'Exclamation Mark', 'important alert notice'],
		['💡', 'Light Bulb', 'idea tip bright smart'],
		['📌', 'Pushpin', 'pin sticky save'],
		['📍', 'Round Pushpin', 'location map pin'],
		['🏷️', 'Label Tag', 'tag price category'],
		['🔔', 'Bell', 'notification alert ring'],
		['🔕', 'Bell Slash', 'mute silent dnd'],
		['🟢', 'Green Circle', 'online ok status dot'],
		['🟡', 'Yellow Circle', 'away warn status dot'],
		['🔴', 'Red Circle', 'busy record error dot'],
		['🔵', 'Blue Circle', 'info status dot']
	]],
	['tech', [
		['💻', 'Laptop', 'computer dev code pc'],
		['🖥️', 'Desktop Monitor', 'screen workstation'],
		['⌨️', 'Keyboard', 'type input keys'],
		['🖱️', 'Computer Mouse', 'click cursor'],
		['📱', 'Smartphone', 'mobile phone cell'],
		['🔋', 'Battery', 'power energy charge'],
		['🔌', 'Electric Plug', 'power cable adapter'],
		['📡', 'Satellite Antenna', 'signal network broadcast'],
		['🌐', 'Globe Meridians', 'web internet world url'],
		['🔒', 'Locked Padlock', 'security private lock pad'],
		['🔓', 'Unlocked Padlock', 'open security unlock'],
		['🔑', 'Key', 'password auth ssh token'],
		['🛡️', 'Shield', 'security firewall protect'],
		['⚙️', 'Gear', 'settings config preferences'],
		['🔧', 'Wrench', 'tool fix repair'],
		['🛠️', 'Hammer and Wrench', 'build dev tools fix'],
		['🧪', 'Test Tube', 'test experiment science lab'],
		['🔬', 'Microscope', 'inspect debug research'],
		['🐛', 'Bug', 'issue defect debug insect'],
		['🚀', 'Rocket', 'launch deploy ship fast space'],
		['📦', 'Package', 'bundle release box npm'],
		['📁', 'Folder', 'dir directory files'],
		['📂', 'Open Folder', 'dir directory open files'],
		['📄', 'Document Page', 'file doc'],
		['📝', 'Memo', 'note write edit docs'],
		['📋', 'Clipboard', 'copy paste list'],
		['📊', 'Bar Chart', 'metrics analytics graph stats'],
		['📈', 'Chart Increasing', 'growth stonks up metrics'],
		['📉', 'Chart Decreasing', 'down drop decline'],
		['📅', 'Calendar', 'schedule date meeting event'],
		['⏰', 'Alarm Clock', 'time wake timer'],
		['⏱️', 'Stopwatch', 'timer speed benchmark'],
		['⏳', 'Hourglass', 'wait loading time'],
		['🔍', 'Magnifying Glass', 'search find lookup zoom'],
		['🔗', 'Link', 'url chain hyper'],
		['💬', 'Speech Balloon', 'chat message comment']
	]],
	['nature', [
		['☀️', 'Sun', 'sunny weather bright day warm'],
		['🌙', 'Crescent Moon', 'night dark mode sleep'],
		['☁️', 'Cloud', 'cloudy weather overcast'],
		['🌧️', 'Rain Cloud', 'rain weather storm'],
		['⛈️', 'Thunderstorm', 'storm lightning rain weather'],
		['❄️', 'Snowflake', 'cold winter snow'],
		['🌈', 'Rainbow', 'color pride weather'],
		['🌊', 'Water Wave', 'ocean sea surf'],
		['🌿', 'Herb Leaf', 'plant green eco'],
		['🌱', 'Seedling', 'grow sprout plant green spring'],
		['🌲', 'Evergreen Tree', 'forest nature pine'],
		['🌸', 'Cherry Blossom', 'flower sakura spring pink'],
		['🐱', 'Cat Face', 'pet kitty animal'],
		['🐶', 'Dog Face', 'pet puppy animal'],
		['🦊', 'Fox', 'animal firefox clever'],
		['🐧', 'Penguin', 'linux tux animal bird'],
		['🦉', 'Owl', 'night wise bird'],
		['🐝', 'Honeybee', 'bee insect'],
		['☕', 'Coffee', 'cafe tea drink break espresso'],
		['🍵', 'Green Tea', 'tea matcha drink'],
		['🍕', 'Pizza', 'food slice lunch dinner'],
		['🍔', 'Hamburger', 'food burger lunch'],
		['🍣', 'Sushi', 'food japanese'],
		['🍎', 'Red Apple', 'fruit food healthy'],
		['🥑', 'Avocado', 'fruit green food'],
		['🎂', 'Birthday Cake', 'party celebrate dessert'],
		['🎵', 'Musical Note', 'music song audio'],
		['🎧', 'Headphones', 'audio listen music'],
		['🎮', 'Video Game', 'gaming controller play'],
		['📷', 'Camera', 'photo capture'],
		['✈️', 'Airplane', 'travel flight trip'],
		['🏠', 'House', 'home building']
	]],
	['nerdfont', [
		['→', 'Right Arrow', 'arrow right next'],
		['←', 'Left Arrow', 'arrow left back'],
		['↑', 'Up Arrow', 'arrow up'],
		['↓', 'Down Arrow', 'arrow down'],
		['↔', 'Left Right Arrow', 'arrow bidirectional'],
		['⇒', 'Double Right Arrow', 'implies fat arrow'],
		['⌘', 'Command Key', 'cmd meta super mac'],
		['⌥', 'Option Key', 'alt option key'],
		['⇧', 'Shift Key', 'shift keycap'],
		['⌃', 'Control Key', 'ctrl control key'],
		['⏎', 'Return Key', 'enter return newline key'],
		['⌫', 'Backspace Key', 'delete backspace'],
		['⎋', 'Escape Key', 'esc escape'],
		['✓', 'Check Mark', 'check tick ok done'],
		['✕', 'Multiplication X', 'close cross cancel'],
		['•', 'Bullet Dot', 'bullet list point separator dot'],
		['·', 'Middle Dot', 'middot interpunct'],
		['…', 'Ellipsis', 'dots horizontal more'],
		['—', 'Em Dash', 'dash long typography'],
		['±', 'Plus Minus', 'math approx tolerance'],
		['×', 'Multiply Sign', 'math times'],
		['÷', 'Divide Sign', 'math division'],
		['≈', 'Approximately Equal', 'math approx'],
		['≠', 'Not Equal', 'math compare neq'],
		['≤', 'Less Than Or Equal', 'math compare leq'],
		['≥', 'Greater Than Or Equal', 'math compare geq'],
		['∞', 'Infinity', 'math loop forever'],
		['λ', 'Greek Lambda', 'math functional'],
		['π', 'Greek Pi', 'math circle'],
		['°', 'Degree Sign', 'temp angle degree math'],
		['\ue0a0', 'NF Git Branch', 'nerdfont git branch powerline'],
		['\uf17c', 'NF Linux Tux', 'nerdfont nf linux os']
	]],
	['material', [
		['search', 'Material Search', 'material icon find lookup'],
		['settings', 'Material Settings', 'material icon gear config'],
		['home', 'Material Home', 'material icon house'],
		['terminal', 'Material Terminal', 'material icon shell cli'],
		['code', 'Material Code', 'material icon dev brackets'],
		['wifi', 'Material Wi-Fi', 'material icon network wireless'],
		['bluetooth', 'Material Bluetooth', 'material icon bt'],
		['volume_up', 'Material Volume Up', 'material icon audio sound'],
		['battery_full', 'Material Battery', 'material icon power'],
		['dark_mode', 'Material Dark Mode', 'material icon moon night'],
		['light_mode', 'Material Light Mode', 'material icon sun bright'],
		['notifications', 'Material Notifications', 'material icon bell alert'],
		['do_not_disturb_on', 'Material DND', 'material icon focus silent'],
		['lock', 'Material Lock', 'material icon security pad'],
		['shield', 'Material Shield', 'material icon privacy security'],
		['mic', 'Material Microphone', 'material icon voice audio'],
		['videocam', 'Material Camera', 'material icon video webcam'],
		['screen_share', 'Material Screen Share', 'material icon cast display'],
		['hard_drive', 'Material Hard Drive', 'material icon disk storage'],
		['memory', 'Material CPU', 'material icon processor chip'],
		['colorize', 'Material Colorize', 'material icon eyedropper picker'],
		['content_copy', 'Material Copy', 'material icon clipboard'],
		['keyboard', 'Material Keyboard', 'material icon typing layout'],
		['accessibility_new', 'Material Accessibility', 'material icon a11y'],
		['bolt', 'Material Bolt', 'material icon fast power energy'],
		['check_circle', 'Material Check Circle', 'material icon ok pass'],
		['warning', 'Material Warning', 'material icon alert caution'],
		['rocket_launch', 'Material Rocket', 'material icon launch deploy']
	], true],
	// Extended superset entries merged from Unified Launcher catalog
	['smileys', [
		['😑', 'Expressionless Face', 'blank deadpan'],
		['😶', 'Face Without Mouth', 'silent quiet speechless'],
		['🥱', 'Yawning Face', 'tired bored sleepy'],
		['🤒', 'Face with Thermometer', 'sick ill fever'],
		['🤕', 'Head Bandage', 'hurt injured ouch'],
		['🤢', 'Nauseated Face', 'sick gross yuck'],
		['🤧', 'Sneezing Face', 'achoo cold tissue'],
		['🤭', 'Hand Over Mouth', 'oops giggle'],
		['😈', 'Smiling Devil', 'evil mischievous horns'],
		['👻', 'Ghost', 'spooky halloween boo'],
		['👽', 'Alien', 'ufo space extraterrestrial'],
		['💩', 'Pile of Poo', 'poop crap'],
		['🤡', 'Clown Face', 'clown silly joke']
	]],
	['hands', [['🎊', 'Confetti Ball', 'celebrate party']]],
	['tech', [
		['🔨', 'Hammer', 'build tool work'],
		['📧', 'E-Mail', 'mail inbox message'],
		['🗑️', 'Wastebasket', 'trash delete remove bin']
	]],
	['nature', [
		['🎶', 'Musical Notes', 'music melody song'],
		['🎤', 'Microphone', 'mic voice record podcast'],
		['🔊', 'Speaker High Volume', 'sound loud audio'],
		['🔇', 'Muted Speaker', 'silent mute audio'],
		['🎬', 'Clapper Board', 'movie film video'],
		['📸', 'Camera with Flash', 'photo screenshot snap'],
		['🎨', 'Artist Palette', 'design color theme paint'],
		['🌤️', 'Sun Behind Small Cloud', 'partly cloudy weather'],
		['🌍', 'Globe Europe-Africa', 'earth world planet'],
		['🦀', 'Crab', 'rust ferris animal'],
		['🐍', 'Snake', 'python animal'],
		['🍜', 'Steaming Bowl', 'ramen noodles soup'],
		['🍰', 'Shortcake', 'cake dessert birthday']
	]],
	['nerdfont', [
		['✗', 'Ballot X', 'cross fail x'],
		['µ', 'Micro Sign', 'mu unit math'],
		['∑', 'N-Ary Summation', 'sigma sum math'],
		['\uf303', 'NerdFont Arch Linux', 'nf arch linux distro'],
		['\uf30a', 'NerdFont Fedora', 'nf fedora linux distro'],
		['\uf31b', 'NerdFont Ubuntu', 'nf ubuntu linux distro'],
		['\uf313', 'NerdFont NixOS', 'nf nix nixos linux'],
		['\ue7a8', 'NerdFont Rust', 'nf rust cargo dev'],
		['\ue628', 'NerdFont TypeScript', 'nf ts typescript js dev'],
		['\ue73c', 'NerdFont Python', 'nf py python dev'],
		['\ue627', 'NerdFont Go', 'nf golang go dev'],
		['\ue702', 'NerdFont Git', 'nf git branch commit'],
		['\uf408', 'NerdFont GitHub', 'nf github repo git'],
		['\uf308', 'NerdFont Docker', 'nf docker container'],
		['\ue62b', 'NerdFont Neovim', 'nf nvim vim editor'],
		['\uf120', 'NerdFont Terminal', 'nf terminal shell bash'],
		['\uf1eb', 'NerdFont Wi-Fi', 'nf wifi network wireless'],
		['\uf293', 'NerdFont Bluetooth', 'nf bluetooth bt'],
		['\uf240', 'NerdFont Battery Full', 'nf battery power'],
		['\uf028', 'NerdFont Volume High', 'nf audio speaker volume'],
		['\uf023', 'NerdFont Lock', 'nf lock security'],
		['\uf011', 'NerdFont Power', 'nf power shutdown'],
		['\uf013', 'NerdFont Settings Gear', 'nf gear config settings'],
		['\uf002', 'NerdFont Search', 'nf search find'],
		['\uf07c', 'NerdFont Folder Open', 'nf folder dir files'],
		['\uf0e7', 'NerdFont Bolt', 'nf lightning fast power']
	]]
];

export const EMOJI_CATALOG: readonly EmojiEntry[] = (() => {
	const out: EmojiEntry[] = [];
	for (const [category, rows, isMaterial] of GROUPS) {
		out.push(...buildGroup(category, out.length, rows, isMaterial));
	}
	return out;
})();

/** Copyable unicode emoji & NerdFont glyph subset (excludes Material icon ligature names). */
export const EMOJI_AND_SYMBOLS: readonly EmojiEntry[] = EMOJI_CATALOG.filter((e) => !e.isMaterialIcon);

/** Pre-indexed lookup map from entry ID to {@link EmojiEntry}. */
export const EMOJI_BY_ID: ReadonlyMap<string, EmojiEntry> = new Map(
	EMOJI_CATALOG.map((entry) => [entry.id, entry])
);

const CATEGORY_LABEL_MAP: ReadonlyMap<EmojiCategoryId, string> = new Map(
	EMOJI_CATEGORIES.map((cat) => [cat.id, cat.label])
);

/** Returns the human-readable label for a catalog category ID. */
export function getCategoryLabel(category: EmojiCategoryId): string {
	return CATEGORY_LABEL_MAP.get(category) ?? category;
}

export function searchEmojiCatalog(query: string, category: EmojiCategoryId = 'all'): EmojiEntry[] {
	const base =
		category === 'all' ? EMOJI_CATALOG : EMOJI_CATALOG.filter((e) => e.category === category);
	const q = query.trim().toLowerCase();
	if (!q) return [...base];
	const tokens = q.split(/\s+/).filter(Boolean);
	return base.filter((entry) =>
		tokens.every(
			(tok) =>
				entry.tags.includes(tok) ||
				entry.glyph.toLowerCase().includes(tok) ||
				entry.category.includes(tok)
		)
	);
}
