import test from 'node:test';
import assert from 'node:assert/strict';

import {
	parseKdl,
	parseKdlWithIncludes,
	serializeKdl
} from '../src/modules/niri/kdl.ts';
import {
	buildBindsKdl,
	buildInputKdl,
	extractCursorConfig,
	extractInputConfig,
	extractKeybinds
} from '../src/modules/niri/config-codec.ts';

test('parseKdl handles comments, slashdash, raw strings, properties, and nested blocks', () => {
	const src = `
// Line comment
/* Nested /* block */ comment */
/- ignored-node "foo" { child 1; }
input {
	keyboard {
		xkb {
			layout "us,eg"
			options "grp:alt_shift_toggle"
		}
		numlock
		repeat-delay 250
		repeat-rate 50
	}
	touchpad {
		tap
		natural-scroll
		dwt
		accel-profile "adaptive"
		accel-speed -0.25
	}
}
window-rule {
	match title=r#"is sharing (your screen|a window)\\.$"#
	open-floating true
}
`;
	const nodes = parseKdl(src, '/tmp/config.kdl');
	assert.equal(nodes.length, 2);
	assert.equal(nodes[0].name, 'input');
	assert.equal(nodes[1].name, 'window-rule');
	assert.equal(nodes[1].children[0].props.title, 'is sharing (your screen|a window)\\.$');
	assert.equal(nodes[1].children[1].args[0], true);
});

test('parseKdlWithIncludes resolves recursive includes, tags sourceFile, and guards cycles', () => {
	const files = {
		'/cfg/dux.kdl': `
input {
	touchpad {
		tap
		natural-scroll
		accel-speed 0.0
	}
}
include optional=true "shell/input.kdl"
include optional=true "shell/binds.kdl"
`,
		'/cfg/shell/input.kdl': `
include "../dux.kdl"
input {
	touchpad {
		dwt
		accel-profile "flat"
		accel-speed 0.35
	}
}
cursor {
	xcursor-theme "Sweet-cursors"
	xcursor-size 36
	hide-when-typing
}
`,
		'/cfg/shell/binds.kdl': `
binds {
	Mod+T hotkey-overlay-title="Terminal" { spawn "foot"; }
}
`
	};

	const { nodes } = parseKdlWithIncludes('/cfg/dux.kdl', (p) => files[p] ?? null);
	const input = extractInputConfig(nodes);
	const cursor = extractCursorConfig(nodes);
	const binds = extractKeybinds(nodes, '/cfg/shell/binds.kdl');

	assert.equal(input.tapToClick, false);
	assert.equal(input.disableWhileTyping, true);
	assert.equal(input.touchpadAccelProfile, 'flat');
	assert.equal(input.touchpadSpeed, 0.35);

	assert.equal(cursor.theme, 'Sweet-cursors');
	assert.equal(cursor.size, 36);
	assert.equal(cursor.hideWhenTyping, true);

	assert.equal(binds.length, 1);
	assert.equal(binds[0].key, 'Mod+T');
	assert.equal(binds[0].action, 'spawn foot');
	assert.equal(binds[0].title, 'Terminal');
	assert.equal(binds[0].isOverride, true);
});

test('extractKeybinds applies override semantics and flags base conflicts', () => {
	const files = {
		'/cfg/base.kdl': `
binds {
	Mod+Q { close-window; }
	Mod+Q { spawn "notify-send" "dup"; }
	Mod+T hotkey-overlay-title="Shell: Terminal" { spawn "kitty"; }
}
include optional=true "shell/binds.kdl"
`,
		'/cfg/shell/binds.kdl': `
binds {
	Mod+T hotkey-overlay-title="Shell: Foot" allow-when-locked=true repeat=false { spawn "foot"; }
}
`
	};

	const { nodes } = parseKdlWithIncludes('/cfg/base.kdl', (p) => files[p] ?? null);
	const binds = extractKeybinds(nodes, '/cfg/shell/binds.kdl');
	const byKey = new Map(binds.map((b) => [b.key, b]));

	const q = byKey.get('Mod+Q');
	assert.ok(q);
	assert.equal(q.hasConflict, true);
	assert.equal(q.isOverride, false);

	const t = byKey.get('Mod+T');
	assert.ok(t);
	assert.equal(t.action, 'spawn foot');
	assert.equal(t.title, 'Shell: Foot');
	assert.equal(t.allowWhenLocked, true);
	assert.equal(t.repeat, false);
	assert.equal(t.isOverride, true);
	assert.equal(t.hasConflict, false);
});

test('buildInputKdl and buildBindsKdl round-trip cleanly through parseKdl', () => {
	const inputKdl = buildInputKdl(
		{
			backend: 'niri',
			writable: true,
			tapToClick: true,
			touchpadNaturalScroll: false,
			disableWhileTyping: true,
			touchpadLeftHanded: true,
			touchpadSpeed: 0.4,
			touchpadAccelProfile: 'flat',
			mouseNaturalScroll: true,
			mouseLeftHanded: false,
			mouseSpeed: -0.15,
			mouseAccelProfile: 'adaptive',
			repeatDelay: 300,
			repeatRate: 45,
			numlock: true,
			xkbLayout: 'us,eg',
			xkbVariant: '',
			xkbOptions: 'grp:alt_shift_toggle'
		},
		{
			backend: 'niri',
			writable: true,
			theme: 'Bibata-Modern-Ice',
			size: 32,
			hideWhenTyping: true
		}
	);

	const parsed = parseKdl(inputKdl, '/cfg/shell/input.kdl');
	const input = extractInputConfig(parsed);
	const cursor = extractCursorConfig(parsed);

	assert.equal(input.tapToClick, true);
	assert.equal(input.touchpadNaturalScroll, false);
	assert.equal(input.touchpadLeftHanded, true);
	assert.equal(input.touchpadSpeed, 0.4);
	assert.equal(input.mouseNaturalScroll, true);
	assert.equal(input.mouseSpeed, -0.15);
	assert.equal(input.repeatDelay, 300);
	assert.equal(input.repeatRate, 45);
	assert.equal(input.numlock, true);
	assert.equal(input.xkbLayout, 'us,eg');
	assert.equal(input.xkbOptions, 'grp:alt_shift_toggle');
	assert.equal(cursor.theme, 'Bibata-Modern-Ice');
	assert.equal(cursor.size, 32);
	assert.equal(cursor.hideWhenTyping, true);

	const bindsKdl = buildBindsKdl([
		{ key: 'Mod+Return', action: 'spawn "foot"', title: 'Terminal', allowWhenLocked: true, repeat: false }
	]);
	const parsedBinds = extractKeybinds(parseKdl(bindsKdl, '/cfg/shell/binds.kdl'), '/cfg/shell/binds.kdl');
	assert.equal(parsedBinds.length, 1);
	assert.equal(parsedBinds[0].key, 'Mod+Return');
	assert.equal(parsedBinds[0].action, 'spawn foot');
	assert.equal(parsedBinds[0].allowWhenLocked, true);
	assert.equal(parsedBinds[0].repeat, false);

	// Verify serializeKdl produces valid re-parseable output
	const reserialized = serializeKdl(parsed);
	assert.ok(parseKdl(reserialized).length === 2);
});
