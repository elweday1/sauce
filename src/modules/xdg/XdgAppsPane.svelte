<script lang="ts">
	import { onMount } from 'svelte';
	import type { ModuleContext } from '#host';
	import { apps, env, paths } from '#sys/desktop';
	import { existsSync, listDirSync, readTextSync, remove, writeTextSync } from '#sys/fs';
	import { MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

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

	interface InstalledAppEntry {
		readonly id: string;
		readonly name: string;
		readonly exec: string;
		readonly comment: string;
		readonly icon: string;
		readonly terminal: boolean;
	}

	interface AutostartEntry {
		readonly filename: string;
		readonly name: string;
		readonly comment: string;
		readonly exec: string;
		readonly enabled: boolean;
		readonly userOwned: boolean;
		readonly hasSystemEntry: boolean;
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
	let installedApps = $state<InstalledAppEntry[]>([]);
	let backupStatus = $state('');
	let status = $state<PaneStatus | null>(null);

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

	function findSourceDesktopFile(filename: string): string | null {
		const dataDirs = [
			paths.data('applications'),
			paths.data('flatpak', 'exports', 'share', 'applications'),
			...String(env.get('XDG_DATA_DIRS') ?? '/usr/local/share:/usr/share:/var/lib/flatpak/exports/share')
				.split(':')
				.map((d) => d.trim())
				.filter(Boolean)
				.map((d) => `${d.replace(/\/+$/, '')}/applications`)
		];
		const seen = new Set<string>();
		for (const dir of dataDirs) {
			if (!dir || seen.has(dir)) continue;
			seen.add(dir);
			const candidate = `${dir}/${filename}`;
			if (existsSync(candidate)) {
				return readTextFile(candidate);
			}
		}
		return null;
	}

	function injectAutostartFlags(desktopContent: string, enabled: boolean): string {
		const lines = desktopContent.split('\n').filter((l) => {
			const t = l.trim();
			return !/^(Hidden|NoDisplay|X-GNOME-Autostart-enabled)\s*=/.test(t);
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
			`Hidden=${enabled ? 'false' : 'true'}`,
			`X-GNOME-Autostart-enabled=${enabled ? 'true' : 'false'}`
		);
		return `${lines.join('\n').trim()}\n`;
	}

	function loadUserDirs(): void {
		const home = paths.home();
		const raw = readTextFile(paths.config('user-dirs.dirs')) ?? '';
		const parsed = new Map<string, string>();
		for (const line of raw.split('\n')) {
			const m = line.trim().match(/^(XDG_[A-Z]+_DIR)="(.+)"$/);
			if (m) {
				parsed.set(m[1], m[2].replace(/\$\{?HOME\}?/g, home));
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

	async function openFolderPath(path: string, label = path): Promise<void> {
		if (!existsSync(path)) {
			status = {
				tone: 'warn',
				text: `${label} folder does not exist`,
				detail: path
			};
			return;
		}
		const uri = `file://${path.split('/').map(encodeURIComponent).join('/')}`;
		const ok = await apps.openUri(uri);
		if (!ok) {
			status = {
				tone: 'danger',
				text: `Could not open ${label}`,
				detail: 'Verify that a default File Manager is selected under Default Applications.'
			};
		}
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

	function getDisplayCandidates(
		entry: { currentId: string; currentName: string; candidates: CandidateApp[] } | undefined
	): CandidateApp[] {
		const candidates = entry?.candidates ?? [];
		if (candidates.length === 0) return [];
		if (!entry?.currentId) {
			return [{ id: '', name: 'Not set' }, ...candidates];
		}
		if (!candidates.some((c) => c.id === entry.currentId)) {
			return [{ id: entry.currentId, name: entry.currentName || entry.currentId }, ...candidates];
		}
		return candidates;
	}

	function setDefaultAppById(
		cat: DefaultAppCategory,
		appId: string,
		comboWidget?: { set_selected?: (i: number) => void },
		prevIdx = 0
	): void {
		const entry = defaultApps[cat.id];
		const app = entry?.candidates.find((c) => c.id === appId);
		if (!app) return;
		try {
			let primaryOk = false;
			let okCount = 0;
			for (const mime of cat.mimes) {
				const ok = apps.setDefaultForType?.(mime, app.id) ?? false;
				if (ok) okCount++;
				if (mime === cat.primaryMime) primaryOk = ok;
			}
			loadDefaultApps();
			if (!primaryOk || okCount === 0) {
				comboWidget?.set_selected?.(prevIdx);
				status = {
					tone: 'danger',
					text: `Could not set ${app.name} as default ${cat.label}`,
					detail: 'Failed writing XDG MIME association in ~/.config/mimeapps.list.'
				};
				return;
			}
			status = {
				tone: 'success',
				text: `Default ${cat.label} set to ${app.name}`,
				...(okCount < cat.mimes.length
					? { detail: `Updated ${okCount} of ${cat.mimes.length} MIME types.` }
					: {})
			};
		} catch (err) {
			comboWidget?.set_selected?.(prevIdx);
			status = {
				tone: 'danger',
				text: `Failed to set default ${cat.label}`,
				detail: err instanceof Error ? err.message : String(err)
			};
		}
	}

	function loadAutostart(): void {
		const userDir = getUserAutostartDir();
		const systemFiles = new Set(listDesktopFilesInDir('/etc/xdg/autostart'));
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
					hasSystemEntry: systemFiles.has(filename),
					sourcePath: fullPath
				});
			}
		};

		scanDir('/etc/xdg/autostart', false);
		if (userDir) scanDir(userDir, true);

		autostartEntries = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	function toggleAutostart(
		entry: AutostartEntry,
		nextEnabled: boolean,
		switchWidget?: { set_active?: (v: boolean) => void }
	): void {
		const userDir = getUserAutostartDir();
		const targetPath = `${userDir}/${entry.filename}`;
		const raw =
			readTextFile(targetPath) ??
			readTextFile(entry.sourcePath) ??
			`[Desktop Entry]\nType=Application\nName=${entry.name}\nExec=${entry.exec}\n`;
		const nextText = injectAutostartFlags(raw, nextEnabled);
		if (!writeTextFile(targetPath, nextText)) {
			switchWidget?.set_active?.(entry.enabled);
			status = {
				tone: 'danger',
				text: `Could not update startup entry "${entry.name}"`,
				detail: `Failed writing ${targetPath}`
			};
			loadAutostart();
			return;
		}
		loadAutostart();
		status = {
			tone: 'success',
			text: `${nextEnabled ? 'Enabled' : 'Disabled'} ${entry.name} at login`
		};
	}

	async function removeUserAutostart(entry: AutostartEntry): Promise<void> {
		const userDir = getUserAutostartDir();
		const targetPath = `${userDir}/${entry.filename}`;
		try {
			await remove(targetPath);
			loadAutostart();
			status = {
				tone: 'success',
				text: entry.hasSystemEntry
					? `Reset "${entry.name}" to system autostart default`
					: `Removed "${entry.name}" from login startup`
			};
		} catch (err) {
			status = {
				tone: 'danger',
				text: `Could not remove "${entry.name}"`,
				detail: err instanceof Error ? err.message : String(err)
			};
			loadAutostart();
		}
	}

	function loadInstalledApps(): void {
		try {
			const all = apps.list();
			const out: InstalledAppEntry[] = [];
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
					comment: info.description,
					icon: info.icon ?? '',
					terminal: Boolean(info.terminal)
				});
			}
			out.sort((a, b) => a.name.localeCompare(b.name));
			installedApps = out;
		} catch {
			installedApps = [];
		}
	}

	function addStartupApp(app: InstalledAppEntry): void {
		const userDir = getUserAutostartDir();
		const filename = app.id.endsWith('.desktop') ? app.id : `${app.id}.desktop`;
		const sourceDesktop = findSourceDesktopFile(filename);
		const content = sourceDesktop
			? injectAutostartFlags(sourceDesktop, true)
			: `${[
					'[Desktop Entry]',
					'Type=Application',
					`Name=${app.name}`,
					app.comment ? `Comment=${app.comment}` : '',
					app.icon ? `Icon=${app.icon}` : '',
					`Exec=${app.exec}`,
					`Terminal=${app.terminal ? 'true' : 'false'}`,
					'Hidden=false',
					'X-GNOME-Autostart-enabled=true'
				]
					.filter(Boolean)
					.join('\n')}\n`;

		const targetPath = `${userDir}/${filename}`;
		if (!writeTextFile(targetPath, content)) {
			status = {
				tone: 'danger',
				text: `Could not add "${app.name}" to startup`,
				detail: `Failed writing ${targetPath}`
			};
			return;
		}
		showAddStartup = false;
		addQuery = '';
		loadAutostart();
		status = {
			tone: 'success',
			text: `Added "${app.name}" to login startup`
		};
	}

	function exportShellBackup(): void {
		const src = paths.config('shell', 'settings.json');
		if (!existsSync(src)) {
			backupStatus = 'No ~/.config/shell/settings.json found yet';
			status = {
				tone: 'warn',
				text: 'No saved shell settings file found yet',
				detail: 'Modify a shell setting first to generate ~/.config/shell/settings.json.'
			};
			return;
		}
		const text = readTextFile(src);
		if (!text) {
			backupStatus = 'Could not read ~/.config/shell/settings.json';
			status = {
				tone: 'danger',
				text: 'Could not read ~/.config/shell/settings.json'
			};
			return;
		}
		const stamp = new Date().toISOString().slice(0, 10);
		const dest = `${paths.home()}/sauce-settings-backup-${stamp}.json`;
		if (writeTextFile(dest, text)) {
			backupStatus = `Saved backup to ~/sauce-settings-backup-${stamp}.json`;
			status = {
				tone: 'success',
				text: `Exported backup to ~/sauce-settings-backup-${stamp}.json`
			};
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
			status = {
				tone: 'danger',
				text: 'Failed to export settings backup',
				detail: `Could not write ${dest}`
			};
			ctx?.emit('toast', {
				kind: 'feedback',
				level: 'error',
				icon: 'error',
				title: 'Backup Export Failed',
				body: `Could not write ~/sauce-settings-backup-${stamp}.json`,
				durationMs: 3200
			});
		}
	}

	function openConfigFolder(): void {
		const cfgDir = paths.config('shell');
		if (cfgDir) void openFolderPath(cfgDir, 'Shell Config');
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
			.slice(0, 24);
	});

	onMount(() => {
		loadDefaultApps();
		loadUserDirs();
		loadAutostart();
		const unwatch = apps.watchInstalled(() => {
			loadDefaultApps();
			if (installedApps.length > 0 || showAddStartup) {
				loadInstalledApps();
			}
		});
		return () => unwatch();
	});
</script>

<box orientation="vertical" spacing={18}>
	<StatusBanner {status} ondismiss={() => (status = null)} />

	<!-- Default Applications (Libadwaita PreferencesGroup + ComboRow) -->
	<adw-preferencesgroup title="Default Applications" description="Choose system-wide XDG MIME handlers">
		{#each DEFAULT_CATEGORIES as cat (cat.id)}
			{@const entry = defaultApps[cat.id]}
			{@const displayCandidates = getDisplayCandidates(entry)}
			{@const items =
				displayCandidates.length > 0
					? displayCandidates.map((c) => c.name)
					: [entry?.currentName || 'No handler installed']}
			{@const selectedIdx = Math.max(
				0,
				displayCandidates.findIndex((c) => c.id === entry?.currentId)
			)}
			<adw-comborow
				title={cat.label}
				subtitle={displayCandidates.length > 0
					? cat.primaryMime
					: `${cat.primaryMime} · No handler installed`}
				enable-search={items.length > 6}
				sensitive={(entry?.candidates?.length ?? 0) > 0}
				{items}
				selected-index={selectedIdx}
				onchange={(idx: number, w: any) => {
					const picked = displayCandidates[idx];
					if (picked && picked.id && picked.id !== entry?.currentId) {
						setDefaultAppById(cat, picked.id, w, selectedIdx);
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
					onactivated={() => void openFolderPath(dir.path, dir.label)}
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
						class="shell-btn"
						hexpand={false}
						valign="center"
						focusable
						aria-label={`Open ${dir.label} folder`}
						onclick={() => void openFolderPath(dir.path, dir.label)}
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
			<box class="kb-studio-card" orientation="vertical" spacing={10} hexpand>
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
				{#if filteredInstalledApps.length === 0}
					<label label="No matching applications" class="m3-pref-desc" xalign={0} />
				{:else}
					<scrolledwindow
						hscrollbar-policy="never"
						vscrollbar-policy="automatic"
						max-content-height={260}
						propagate-natural-height={true}
					>
						<box orientation="vertical" spacing={6} hexpand>
							{#each filteredInstalledApps as app (app.id)}
								<box spacing={10} valign="center" hexpand>
									<box orientation="vertical" spacing={1} hexpand>
										<label label={app.name} xalign={0} class="m3-pref-title" ellipsize="end" />
										{#if app.comment}
											<label label={app.comment} xalign={0} class="m3-pref-desc" ellipsize="end" />
										{/if}
									</box>
									<button
										class="shell-btn"
										hexpand={false}
										valign="center"
										focusable
										aria-label={`Add ${app.name} to startup`}
										onclick={() => addStartupApp(app)}
									>
										<box spacing={4} valign="center">
											<MatIcon name="add" size={14} />
											<label label="Add" />
										</box>
									</button>
								</box>
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			</box>
		</revealer>

		<adw-preferencesgroup
			title={`Startup Applications (${autostartEntries.length})`}
			description="Apps launched automatically on login"
		>
			<button
				type="header-suffix"
				class={showAddStartup ? 'shell-btn' : 'shell-btn primary'}
				valign="center"
				focusable
				aria-label={showAddStartup ? 'Close startup app picker' : 'Add startup app'}
				onclick={() => {
					showAddStartup = !showAddStartup;
					if (showAddStartup) loadInstalledApps();
					else addQuery = '';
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
						onchange={(next: boolean, w: any) => {
							if (next !== entry.enabled) toggleAutostart(entry, Boolean(next), w);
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
								aria-label={entry.hasSystemEntry
									? `Reset ${entry.name} to system default`
									: `Remove ${entry.name} from startup`}
								tooltip={entry.hasSystemEntry
									? 'Remove user override (revert to system default)'
									: 'Remove from ~/.config/autostart'}
								onclick={() => void removeUserAutostart(entry)}
							>
								<MatIcon name={entry.hasSystemEntry ? 'restart_alt' : 'delete'} size={15} />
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
				class="shell-btn primary"
				hexpand={false}
				valign="center"
				focusable
				aria-label="Export shell settings backup"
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
				class="shell-btn"
				hexpand={false}
				valign="center"
				focusable
				aria-label="Open shell config directory"
				onclick={openConfigFolder}
			>
				<label label="Open Folder" />
			</button>
		</adw-actionrow>
	</adw-preferencesgroup>
</box>
