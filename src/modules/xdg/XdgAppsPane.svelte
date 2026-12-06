<script lang="ts">
	import { onMount } from 'svelte';
	import type { ModuleContext } from '#host';
	import { apps, paths } from '#sys/desktop';
	import { existsSync, listDirSync, readTextSync, remove, writeTextSync } from '#sys/fs';
	import { MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	interface DefaultAppCategory {
		readonly id: string;
		readonly label: string;
		readonly icon: string;
		readonly primaryMime: string;
		readonly mimes: readonly string[];
	}

	interface CandidateApp {
		readonly id: string;
		readonly name: string;
	}

	interface AutostartEntry {
		readonly filename: string;
		readonly name: string;
		readonly comment: string;
		readonly exec: string;
		readonly enabled: boolean;
		readonly userOwned: boolean;
		readonly sourcePath: string;
	}

	interface UserDirEntry {
		readonly key: string;
		readonly label: string;
		readonly icon: string;
		readonly path: string;
		readonly displayPath: string;
	}

	const DEFAULT_CATEGORIES: readonly DefaultAppCategory[] = [
		{
			id: 'browser',
			label: 'Web Browser',
			icon: 'language',
			primaryMime: 'x-scheme-handler/https',
			mimes: ['x-scheme-handler/https', 'x-scheme-handler/http', 'text/html']
		},
		{
			id: 'files',
			label: 'File Manager',
			icon: 'folder',
			primaryMime: 'inode/directory',
			mimes: ['inode/directory']
		},
		{
			id: 'editor',
			label: 'Text Editor',
			icon: 'description',
			primaryMime: 'text/plain',
			mimes: ['text/plain']
		},
		{
			id: 'images',
			label: 'Image Viewer',
			icon: 'image',
			primaryMime: 'image/png',
			mimes: ['image/png', 'image/jpeg', 'image/webp']
		},
		{
			id: 'video',
			label: 'Video Player',
			icon: 'movie',
			primaryMime: 'video/mp4',
			mimes: ['video/mp4', 'video/x-matroska', 'video/webm']
		},
		{
			id: 'audio',
			label: 'Audio Player',
			icon: 'music_note',
			primaryMime: 'audio/mpeg',
			mimes: ['audio/mpeg', 'audio/flac', 'audio/ogg']
		},
		{
			id: 'pdf',
			label: 'PDF Viewer',
			icon: 'picture_as_pdf',
			primaryMime: 'application/pdf',
			mimes: ['application/pdf']
		},
		{
			id: 'mail',
			label: 'Email Client',
			icon: 'mail',
			primaryMime: 'x-scheme-handler/mailto',
			mimes: ['x-scheme-handler/mailto']
		}
	];

	const USER_DIR_META: ReadonlyArray<{ key: string; label: string; icon: string; fallback: string }> = [
		{ key: 'XDG_DESKTOP_DIR', label: 'Desktop', icon: 'desktop_windows', fallback: 'Desktop' },
		{ key: 'XDG_DOCUMENTS_DIR', label: 'Documents', icon: 'description', fallback: 'Documents' },
		{ key: 'XDG_DOWNLOAD_DIR', label: 'Downloads', icon: 'download', fallback: 'Downloads' },
		{ key: 'XDG_MUSIC_DIR', label: 'Music', icon: 'music_note', fallback: 'Music' },
		{ key: 'XDG_PICTURES_DIR', label: 'Pictures', icon: 'photo_library', fallback: 'Pictures' },
		{ key: 'XDG_VIDEOS_DIR', label: 'Videos', icon: 'video_library', fallback: 'Videos' }
	];

	let defaultApps = $state<
		Record<string, { currentId: string; currentName: string; candidates: CandidateApp[] }>
	>({});
	let userDirs = $state<UserDirEntry[]>([]);
	let autostartEntries = $state<AutostartEntry[]>([]);
	let showAddStartup = $state(false);
	let addQuery = $state('');
	let installedApps = $state<Array<{ id: string; name: string; exec: string; comment: string }>>([]);
	let backupStatus = $state('');

	function readTextFile(path: string): string | null {
		try {
			return readTextSync(path);
		} catch {
			return null;
		}
	}

	function writeTextFile(path: string, content: string): boolean {
		try {
			writeTextSync(path, content, { mkdir: true });
			return true;
		} catch {
			return false;
		}
	}

	function getUserAutostartDir(): string {
		return paths.config('autostart');
	}

	function parseDesktopFile(content: string): Record<string, string> {
		const out: Record<string, string> = {};
		let inEntry = false;
		for (const raw of content.split('\n')) {
			const line = raw.trim();
			if (!line || line.startsWith('#')) continue;
			if (line.startsWith('[')) {
				inEntry = line === '[Desktop Entry]';
				continue;
			}
			if (!inEntry) continue;
			const eq = line.indexOf('=');
			if (eq <= 0) continue;
			const key = line.slice(0, eq).trim();
			const val = line.slice(eq + 1).trim();
			if (!(key in out)) out[key] = val;
		}
		return out;
	}

	function listDesktopFilesInDir(dir: string): string[] {
		try {
			if (!existsSync(dir)) return [];
			return listDirSync(dir)
				.map((e) => e.name)
				.filter((name) => name.endsWith('.desktop'));
		} catch {
			return [];
		}
	}

	function loadUserDirs(): void {
		const home = paths.home();
		const raw = readTextFile(paths.config('user-dirs.dirs')) ?? '';
		const parsed = new Map<string, string>();
		for (const line of raw.split('\n')) {
			const m = line.trim().match(/^(XDG_[A-Z]+_DIR)="(.+)"$/);
			if (m) {
				parsed.set(m[1], m[2].replace(/\$HOME/g, home));
			}
		}
		userDirs = USER_DIR_META.map((meta) => {
			const full = parsed.get(meta.key) ?? `${home}/${meta.fallback}`;
			const displayPath = home && full.startsWith(home) ? `~${full.slice(home.length)}` : full;
			return {
				key: meta.key,
				label: meta.label,
				icon: meta.icon,
				path: full,
				displayPath
			};
		});
	}

	function openFolderPath(path: string): void {
		const uri = `file://${path.split('/').map(encodeURIComponent).join('/')}`;
		void apps.openUri(uri);
	}

	function loadDefaultApps(): void {
		const next: Record<
			string,
			{ currentId: string; currentName: string; candidates: CandidateApp[] }
		> = {};
		for (const cat of DEFAULT_CATEGORIES) {
			try {
				const def = apps.getDefaultForType?.(cat.primaryMime) ?? null;
				const currentId = String(def?.id ?? '');
				const currentName = String(def?.name || 'Not set');
				const rawList = apps.getAllForType?.(cat.primaryMime) ?? [];
				const seen = new Set<string>();
				const candidates: CandidateApp[] = [];
				for (const info of rawList) {
					const id = String(info?.id ?? '');
					const name = String(info?.name ?? '');
					if (!id || !name || seen.has(id)) continue;
					seen.add(id);
					candidates.push({ id, name });
				}
				candidates.sort((a, b) => a.name.localeCompare(b.name));
				next[cat.id] = { currentId, currentName, candidates };
			} catch {
				next[cat.id] = { currentId: '', currentName: 'Unavailable', candidates: [] };
			}
		}
		defaultApps = next;
	}

	function setDefaultAppById(cat: DefaultAppCategory, appId: string): void {
		const entry = defaultApps[cat.id];
		const app = entry?.candidates.find((c) => c.id === appId);
		if (!app) return;
		try {
			for (const mime of cat.mimes) {
				apps.setDefaultForType?.(mime, app.id);
			}
			loadDefaultApps();
		} catch (err) {
			console.error(`[xdg] Failed to set default for ${cat.id}:`, err);
		}
	}

	function loadAutostart(): void {
		const userDir = getUserAutostartDir();
		const merged = new Map<string, AutostartEntry>();

		const scanDir = (dir: string, userOwned: boolean) => {
			for (const filename of listDesktopFilesInDir(dir)) {
				const fullPath = `${dir}/${filename}`;
				const text = readTextFile(fullPath);
				if (!text) continue;
				const kv = parseDesktopFile(text);
				if (kv['NoDisplay'] === 'true' && !userOwned) continue;
				const hidden = kv['Hidden'] === 'true' || kv['X-GNOME-Autostart-enabled'] === 'false';
				const name = kv['Name'] || filename.replace(/\.desktop$/, '');
				merged.set(filename, {
					filename,
					name,
					comment: kv['Comment'] || '',
					exec: kv['Exec'] || '',
					enabled: !hidden,
					userOwned,
					sourcePath: fullPath
				});
			}
		};

		scanDir('/etc/xdg/autostart', false);
		if (userDir) scanDir(userDir, true);

		autostartEntries = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	function toggleAutostart(entry: AutostartEntry, nextEnabled: boolean): void {
		const userDir = getUserAutostartDir();
		const targetPath = `${userDir}/${entry.filename}`;
		let text = readTextFile(targetPath) ?? readTextFile(entry.sourcePath);
		if (!text) {
			text = `[Desktop Entry]\nType=Application\nName=${entry.name}\nExec=${entry.exec}\n`;
		}
		const lines = text.split('\n').filter((l) => {
			const t = l.trim();
			return !t.startsWith('Hidden=') && !t.startsWith('X-GNOME-Autostart-enabled=');
		});
		const desktopEntryIdx = lines.findIndex((l) => l.trim() === '[Desktop Entry]');
		let insertAt = lines.length;
		if (desktopEntryIdx !== -1) {
			const nextSection = lines.findIndex((l, i) => i > desktopEntryIdx && l.trim().startsWith('['));
			insertAt = nextSection === -1 ? lines.length : nextSection;
		}
		lines.splice(
			insertAt,
			0,
			`Hidden=${nextEnabled ? 'false' : 'true'}`,
			`X-GNOME-Autostart-enabled=${nextEnabled ? 'true' : 'false'}`
		);
		writeTextFile(targetPath, `${lines.join('\n').trim()}\n`);
		loadAutostart();
	}

	async function removeUserAutostart(entry: AutostartEntry): Promise<void> {
		const userDir = getUserAutostartDir();
		try {
			await remove(`${userDir}/${entry.filename}`);
		} catch {
			// ignore
		}
		loadAutostart();
	}

	function loadInstalledApps(): void {
		try {
			const all = apps.list();
			const out: Array<{ id: string; name: string; exec: string; comment: string }> = [];
			const seen = new Set<string>();
			for (const info of all) {
				const id = info.id;
				const name = info.name;
				const exec = info.executable ?? '';
				if (!id || !name || !exec || seen.has(id)) continue;
				seen.add(id);
				out.push({
					id,
					name,
					exec,
					comment: info.description
				});
			}
			out.sort((a, b) => a.name.localeCompare(b.name));
			installedApps = out;
		} catch {
			installedApps = [];
		}
	}

	function addStartupApp(app: { id: string; name: string; exec: string; comment: string }): void {
		const userDir = getUserAutostartDir();
		const filename = app.id.endsWith('.desktop') ? app.id : `${app.id}.desktop`;
		const content = [
			'[Desktop Entry]',
			'Type=Application',
			`Name=${app.name}`,
			app.comment ? `Comment=${app.comment}` : '',
			`Exec=${app.exec}`,
			'Hidden=false',
			'X-GNOME-Autostart-enabled=true'
		]
			.filter(Boolean)
			.join('\n');
		writeTextFile(`${userDir}/${filename}`, `${content}\n`);
		showAddStartup = false;
		addQuery = '';
		loadAutostart();
	}

	function exportShellBackup(): void {
		const src = paths.config('shell', 'settings.json');
		const text = readTextFile(src);
		if (!text) {
			backupStatus = 'Could not read ~/.config/shell/settings.json';
			return;
		}
		const stamp = new Date().toISOString().slice(0, 10);
		const dest = `${paths.home()}/sauce-settings-backup-${stamp}.json`;
		if (writeTextFile(dest, text)) {
			backupStatus = `Saved backup to ~/sauce-settings-backup-${stamp}.json`;
			ctx?.emit('toast', {
				kind: 'feedback',
				level: 'success',
				icon: 'backup',
				title: 'Settings Exported',
				body: `~/sauce-settings-backup-${stamp}.json`,
				durationMs: 3200
			});
		} else {
			backupStatus = 'Failed to write backup file.';
		}
	}

	function openConfigFolder(): void {
		const cfgDir = paths.config('shell');
		if (cfgDir) openFolderPath(cfgDir);
	}

	const filteredInstalledApps = $derived.by(() => {
		const q = addQuery.trim().toLowerCase();
		const existing = new Set(autostartEntries.map((e) => e.filename));
		return installedApps
			.filter((a) => {
				const fname = a.id.endsWith('.desktop') ? a.id : `${a.id}.desktop`;
				return !existing.has(fname);
			})
			.filter((a) => !q || `${a.name} ${a.id} ${a.comment}`.toLowerCase().includes(q))
			.slice(0, 14);
	});

	onMount(() => {
		loadDefaultApps();
		loadUserDirs();
		loadAutostart();
	});
</script>

<box orientation="vertical" spacing={18}>
	<!-- Default Applications (Libadwaita PreferencesGroup + ComboRow) -->
	<adw-preferencesgroup title="Default Applications" description="Choose system-wide XDG MIME handlers">
		{#each DEFAULT_CATEGORIES as cat (cat.id)}
			{@const entry = defaultApps[cat.id]}
			{@const candidates = entry?.candidates ?? []}
			{@const items = candidates.length > 0 ? candidates.map((c) => c.name) : [entry?.currentName || 'Not set']}
			{@const selectedIdx = Math.max(0, candidates.findIndex((c) => c.id === entry?.currentId))}
			<adw-comborow
				title={cat.label}
				subtitle={cat.primaryMime}
				enable-search={items.length > 6}
				sensitive={candidates.length > 0}
				{items}
				selected-index={selectedIdx}
				onchange={(idx: number) => {
					const picked = candidates[idx];
					if (picked && picked.id !== entry?.currentId) {
						setDefaultAppById(cat, picked.id);
					}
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
					<MatIcon name={cat.icon} size={17} center />
				</box>
			</adw-comborow>
		{/each}
	</adw-preferencesgroup>

	<!-- XDG User Directories -->
	{#if userDirs.length > 0}
		<adw-preferencesgroup title="XDG User Directories" description="Standard personal folders from user-dirs.dirs">
			{#each userDirs as dir (dir.key)}
				<adw-actionrow
					title={dir.label}
					subtitle={dir.displayPath}
					activatable
					onactivated={() => openFolderPath(dir.path)}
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
						<MatIcon name={dir.icon} size={17} center />
					</box>
					<button
						type="suffix"
						class="m3-seg-btn"
						hexpand={false}
						valign="center"
						focusable
						aria-label={`Open ${dir.label} folder`}
						onclick={() => openFolderPath(dir.path)}
					>
						<label label="Open" />
					</button>
				</adw-actionrow>
			{/each}
		</adw-preferencesgroup>
	{/if}

	<!-- Startup Applications -->
	<box orientation="vertical" spacing={10} hexpand>
		<revealer
			reveal-child={showAddStartup}
			transition-type="slide-down"
			transition-duration={scaleDuration(180)}
		>
			<box class="kb-studio-card" orientation="vertical" spacing={8} hexpand>
				<box spacing={8} valign="center" hexpand>
					<MatIcon name="rocket_launch" size={15} class="shell-primary-icon" />
					<label label="ADD LOGIN APPLICATION" xalign={0} class="kb-section-title" hexpand />
				</box>
				<searchentry
					class="m3-entry"
					hexpand
					placeholder-text="Search installed apps…"
					text={addQuery}
					aria-label="Search installed apps"
					onsearch-changed={(w: any) => {
						const t = String(w?.get_text?.() ?? '');
						if (t !== addQuery) addQuery = t;
					}}
				/>
				<box orientation="vertical" spacing={4} hexpand>
					{#if filteredInstalledApps.length === 0}
						<label label="No matching applications" class="m3-pref-desc" xalign={0} />
					{:else}
						{#each filteredInstalledApps as app (app.id)}
							<centerbox hexpand>
								<box type="start" orientation="vertical" spacing={1}>
									<label label={app.name} xalign={0} class="m3-pref-title" ellipsize="end" />
									{#if app.comment}
										<label label={app.comment} xalign={0} class="m3-pref-desc" ellipsize="end" />
									{/if}
								</box>
								<button
									type="end"
									class="m3-seg-btn"
									focusable
									onclick={() => addStartupApp(app)}
								>
									<box spacing={4} valign="center">
										<MatIcon name="add" size={14} />
										<label label="Add" />
									</box>
								</button>
							</centerbox>
						{/each}
					{/if}
				</box>
			</box>
		</revealer>

		<adw-preferencesgroup
			title={`Startup Applications (${autostartEntries.length})`}
			description="Apps launched automatically on login"
		>
			<button
				type="header-suffix"
				class="m3-seg-btn active"
				valign="center"
				focusable
				onclick={() => {
					showAddStartup = !showAddStartup;
					if (showAddStartup && installedApps.length === 0) loadInstalledApps();
				}}
			>
				<box spacing={5} valign="center">
					<MatIcon name={showAddStartup ? 'close' : 'add'} size={14} />
					<label label={showAddStartup ? 'Close Picker' : 'Add Startup App'} />
				</box>
			</button>

		{#if autostartEntries.length === 0}
			<adw-statuspage
				class="compact"
				icon-name="system-run-symbolic"
				title="No Startup Apps"
				description="Add an application above to launch it automatically on login."
			/>
		{:else}
			{#each autostartEntries as entry (entry.filename)}
				<adw-switchrow
					title={entry.name}
					subtitle={entry.comment || entry.exec || entry.filename}
					active={entry.enabled}
					onchange={(next: boolean) => {
						if (next !== entry.enabled) toggleAutostart(entry, Boolean(next));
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
						<MatIcon name="rocket_launch" size={17} center />
					</box>
					{#if !entry.userOwned}
						<label type="suffix" label="system" class="m3-source-pill" valign="center" />
					{:else}
						<button
							type="suffix"
							class="shell-icon-btn sm"
							valign="center"
							focusable
							aria-label={`Remove ${entry.name} from startup`}
							tooltip="Remove from ~/.config/autostart"
							onclick={() => void removeUserAutostart(entry)}
						>
							<MatIcon name="delete" size={15} />
						</button>
					{/if}
				</adw-switchrow>
			{/each}
		{/if}
		</adw-preferencesgroup>
	</box>

	<!-- Configuration & Backup -->
	<adw-preferencesgroup title="Configuration & Backup" description="Shell settings snapshot and directory">
		<adw-actionrow
			title="Export Shell Settings"
			subtitle={backupStatus || 'Save a dated snapshot of ~/.config/shell/settings.json to your home folder'}
			activatable
			onactivated={exportShellBackup}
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
				<MatIcon name="backup" size={17} center />
			</box>
			<button
				type="suffix"
				class="shell-btn-primary"
				hexpand={false}
				valign="center"
				focusable
				onclick={exportShellBackup}
			>
				<label label="Export" />
			</button>
		</adw-actionrow>
		<adw-actionrow
			title="Open Shell Config Directory"
			subtitle="Browse ~/.config/shell in your file manager"
			activatable
			onactivated={openConfigFolder}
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
				<MatIcon name="folder_open" size={17} center />
			</box>
			<button
				type="suffix"
				class="m3-seg-btn"
				hexpand={false}
				valign="center"
				focusable
				onclick={openConfigFolder}
			>
				<label label="Open Folder" />
			</button>
		</adw-actionrow>
	</adw-preferencesgroup>
</box>
