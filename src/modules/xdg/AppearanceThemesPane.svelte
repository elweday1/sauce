<script lang="ts">
	/**
	 * Compositor-Agnostic Icons & Cursors Settings (`src/modules/xdg/AppearanceThemesPane.svelte`).
	 *
	 * Reads/writes GTK `org.gnome.desktop.interface` AND bridges cursor theme/size to whichever
	 * compositor is active via the generic `compositor:cursor` / `compositor:set-cursor` bus topics.
	 */
	import { onMount } from 'svelte';
	import type { ModuleContext } from '#host';
	import { paths, settings } from '#sys/desktop';
	import { exists, listDir, readText } from '#sys/fs';
	import { createRetainedValue, MatIcon, type SelectBoxOption } from '#ui';

	interface CompositorCursorState {
		backend: string;
		writable: boolean;
		theme: string;
		size: number;
		hideWhenTyping: boolean;
	}

	const CURSOR_SIZES: readonly SelectBoxOption[] = [
		{ value: '18', label: '18 px (Small)' },
		{ value: '24', label: '24 px (Standard)' },
		{ value: '32', label: '32 px (Medium)' },
		{ value: '44', label: '44 px (Large)' },
		{ value: '48', label: '48 px (Extra Large)' }
	];

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const cursorStore = $derived(
		createRetainedValue<CompositorCursorState>(ctx ?? null, 'compositor:cursor', {
			backend: 'gsettings',
			writable: true,
			theme: '',
			size: 24,
			hideWhenTyping: false
		})
	);

	let iconThemes = $state<SelectBoxOption[]>([]);
	let cursorThemes = $state<SelectBoxOption[]>([]);
	let activeIconTheme = $state('');
	let gsettingsCursorTheme = $state('');
	let gsettingsCursorSize = $state('24');

	const activeCursorTheme = $derived(cursorStore.value.theme || gsettingsCursorTheme);
	const activeCursorSize = $derived(
		cursorStore.value.size > 0 ? String(cursorStore.value.size) : gsettingsCursorSize
	);
	const cursorSizeOptions = $derived.by(() => {
		if (!activeCursorSize || CURSOR_SIZES.some((s) => s.value === activeCursorSize)) {
			return CURSOR_SIZES;
		}
		return [...CURSOR_SIZES, { value: activeCursorSize, label: `${activeCursorSize} px (Custom)` }];
	});

	$effect(() => {
		const store = cursorStore;
		return () => store.dispose();
	});

	async function readTextFile(path: string): Promise<string | null> {
		try {
			return await readText(path);
		} catch {
			return null;
		}
	}

	async function listSubdirs(dirPath: string): Promise<string[]> {
		try {
			return (await listDir(dirPath))
				.filter((e) => e.kind === 'directory')
				.map((e) => e.name);
		} catch {
			return [];
		}
	}

	async function loadThemes(isCancelled: () => boolean): Promise<void> {
		const home = paths.home();
		const searchDirs = [
			...(home ? [`${home}/.local/share/icons`, `${home}/.icons`] : []),
			'/usr/local/share/icons',
			'/usr/share/icons'
		];
		const seenIcons = new Set<string>();
		const seenCursors = new Set<string>();
		const iconsOut: SelectBoxOption[] = [];
		const cursorsOut: SelectBoxOption[] = [];

		for (const rootDir of searchDirs) {
			if (isCancelled()) return;
			const subdirs = await listSubdirs(rootDir);
			await Promise.all(
				subdirs.map(async (name) => {
					if (name === 'hicolor' || name === 'default' || name === 'locolor') return;
					const themePath = `${rootDir}/${name}`;
					const [hasCursors, indexTxt] = await Promise.all([
						exists(`${themePath}/cursors`),
						readTextFile(`${themePath}/index.theme`)
					]);
					if (isCancelled()) return;
					if (hasCursors && !seenCursors.has(name)) {
						seenCursors.add(name);
						cursorsOut.push({ value: name, label: name });
					}
					if (indexTxt && indexTxt.includes('Directories=') && !seenIcons.has(name)) {
						seenIcons.add(name);
						const m = indexTxt.match(/^Name=(.+)$/m);
						iconsOut.push({ value: name, label: (m?.[1] ?? name).trim() });
					}
				})
			);
		}
		if (isCancelled()) return;

		iconsOut.sort((a, b) => a.label.localeCompare(b.label));
		cursorsOut.sort((a, b) => a.label.localeCompare(b.label));
		iconThemes = iconsOut;
		cursorThemes = cursorsOut;

		const ifaceIcon = settings.get<string>('org.gnome.desktop.interface', 'icon-theme');
		if (ifaceIcon !== undefined) activeIconTheme = String(ifaceIcon);
		const ifaceCursor = settings.get<string>('org.gnome.desktop.interface', 'cursor-theme');
		if (ifaceCursor !== undefined) gsettingsCursorTheme = String(ifaceCursor);
		const ifaceCursorSize = settings.get<number>('org.gnome.desktop.interface', 'cursor-size');
		if (ifaceCursorSize !== undefined) gsettingsCursorSize = String(ifaceCursorSize);
	}

	function setIconTheme(next: string): void {
		if (!next) return;
		activeIconTheme = next;
		settings.set('org.gnome.desktop.interface', 'icon-theme', next);
	}

	function setCursorTheme(next: string): void {
		if (!next) return;
		gsettingsCursorTheme = next;
		ctx?.emit('compositor:set-cursor', { theme: next });
		settings.set('org.gnome.desktop.interface', 'cursor-theme', next);
	}

	function setCursorSize(next: string): void {
		const px = Number.parseInt(next, 10);
		if (!Number.isFinite(px)) return;
		gsettingsCursorSize = String(px);
		ctx?.emit('compositor:set-cursor', { size: px });
		settings.set('org.gnome.desktop.interface', 'cursor-size', px);
	}

	onMount(() => {
		let cancelled = false;
		void loadThemes(() => cancelled);
		return () => {
			cancelled = true;
		};
	});
</script>

{#if iconThemes.length > 0 || cursorThemes.length > 0}
	<adw-preferencesgroup
		title="Icons & Cursors"
		description={`System icon pack and pointer theme (synced to GTK & ${cursorStore.value.backend})`}
	>
		<adw-comborow
			title="Icon Theme"
			subtitle="System XDG icon pack for apps, panels, and folders"
			enable-search={iconThemes.length > 6}
			sensitive={iconThemes.length > 0}
			items={iconThemes.length > 0 ? iconThemes.map((t) => t.label) : ['Default']}
			selected-index={Math.max(0, iconThemes.findIndex((t) => t.value === activeIconTheme))}
			onchange={(idx: number) => {
				const picked = iconThemes[idx];
				if (picked && picked.value !== activeIconTheme) setIconTheme(picked.value);
			}}
		>
			<box
				type="prefix"
				class="m3-pref-icon-well"
				hexpand={false}
				vexpand={false}
				width-request={34}
				height-request={34}
				valign="center"
				halign="center"
			>
				<MatIcon name="apps" size={17} center />
			</box>
		</adw-comborow>

		<adw-comborow
			title="Cursor Theme"
			subtitle="Pointer theme across compositor, GTK, and Wayland apps"
			enable-search={cursorThemes.length > 6}
			sensitive={cursorThemes.length > 0}
			items={cursorThemes.length > 0 ? cursorThemes.map((t) => t.label) : ['Default']}
			selected-index={Math.max(0, cursorThemes.findIndex((t) => t.value === activeCursorTheme))}
			onchange={(idx: number) => {
				const picked = cursorThemes[idx];
				if (picked && picked.value !== activeCursorTheme) setCursorTheme(picked.value);
			}}
		>
			<box
				type="prefix"
				class="m3-pref-icon-well"
				hexpand={false}
				vexpand={false}
				width-request={34}
				height-request={34}
				valign="center"
				halign="center"
			>
				<MatIcon name="arrow_selector_tool" size={17} center />
			</box>
		</adw-comborow>

		<adw-comborow
			title="Cursor Size"
			subtitle="Pointer size in logical pixels"
			items={cursorSizeOptions.map((s) => s.label)}
			selected-index={Math.max(0, cursorSizeOptions.findIndex((s) => s.value === activeCursorSize))}
			onchange={(idx: number) => {
				const picked = cursorSizeOptions[idx];
				if (picked && picked.value !== activeCursorSize) setCursorSize(picked.value);
			}}
		>
			<box
				type="prefix"
				class="m3-pref-icon-well"
				hexpand={false}
				vexpand={false}
				width-request={34}
				height-request={34}
				valign="center"
				halign="center"
			>
				<MatIcon name="open_in_full" size={17} center />
			</box>
		</adw-comborow>
	</adw-preferencesgroup>
{/if}
