import assert from 'node:assert/strict';
import test from 'node:test';
import {
	addAppToFolderSpec,
	computeFolderGridNextIndex,
	createFolderFromAppSpec,
	createFolderSpec,
	deleteFolderSpec,
	extractStandalonePinIds,
	makeFolderSlotKey,
	moveAppBetweenFoldersSpec,
	moveAppInsideFolderSpec,
	moveAppOutOfFolderSpec,
	movePinSpec,
	normalizePinSpecs,
	parseFolderSlotKey,
	removeAppFromFolderSpec,
	removePinSpecByKey,
	renameFolderSpec,
	ungroupFolderSpec
} from '../src/modules/dock/dock-folder-ops.ts';

const keyOf = (id) => id.trim().replace(/\.desktop$/i, '').toLowerCase();

test('normalizePinSpecs supports legacy string[] and mixed folders while deduplicating', () => {
	const legacy = normalizePinSpecs(['foot.desktop', 'FOOT.desktop', 'antigravity.desktop'], keyOf);
	assert.deepEqual(legacy, ['foot.desktop', 'antigravity.desktop']);

	const mixed = normalizePinSpecs(
		[
			'foot.desktop',
			{
				type: 'folder',
				id: 'work',
				name: '  Work   Apps ',
				apps: ['slack.desktop', 'SLACK.desktop', 'code.desktop', '']
			},
			{ type: 'folder', id: 'work', name: 'Duplicate ID', apps: ['x.desktop'] },
			{ type: 'folder', id: 'empty', name: '   ', apps: [] },
			42,
			'antigravity.desktop'
		],
		keyOf
	);

	assert.equal(mixed.length, 4);
	assert.deepEqual(mixed[1], {
		type: 'folder',
		id: 'work',
		name: 'Work Apps',
		apps: ['slack.desktop', 'code.desktop']
	});
	assert.deepEqual(mixed[2], {
		type: 'folder',
		id: 'empty',
		name: 'Folder',
		apps: []
	});

	// Statelessness check: apps inside folders are NOT standalone pinned IDs.
	assert.deepEqual(extractStandalonePinIds(mixed), ['foot.desktop', 'antigravity.desktop']);
	assert.equal(parseFolderSlotKey(makeFolderSlotKey('work')), 'work');
	assert.equal(parseFolderSlotKey('foot'), null);
});

test('createFolderFromAppSpec replaces standalone slot in place or appends unpinned app', () => {
	const base = ['foot.desktop', 'antigravity.desktop', 'discord.desktop'];
	const replaced = createFolderFromAppSpec(base, 'dev', 'antigravity.desktop', 'Dev', keyOf);
	assert.deepEqual(replaced.next, [
		'foot.desktop',
		{ type: 'folder', id: 'dev', name: 'Dev', apps: ['antigravity.desktop'] },
		'discord.desktop'
	]);
	assert.deepEqual(extractStandalonePinIds(replaced.next), ['foot.desktop', 'discord.desktop']);

	const appended = createFolderFromAppSpec(base, 'media', 'spotify.desktop', 'Media', keyOf);
	assert.equal(appended.next.length, 4);
	assert.deepEqual(appended.next[3], {
		type: 'folder',
		id: 'media',
		name: 'Media',
		apps: ['spotify.desktop']
	});
});

test('add, remove, rename, reorder, and delete folder operations', () => {
	let specs = createFolderSpec(
		['foot.desktop', 'code.desktop'],
		'work',
		'Work',
		['slack.desktop'],
		keyOf,
		1
	);
	assert.equal(specs.length, 3);

	// Drop standalone code.desktop into Work folder (removeStandalone = true)
	specs = addAppToFolderSpec(specs, 'work', 'code.desktop', true, keyOf);
	assert.deepEqual(specs, [
		'foot.desktop',
		{ type: 'folder', id: 'work', name: 'Work', apps: ['slack.desktop', 'code.desktop'] }
	]);

	// Reorder inside folder
	specs = moveAppInsideFolderSpec(specs, 'work', 'code.desktop', 0, keyOf);
	assert.deepEqual(specs[1].apps, ['code.desktop', 'slack.desktop']);

	// Rename folder
	specs = renameFolderSpec(specs, 'work', 'Productivity');
	assert.equal(specs[1].name, 'Productivity');
	assert.equal(renameFolderSpec(specs, 'work', 'Productivity'), null);

	// Reorder folder slot on dock
	specs = movePinSpec(specs, makeFolderSlotKey('work'), 0, keyOf);
	assert.equal(specs[0].type, 'folder');
	assert.equal(specs[1], 'foot.desktop');

	// Remove app from folder
	specs = removeAppFromFolderSpec(specs, 'work', 'slack', keyOf);
	assert.deepEqual(specs[0].apps, ['code.desktop']);

	// Delete folder
	assert.deepEqual(deleteFolderSpec(specs, 'work'), ['foot.desktop']);
	assert.deepEqual(removePinSpecByKey(specs, makeFolderSlotKey('work'), keyOf), ['foot.desktop']);
});

test('moveAppOutOfFolderSpec, moveAppBetweenFoldersSpec, and ungroupFolderSpec', () => {
	const specs = [
		'foot.desktop',
		{ type: 'folder', id: 'a', name: 'A', apps: ['one.desktop', 'two.desktop', 'foot.desktop'] },
		{ type: 'folder', id: 'b', name: 'B', apps: ['three.desktop'] }
	];

	// Move out places app right after folder
	const movedOut = moveAppOutOfFolderSpec(specs, 'a', 'one', 'one.desktop', keyOf);
	assert.deepEqual(movedOut, [
		'foot.desktop',
		{ type: 'folder', id: 'a', name: 'A', apps: ['two.desktop', 'foot.desktop'] },
		'one.desktop',
		{ type: 'folder', id: 'b', name: 'B', apps: ['three.desktop'] }
	]);

	// Move between folders
	const movedBetween = moveAppBetweenFoldersSpec(specs, 'a', 'b', 'two', 'two.desktop', keyOf);
	assert.deepEqual(movedBetween[1].apps, ['one.desktop', 'foot.desktop']);
	assert.deepEqual(movedBetween[2].apps, ['three.desktop', 'two.desktop']);

	// Ungroup replaces folder in place and skips duplicate foot.desktop already standalone
	const ungrouped = ungroupFolderSpec(specs, 'a', keyOf);
	assert.deepEqual(ungrouped, [
		'foot.desktop',
		'one.desktop',
		'two.desktop',
		{ type: 'folder', id: 'b', name: 'B', apps: ['three.desktop'] }
	]);
});

test('computeFolderGridNextIndex handles 1 item, partial rows, wrapping, Home/End, and unfocused start', () => {
	// Empty grid or unrecognized key
	assert.equal(computeFolderGridNextIndex(0, 0, 3, 'ArrowRight'), null);
	assert.equal(computeFolderGridNextIndex(0, 5, 3, 'Enter'), null);
	assert.equal(computeFolderGridNextIndex(0, 5, 0, 'ArrowDown'), null);

	// Single item
	assert.equal(computeFolderGridNextIndex(0, 1, 3, 'ArrowRight'), 0);
	assert.equal(computeFolderGridNextIndex(0, 1, 3, 'ArrowLeft'), 0);
	assert.equal(computeFolderGridNextIndex(0, 1, 3, 'ArrowDown'), 0);
	assert.equal(computeFolderGridNextIndex(0, 1, 3, 'ArrowUp'), 0);
	assert.equal(computeFolderGridNextIndex(-1, 1, 3, 'ArrowRight'), 0);
	assert.equal(computeFolderGridNextIndex(-1, 1, 3, 'End'), 0);

	// Unfocused start (-1)
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'Home'), 0);
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'ArrowRight'), 0);
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'ArrowDown'), 0);
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'End'), 4);
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'ArrowLeft'), 4);
	assert.equal(computeFolderGridNextIndex(-1, 5, 3, 'ArrowUp'), 4);

	// 5 items in 3 cols: row0 = [0,1,2], row1 = [3,4,_]
	assert.equal(computeFolderGridNextIndex(0, 5, 3, 'ArrowRight'), 1);
	assert.equal(computeFolderGridNextIndex(4, 5, 3, 'ArrowRight'), 0);
	assert.equal(computeFolderGridNextIndex(0, 5, 3, 'ArrowLeft'), 4);
	assert.equal(computeFolderGridNextIndex(0, 5, 3, 'ArrowDown'), 3);
	assert.equal(computeFolderGridNextIndex(1, 5, 3, 'ArrowDown'), 4);
	assert.equal(computeFolderGridNextIndex(2, 5, 3, 'ArrowDown'), 2); // wraps to top of col 2
	assert.equal(computeFolderGridNextIndex(3, 5, 3, 'ArrowDown'), 0);
	assert.equal(computeFolderGridNextIndex(4, 5, 3, 'ArrowDown'), 1);
	assert.equal(computeFolderGridNextIndex(0, 5, 3, 'ArrowUp'), 3);
	assert.equal(computeFolderGridNextIndex(1, 5, 3, 'ArrowUp'), 4);
	assert.equal(computeFolderGridNextIndex(2, 5, 3, 'ArrowUp'), 2); // col 2 only has row 0
	assert.equal(computeFolderGridNextIndex(3, 5, 3, 'ArrowUp'), 0);
	assert.equal(computeFolderGridNextIndex(2, 5, 3, 'Home'), 0);
	assert.equal(computeFolderGridNextIndex(1, 5, 3, 'End'), 4);

	// 10 items in 4 cols: row0=[0,1,2,3], row1=[4,5,6,7], row2=[8,9,_,_]
	assert.equal(computeFolderGridNextIndex(2, 10, 4, 'ArrowUp'), 6);
	assert.equal(computeFolderGridNextIndex(3, 10, 4, 'ArrowUp'), 7);
	assert.equal(computeFolderGridNextIndex(1, 10, 4, 'ArrowUp'), 9);
	assert.equal(computeFolderGridNextIndex(6, 10, 4, 'ArrowDown'), 2);
	assert.equal(computeFolderGridNextIndex(9, 10, 4, 'ArrowDown'), 1);
	assert.equal(computeFolderGridNextIndex(9, 10, 4, 'ArrowRight'), 0);
	assert.equal(computeFolderGridNextIndex(0, 10, 4, 'ArrowLeft'), 9);
});
