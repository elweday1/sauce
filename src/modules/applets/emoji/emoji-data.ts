/**
 * Categorized 220+ Emoji, NerdFont & Material Symbols Catalog (`emoji-data.ts`).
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

interface RawEmojiSpec {
	g: string;
	n: string;
	c: Exclude<EmojiCategoryId, 'all'>;
	t: string;
	m?: boolean;
}

const RAW_ENTRIES: readonly RawEmojiSpec[] = [
	// Smileys & Emotions (45)
	{ g: '😀', n: 'Grinning Face', c: 'smileys', t: 'smile happy joy grin' },
	{ g: '😃', n: 'Grinning Big Eyes', c: 'smileys', t: 'happy smile joy' },
	{ g: '😄', n: 'Grinning Smiling Eyes', c: 'smileys', t: 'laugh happy smile' },
	{ g: '😁', n: 'Beaming Face', c: 'smileys', t: 'grin teeth happy' },
	{ g: '😂', n: 'Tears of Joy', c: 'smileys', t: 'laugh lol haha funny' },
	{ g: '🤣', n: 'Rolling on Floor Laughing', c: 'smileys', t: 'rofl lol haha' },
	{ g: '😊', n: 'Smiling Face Blush', c: 'smileys', t: 'warm happy blush' },
	{ g: '😇', n: 'Smiling Face Halo', c: 'smileys', t: 'angel innocent good' },
	{ g: '🙂', n: 'Slightly Smiling', c: 'smileys', t: 'smile ok fine' },
	{ g: '🙃', n: 'Upside Down Face', c: 'smileys', t: 'silly sarcasm' },
	{ g: '😉', n: 'Winking Face', c: 'smileys', t: 'wink joke flirt' },
	{ g: '😌', n: 'Relieved Face', c: 'smileys', t: 'calm peace relaxed' },
	{ g: '😍', n: 'Heart Eyes', c: 'smileys', t: 'love crush adore' },
	{ g: '🥰', n: 'Smiling with Hearts', c: 'smileys', t: 'love warm adore' },
	{ g: '😘', n: 'Blowing Kiss', c: 'smileys', t: 'kiss love' },
	{ g: '😋', n: 'Savoring Food', c: 'smileys', t: 'yum delicious tasty' },
	{ g: '😎', n: 'Sunglasses', c: 'smileys', t: 'cool shades awesome' },
	{ g: '🤩', n: 'Star Struck', c: 'smileys', t: 'wow amazing excited' },
	{ g: '🥳', n: 'Partying Face', c: 'smileys', t: 'party celebrate birthday' },
	{ g: '😏', n: 'Smirking Face', c: 'smileys', t: 'smirk smug sly' },
	{ g: '🤔', n: 'Thinking Face', c: 'smileys', t: 'think hmm wonder' },
	{ g: '🤨', n: 'Raised Eyebrow', c: 'smileys', t: 'skeptical doubt' },
	{ g: '😐', n: 'Neutral Face', c: 'smileys', t: 'meh flat poker' },
	{ g: '🙄', n: 'Rolling Eyes', c: 'smileys', t: 'eyeroll annoyed' },
	{ g: '😬', n: 'Grimacing Face', c: 'smileys', t: 'awkward yikes cringe' },
	{ g: '😮', n: 'Open Mouth', c: 'smileys', t: 'surprised shock wow' },
	{ g: '😲', n: 'Astonished Face', c: 'smileys', t: 'shocked amazed' },
	{ g: '😳', n: 'Flushed Face', c: 'smileys', t: 'shy embarrassed blush' },
	{ g: '🥺', n: 'Pleading Face', c: 'smileys', t: 'please puppy cute' },
	{ g: '😢', n: 'Crying Face', c: 'smileys', t: 'sad tear cry' },
	{ g: '😭', n: 'Loudly Crying', c: 'smileys', t: 'sob sad tears' },
	{ g: '😤', n: 'Face with Steam', c: 'smileys', t: 'angry triumph huff' },
	{ g: '😠', n: 'Angry Face', c: 'smileys', t: 'mad annoyed' },
	{ g: '😡', n: 'Pouting Face', c: 'smileys', t: 'rage furious' },
	{ g: '🤯', n: 'Exploding Head', c: 'smileys', t: 'mindblown shock' },
	{ g: '😱', n: 'Screaming in Fear', c: 'smileys', t: 'scared omg horror' },
	{ g: '🥶', n: 'Cold Face', c: 'smileys', t: 'freeze ice chill' },
	{ g: '🥵', n: 'Hot Face', c: 'smileys', t: 'heat sweat warm' },
	{ g: '😴', n: 'Sleeping Face', c: 'smileys', t: 'sleep tired zzz' },
	{ g: '🫡', n: 'Saluting Face', c: 'smileys', t: 'salute respect yes' },
	{ g: '🫠', n: 'Melting Face', c: 'smileys', t: 'melt awkward' },
	{ g: '🤫', n: 'Shushing Face', c: 'smileys', t: 'shh quiet secret' },
	{ g: '🤗', n: 'Hugging Face', c: 'smileys', t: 'hug welcome' },
	{ g: '💀', n: 'Skull', c: 'smileys', t: 'dead lmao skeleton' },
	{ g: '🤖', n: 'Robot', c: 'smileys', t: 'bot ai tech' },

	// Hands & Gestures (24)
	{ g: '👍', n: 'Thumbs Up', c: 'hands', t: 'yes ok good approve +1' },
	{ g: '👎', n: 'Thumbs Down', c: 'hands', t: 'no bad dislike -1' },
	{ g: '👏', n: 'Clapping Hands', c: 'hands', t: 'clap applause bravo' },
	{ g: '🙌', n: 'Raising Hands', c: 'hands', t: 'hooray celebrate' },
	{ g: '🙏', n: 'Folded Hands', c: 'hands', t: 'please thanks pray' },
	{ g: '🤝', n: 'Handshake', c: 'hands', t: 'deal agree partner' },
	{ g: '👋', n: 'Waving Hand', c: 'hands', t: 'hello hi bye wave' },
	{ g: '✌️', n: 'Victory Hand', c: 'hands', t: 'peace two' },
	{ g: '🤞', n: 'Crossed Fingers', c: 'hands', t: 'luck hope wish' },
	{ g: '👌', n: 'OK Hand', c: 'hands', t: 'ok perfect nice' },
	{ g: '🤙', n: 'Call Me Hand', c: 'hands', t: 'shaka chill' },
	{ g: '💪', n: 'Flexed Biceps', c: 'hands', t: 'strong muscle power' },
	{ g: '✍️', n: 'Writing Hand', c: 'hands', t: 'write note sign' },
	{ g: '👀', n: 'Eyes', c: 'hands', t: 'look watch see peek' },
	{ g: '🧠', n: 'Brain', c: 'hands', t: 'smart think idea' },
	{ g: '🫶', n: 'Heart Hands', c: 'hands', t: 'love appreciate' },
	{ g: '👆', n: 'Pointing Up', c: 'hands', t: 'up point above' },
	{ g: '👇', n: 'Pointing Down', c: 'hands', t: 'down point below' },
	{ g: '👉', n: 'Pointing Right', c: 'hands', t: 'right next arrow' },
	{ g: '👈', n: 'Pointing Left', c: 'hands', t: 'left back arrow' },
	{ g: '🎉', n: 'Party Popper', c: 'hands', t: 'tada celebrate launch' },
	{ g: '🏆', n: 'Trophy', c: 'hands', t: 'win award prize' },
	{ g: '🥇', n: 'First Place Medal', c: 'hands', t: 'gold win first' },
	{ g: '🎯', n: 'Direct Hit', c: 'hands', t: 'target goal focus' },

	// Status, Hearts & Badges (32)
	{ g: '❤️', n: 'Red Heart', c: 'status', t: 'love like heart' },
	{ g: '🧡', n: 'Orange Heart', c: 'status', t: 'love orange' },
	{ g: '💛', n: 'Yellow Heart', c: 'status', t: 'love yellow' },
	{ g: '💚', n: 'Green Heart', c: 'status', t: 'love green' },
	{ g: '💙', n: 'Blue Heart', c: 'status', t: 'love blue' },
	{ g: '💜', n: 'Purple Heart', c: 'status', t: 'love purple' },
	{ g: '🖤', n: 'Black Heart', c: 'status', t: 'love dark' },
	{ g: '🤍', n: 'White Heart', c: 'status', t: 'love white' },
	{ g: '💔', n: 'Broken Heart', c: 'status', t: 'sad breakup' },
	{ g: '🔥', n: 'Fire', c: 'status', t: 'hot lit flame trending' },
	{ g: '✨', n: 'Sparkles', c: 'status', t: 'magic shine clean new' },
	{ g: '⭐', n: 'Star', c: 'status', t: 'favorite rating' },
	{ g: '🌟', n: 'Glowing Star', c: 'status', t: 'bright shine' },
	{ g: '⚡', n: 'High Voltage', c: 'status', t: 'fast zap energy power' },
	{ g: '💥', n: 'Collision', c: 'status', t: 'boom crash bang' },
	{ g: '💯', n: 'Hundred Points', c: 'status', t: '100 perfect score' },
	{ g: '✅', n: 'Check Mark Button', c: 'status', t: 'done yes ok pass' },
	{ g: '❌', n: 'Cross Mark', c: 'status', t: 'no error fail cancel' },
	{ g: '⚠️', n: 'Warning', c: 'status', t: 'alert caution warn' },
	{ g: '🚫', n: 'Prohibited', c: 'status', t: 'ban block forbidden' },
	{ g: '❓', n: 'Question Mark', c: 'status', t: 'help ask what' },
	{ g: '❗', n: 'Exclamation Mark', c: 'status', t: 'important alert' },
	{ g: '💡', n: 'Light Bulb', c: 'status', t: 'idea tip smart' },
	{ g: '📌', n: 'Pushpin', c: 'status', t: 'pin sticky save' },
	{ g: '📍', n: 'Round Pushpin', c: 'status', t: 'location map' },
	{ g: '🏷️', n: 'Label Tag', c: 'status', t: 'tag category' },
	{ g: '🔔', n: 'Bell', c: 'status', t: 'notification alert' },
	{ g: '🔕', n: 'Bell Slash', c: 'status', t: 'mute silent dnd' },
	{ g: '🟢', n: 'Green Circle', c: 'status', t: 'online ok dot' },
	{ g: '🟡', n: 'Yellow Circle', c: 'status', t: 'away warn dot' },
	{ g: '🔴', n: 'Red Circle', c: 'status', t: 'busy record error dot' },
	{ g: '🔵', n: 'Blue Circle', c: 'status', t: 'info status dot' },

	// Tech, Dev & Productivity (36)
	{ g: '💻', n: 'Laptop', c: 'tech', t: 'computer dev code pc' },
	{ g: '🖥️', n: 'Desktop Monitor', c: 'tech', t: 'screen workstation' },
	{ g: '⌨️', n: 'Keyboard', c: 'tech', t: 'type input keys' },
	{ g: '🖱️', n: 'Computer Mouse', c: 'tech', t: 'click cursor' },
	{ g: '📱', n: 'Smartphone', c: 'tech', t: 'mobile phone' },
	{ g: '🔋', n: 'Battery', c: 'tech', t: 'power charge' },
	{ g: '🔌', n: 'Electric Plug', c: 'tech', t: 'power cable' },
	{ g: '📡', n: 'Satellite Antenna', c: 'tech', t: 'signal network' },
	{ g: '🌐', n: 'Globe Meridians', c: 'tech', t: 'web internet url' },
	{ g: '🔒', n: 'Locked Padlock', c: 'tech', t: 'security private lock' },
	{ g: '🔓', n: 'Unlocked Padlock', c: 'tech', t: 'open unlock' },
	{ g: '🔑', n: 'Key', c: 'tech', t: 'password auth ssh token' },
	{ g: '🛡️', n: 'Shield', c: 'tech', t: 'security firewall protect' },
	{ g: '⚙️', n: 'Gear', c: 'tech', t: 'settings config' },
	{ g: '🔧', n: 'Wrench', c: 'tech', t: 'tool fix repair' },
	{ g: '🛠️', n: 'Hammer and Wrench', c: 'tech', t: 'build dev tools' },
	{ g: '🧪', n: 'Test Tube', c: 'tech', t: 'test experiment lab' },
	{ g: '🔬', n: 'Microscope', c: 'tech', t: 'inspect debug research' },
	{ g: '🐛', n: 'Bug', c: 'tech', t: 'issue defect debug' },
	{ g: '🚀', n: 'Rocket', c: 'tech', t: 'launch deploy ship fast' },
	{ g: '📦', n: 'Package', c: 'tech', t: 'bundle release box' },
	{ g: '📁', n: 'Folder', c: 'tech', t: 'directory files' },
	{ g: '📂', n: 'Open Folder', c: 'tech', t: 'directory open' },
	{ g: '📄', n: 'Document Page', c: 'tech', t: 'file doc' },
	{ g: '📝', n: 'Memo', c: 'tech', t: 'note write edit' },
	{ g: '📋', n: 'Clipboard', c: 'tech', t: 'copy paste list' },
	{ g: '📊', n: 'Bar Chart', c: 'tech', t: 'metrics analytics stats' },
	{ g: '📈', n: 'Chart Increasing', c: 'tech', t: 'growth up metrics' },
	{ g: '📉', n: 'Chart Decreasing', c: 'tech', t: 'down drop' },
	{ g: '📅', n: 'Calendar', c: 'tech', t: 'schedule date meeting' },
	{ g: '⏰', n: 'Alarm Clock', c: 'tech', t: 'time wake timer' },
	{ g: '⏱️', n: 'Stopwatch', c: 'tech', t: 'timer benchmark' },
	{ g: '⏳', n: 'Hourglass', c: 'tech', t: 'wait loading time' },
	{ g: '🔍', n: 'Magnifying Glass', c: 'tech', t: 'search find lookup' },
	{ g: '🔗', n: 'Link', c: 'tech', t: 'url chain' },
	{ g: '💬', n: 'Speech Balloon', c: 'tech', t: 'chat message comment' },

	// Nature, Weather, Food & Travel (32)
	{ g: '☀️', n: 'Sun', c: 'nature', t: 'weather bright day warm' },
	{ g: '🌙', n: 'Crescent Moon', c: 'nature', t: 'night dark sleep' },
	{ g: '☁️', n: 'Cloud', c: 'nature', t: 'weather overcast' },
	{ g: '🌧️', n: 'Rain Cloud', c: 'nature', t: 'rain weather' },
	{ g: '⛈️', n: 'Thunderstorm', c: 'nature', t: 'storm lightning rain' },
	{ g: '❄️', n: 'Snowflake', c: 'nature', t: 'cold winter snow' },
	{ g: '🌈', n: 'Rainbow', c: 'nature', t: 'color pride weather' },
	{ g: '🌊', n: 'Water Wave', c: 'nature', t: 'ocean sea surf' },
	{ g: '🌿', n: 'Herb Leaf', c: 'nature', t: 'plant green eco' },
	{ g: '🌱', n: 'Seedling', c: 'nature', t: 'grow sprout plant' },
	{ g: '🌲', n: 'Evergreen Tree', c: 'nature', t: 'forest pine' },
	{ g: '🌸', n: 'Cherry Blossom', c: 'nature', t: 'flower spring pink' },
	{ g: '🐱', n: 'Cat Face', c: 'nature', t: 'pet kitty animal' },
	{ g: '🐶', n: 'Dog Face', c: 'nature', t: 'pet puppy animal' },
	{ g: '🦊', n: 'Fox', c: 'nature', t: 'animal clever' },
	{ g: '🐧', n: 'Penguin', c: 'nature', t: 'linux tux bird' },
	{ g: '🦉', n: 'Owl', c: 'nature', t: 'night wise bird' },
	{ g: '🐝', n: 'Honeybee', c: 'nature', t: 'bee insect' },
	{ g: '☕', n: 'Coffee', c: 'nature', t: 'cafe drink espresso' },
	{ g: '🍵', n: 'Green Tea', c: 'nature', t: 'tea matcha drink' },
	{ g: '🍕', n: 'Pizza', c: 'nature', t: 'food lunch dinner' },
	{ g: '🍔', n: 'Hamburger', c: 'nature', t: 'food burger' },
	{ g: '🍣', n: 'Sushi', c: 'nature', t: 'food japanese' },
	{ g: '🍎', n: 'Red Apple', c: 'nature', t: 'fruit healthy' },
	{ g: '🥑', n: 'Avocado', c: 'nature', t: 'fruit green food' },
	{ g: '🎂', n: 'Birthday Cake', c: 'nature', t: 'party celebrate dessert' },
	{ g: '🎵', n: 'Musical Note', c: 'nature', t: 'music song audio' },
	{ g: '🎧', n: 'Headphones', c: 'nature', t: 'audio listen music' },
	{ g: '🎮', n: 'Video Game', c: 'nature', t: 'gaming controller play' },
	{ g: '📷', n: 'Camera', c: 'nature', t: 'photo capture' },
	{ g: '✈️', n: 'Airplane', c: 'nature', t: 'travel flight trip' },
	{ g: '🏠', n: 'House', c: 'nature', t: 'home building' },

	// NerdFont, Unicode Arrows, Math & Dev Glyphs (32)
	{ g: '→', n: 'Right Arrow', c: 'nerdfont', t: 'arrow right next' },
	{ g: '←', n: 'Left Arrow', c: 'nerdfont', t: 'arrow left back' },
	{ g: '↑', n: 'Up Arrow', c: 'nerdfont', t: 'arrow up' },
	{ g: '↓', n: 'Down Arrow', c: 'nerdfont', t: 'arrow down' },
	{ g: '↔', n: 'Left Right Arrow', c: 'nerdfont', t: 'arrow bidirectional' },
	{ g: '⇒', n: 'Double Right Arrow', c: 'nerdfont', t: 'implies fat arrow' },
	{ g: '⌘', n: 'Command Key', c: 'nerdfont', t: 'cmd meta super mac' },
	{ g: '⌥', n: 'Option Key', c: 'nerdfont', t: 'alt option key' },
	{ g: '⇧', n: 'Shift Key', c: 'nerdfont', t: 'shift keycap' },
	{ g: '⌃', n: 'Control Key', c: 'nerdfont', t: 'ctrl control key' },
	{ g: '⏎', n: 'Return Key', c: 'nerdfont', t: 'enter return key' },
	{ g: '⌫', n: 'Backspace Key', c: 'nerdfont', t: 'delete backspace' },
	{ g: '⎋', n: 'Escape Key', c: 'nerdfont', t: 'esc escape' },
	{ g: '✓', n: 'Check Mark', c: 'nerdfont', t: 'check tick done' },
	{ g: '✕', n: 'Multiplication X', c: 'nerdfont', t: 'close cross cancel' },
	{ g: '•', n: 'Bullet Dot', c: 'nerdfont', t: 'bullet separator dot' },
	{ g: '·', n: 'Middle Dot', c: 'nerdfont', t: 'middot interpunct' },
	{ g: '…', n: 'Ellipsis', c: 'nerdfont', t: 'dots horizontal more' },
	{ g: '—', n: 'Em Dash', c: 'nerdfont', t: 'dash long typography' },
	{ g: '±', n: 'Plus Minus', c: 'nerdfont', t: 'math tolerance' },
	{ g: '×', n: 'Multiply Sign', c: 'nerdfont', t: 'math times' },
	{ g: '÷', n: 'Divide Sign', c: 'nerdfont', t: 'math division' },
	{ g: '≈', n: 'Approximately Equal', c: 'nerdfont', t: 'math approx' },
	{ g: '≠', n: 'Not Equal', c: 'nerdfont', t: 'math neq' },
	{ g: '≤', n: 'Less Than Or Equal', c: 'nerdfont', t: 'math leq' },
	{ g: '≥', n: 'Greater Than Or Equal', c: 'nerdfont', t: 'math geq' },
	{ g: '∞', n: 'Infinity', c: 'nerdfont', t: 'math loop forever' },
	{ g: 'λ', n: 'Greek Lambda', c: 'nerdfont', t: 'math functional' },
	{ g: 'π', n: 'Greek Pi', c: 'nerdfont', t: 'math circle' },
	{ g: '°', n: 'Degree Sign', c: 'nerdfont', t: 'temp angle degree' },
	{ g: '\ue0a0', n: 'NF Git Branch', c: 'nerdfont', t: 'nerdfont git branch powerline' },
	{ g: '\uf17c', n: 'NF Linux Tux', c: 'nerdfont', t: 'nerdfont linux os' },

	// Material Symbols Rounded (28)
	{ g: 'search', n: 'Material Search', c: 'material', t: 'material icon find lookup', m: true },
	{ g: 'settings', n: 'Material Settings', c: 'material', t: 'material icon gear config', m: true },
	{ g: 'home', n: 'Material Home', c: 'material', t: 'material icon house', m: true },
	{ g: 'terminal', n: 'Material Terminal', c: 'material', t: 'material icon shell cli', m: true },
	{ g: 'code', n: 'Material Code', c: 'material', t: 'material icon dev brackets', m: true },
	{ g: 'wifi', n: 'Material Wi-Fi', c: 'material', t: 'material icon network wireless', m: true },
	{ g: 'bluetooth', n: 'Material Bluetooth', c: 'material', t: 'material icon bt', m: true },
	{ g: 'volume_up', n: 'Material Volume Up', c: 'material', t: 'material icon audio sound', m: true },
	{ g: 'battery_full', n: 'Material Battery', c: 'material', t: 'material icon power', m: true },
	{ g: 'dark_mode', n: 'Material Dark Mode', c: 'material', t: 'material icon moon night', m: true },
	{ g: 'light_mode', n: 'Material Light Mode', c: 'material', t: 'material icon sun bright', m: true },
	{ g: 'notifications', n: 'Material Notifications', c: 'material', t: 'material icon bell alert', m: true },
	{ g: 'do_not_disturb_on', n: 'Material DND', c: 'material', t: 'material icon focus silent', m: true },
	{ g: 'lock', n: 'Material Lock', c: 'material', t: 'material icon security pad', m: true },
	{ g: 'shield', n: 'Material Shield', c: 'material', t: 'material icon privacy security', m: true },
	{ g: 'mic', n: 'Material Microphone', c: 'material', t: 'material icon voice audio', m: true },
	{ g: 'videocam', n: 'Material Camera', c: 'material', t: 'material icon video webcam', m: true },
	{ g: 'screen_share', n: 'Material Screen Share', c: 'material', t: 'material icon cast display', m: true },
	{ g: 'hard_drive', n: 'Material Hard Drive', c: 'material', t: 'material icon disk storage', m: true },
	{ g: 'memory', n: 'Material CPU', c: 'material', t: 'material icon processor chip', m: true },
	{ g: 'colorize', n: 'Material Colorize', c: 'material', t: 'material icon eyedropper picker', m: true },
	{ g: 'content_copy', n: 'Material Copy', c: 'material', t: 'material icon clipboard', m: true },
	{ g: 'keyboard', n: 'Material Keyboard', c: 'material', t: 'material icon typing layout', m: true },
	{ g: 'accessibility_new', n: 'Material Accessibility', c: 'material', t: 'material icon a11y', m: true },
	{ g: 'bolt', n: 'Material Bolt', c: 'material', t: 'material icon fast power energy', m: true },
	{ g: 'check_circle', n: 'Material Check Circle', c: 'material', t: 'material icon ok pass', m: true },
	{ g: 'warning', n: 'Material Warning', c: 'material', t: 'material icon alert caution', m: true },
	{ g: 'rocket_launch', n: 'Material Rocket', c: 'material', t: 'material icon launch deploy', m: true }
];

export const EMOJI_CATALOG: readonly EmojiEntry[] = RAW_ENTRIES.map((raw, idx) => ({
	id: `${raw.c}-${idx}`,
	glyph: raw.g,
	copyText: raw.g,
	name: raw.n,
	category: raw.c,
	tags: `${raw.n.toLowerCase()} ${raw.t.toLowerCase()}`,
	isMaterialIcon: raw.m
}));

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
