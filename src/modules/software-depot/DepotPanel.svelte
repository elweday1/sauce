<script lang="ts">
	import { scaleDuration } from '#ui/motion';
	import { MatIcon, PopoverHeader, SegmentedControl } from '#ui';
	import { depotEngine, type DepotSource } from './depot-engine.svelte.ts';

	type DepotTab = 'updates' | 'discover' | 'log';

	let activeTab = $state<DepotTab>('updates');
	let sourceFilter = $state<'all' | DepotSource>('all');
	let searchQuery = $state('');

	const filteredUpdates = $derived.by(() => {
		if (sourceFilter === 'all') return depotEngine.updates;
		return depotEngine.updates.filter((u) => u.source === sourceFilter);
	});

	const tabOptions = $derived([
		{ id: 'updates' as const, label: `Updates (${depotEngine.totalCount})` },
		{ id: 'discover' as const, label: 'Discover' },
		{ id: 'log' as const, label: `Log (${depotEngine.logs.length})` }
	]);

	const subtitle = $derived.by(() => {
		if (depotEngine.busy) return depotEngine.busyLabel || 'Working…';
		if (depotEngine.checking) return 'Checking DNF, Flatpak & firmware…';
		if (depotEngine.lastCheckedMs === null) return 'Not checked yet';
		if (depotEngine.totalCount === 0) return 'Everything is up to date';
		return `${depotEngine.totalCount} update${depotEngine.totalCount === 1 ? '' : 's'} available`;
	});

	function sourceIcon(source: DepotSource): string {
		if (source === 'flatpak') return 'deployed_code';
		if (source === 'firmware') return 'memory';
		return 'inventory_2';
	}

	function sourceLabel(source: DepotSource): string {
		if (source === 'flatpak') return 'Flatpak';
		if (source === 'firmware') return 'Firmware';
		return 'System';
	}

	function escapeMarkup(text: string): string {
		return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	}

	function runSearch(): void {
		if (!searchQuery.trim()) return;
		void depotEngine.searchFlathub(searchQuery);
	}
</script>

<box orientation="vertical" spacing={10} width-request={400}>
	<PopoverHeader title="Software Depot" {subtitle} icon="deployed_code_update">
		{#snippet actions()}
		<box spacing={6} valign="center">
			{#if depotEngine.busy}
				<button
					class="shell-chip sm"
					focusable
					aria-label="Cancel active update"
					onclick={() => depotEngine.cancelActiveTask()}
				>
					<label>Cancel</label>
				</button>
			{:else}
				<button
					class="shell-icon-btn sm"
					focusable
					disabled={depotEngine.checking}
					aria-label="Check for updates"
					tooltip="Check for updates"
					onclick={() => void depotEngine.refresh(true)}
				>
					<MatIcon name="refresh" size={15} />
				</button>
				{#if depotEngine.totalCount > 0}
					<button
						class="shell-chip sm on"
						focusable
						aria-label="Update all packages"
						onclick={() => {
							activeTab = 'log';
							void depotEngine.updateAll();
						}}
					>
						<box spacing={5} valign="center">
							<MatIcon name="system_update_alt" size={14} />
							<label>Update All ({depotEngine.totalCount})</label>
						</box>
					</button>
				{/if}
			{/if}
		</box>
		{/snippet}
	</PopoverHeader>

	<!-- Primary mode tabs -->
	<SegmentedControl
		options={tabOptions}
		value={activeTab}
		label="Software Depot sections"
		onchange={(id: DepotTab) => (activeTab = id)}
	/>

	{#if activeTab === 'updates'}
		<!-- Source filter chips -->
		<revealer
			reveal-child={depotEngine.totalCount > 0}
			transition-type="slide-down"
			transition-duration={scaleDuration(180)}
		>
			<box spacing={6} valign="center">
				{#each [
					{ id: 'all', label: `All (${depotEngine.totalCount})` },
					{ id: 'system', label: `System (${depotEngine.systemCount})` },
					{ id: 'flatpak', label: `Flatpak (${depotEngine.flatpakCount})` },
					{ id: 'firmware', label: `Firmware (${depotEngine.firmwareCount})` }
				] as chip (chip.id)}
					<button
						class="shell-chip sm"
						class:on={sourceFilter === chip.id}
						focusable
						aria-pressed={sourceFilter === chip.id}
						onclick={() => (sourceFilter = chip.id as 'all' | DepotSource)}
					>
						<label>{chip.label}</label>
					</button>
				{/each}
			</box>
		</revealer>

		{#if filteredUpdates.length === 0}
			{#if depotEngine.checking}
				<box class="shell-card compact" orientation="vertical" spacing={8} halign="fill">
					<adw-spinner width-request={24} height-request={24} halign="center" />
					<label class="shell-pop-sub" halign="center">Scanning DNF, Flatpak &amp; firmware…</label>
				</box>
			{:else}
				<adw-statuspage
					class="compact"
					icon-name="emblem-ok-symbolic"
					title={depotEngine.lastCheckedMs === null ? 'Ready to Scan' : 'System Up to Date'}
					description={depotEngine.lastCheckedMs === null
						? 'Click Refresh to check for DNF, Flatpak, and firmware updates.'
						: 'No pending updates in this category.'}
				/>
			{/if}
		{:else}
			<scrolledwindow
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
				max-content-height={280}
				propagate-natural-height
			>
				<adw-preferencesgroup>
					{#each filteredUpdates as item (`${item.source}:${item.id}`)}
						<adw-actionrow
							title={escapeMarkup(item.name)}
							subtitle={escapeMarkup(
								item.version ? `${item.version} · ${item.description}` : item.description
							)}
						>
							<box type="prefix" valign="center">
								<MatIcon name={sourceIcon(item.source)} size={17} class="shell-primary-icon" />
							</box>
							<box type="suffix" spacing={6} valign="center">
								<label class="shell-badge">{sourceLabel(item.source)}</label>
								<button
									class="shell-chip sm"
									focusable
									disabled={depotEngine.busy}
									aria-label={`Update ${item.name}`}
									onclick={() => {
										activeTab = 'log';
										void depotEngine.updateSingle(item);
									}}
								>
									<label>Update</label>
								</button>
							</box>
						</adw-actionrow>
					{/each}
				</adw-preferencesgroup>
			</scrolledwindow>
		{/if}
	{:else if activeTab === 'discover'}
		<box spacing={6} valign="center">
			<entry
				class="shell-entry"
				hexpand
				disabled={!depotEngine.hasFlatpak}
				aria-label="Search Flathub apps"
				placeholder-text="Search Flathub apps (e.g. obsidian, blender)…"
				text={searchQuery}
				oninput={(v: string) => (searchQuery = v ?? '')}
				onactivate={runSearch}
			/>
			<button
				class="shell-chip sm on"
				focusable
				disabled={!depotEngine.hasFlatpak || !searchQuery.trim() || depotEngine.searching}
				aria-label="Search Flathub"
				onclick={runSearch}
			>
				<box spacing={5} valign="center">
					<MatIcon name="search" size={14} />
					<label>{depotEngine.searching ? '…' : 'Search'}</label>
				</box>
			</button>
		</box>

		{#if depotEngine.searchResults.length === 0}
			{#if depotEngine.searching}
				<box class="shell-card compact" orientation="vertical" spacing={8} halign="fill">
					<adw-spinner width-request={24} height-request={24} halign="center" />
					<label class="shell-pop-sub" halign="center">Searching Flathub…</label>
				</box>
			{:else if !depotEngine.hasFlatpak}
				<adw-statuspage
					class="compact"
					icon-name="dialog-information-symbolic"
					title="Flatpak Not Installed"
					description="Install flatpak to search and install apps from Flathub."
				/>
			{:else if depotEngine.lastSearchQuery}
				<adw-statuspage
					class="compact"
					icon-name="system-search-symbolic"
					title="No Matches Found"
					description={`No Flathub apps matched "${depotEngine.lastSearchQuery}".`}
				/>
			{:else}
				<adw-statuspage
					class="compact"
					icon-name="system-search-symbolic"
					title="Discover Flathub Apps"
					description="Search by name or keyword to install Flatpak apps in one click."
				/>
			{/if}
		{:else}
			<scrolledwindow
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
				max-content-height={280}
				propagate-natural-height
			>
				<adw-preferencesgroup>
					{#each depotEngine.searchResults as app (app.appId)}
						<adw-actionrow
							title={escapeMarkup(app.name)}
							subtitle={escapeMarkup(app.description || app.appId)}
						>
							<box type="prefix" valign="center">
								<MatIcon name="deployed_code" size={17} class="shell-primary-icon" />
							</box>
							<box type="suffix" spacing={6} valign="center">
								{#if app.version}
									<label class="shell-badge">{app.version}</label>
								{/if}
								<button
									class="shell-chip sm on"
									focusable
									disabled={depotEngine.busy}
									aria-label={`Install ${app.name}`}
									onclick={() => {
										activeTab = 'log';
										void depotEngine.installFlatpak(app);
									}}
								>
									<label>Install</label>
								</button>
							</box>
						</adw-actionrow>
					{/each}
				</adw-preferencesgroup>
			</scrolledwindow>
		{/if}
	{:else}
		<centerbox hexpand>
			<label type="start" class="shell-pop-sub">
				{depotEngine.busy ? depotEngine.busyLabel : 'Live streamed output (no terminal fork)'}
			</label>
			{#if depotEngine.logs.length > 0}
				<button
					type="end"
					class="shell-chip sm"
					focusable
					aria-label="Clear activity log"
					tooltip="Clear activity log"
					onclick={() => depotEngine.clearLogs()}
				>
					<label>Clear</label>
				</button>
			{/if}
		</centerbox>

		{#if depotEngine.logs.length === 0}
			<box class="shell-card compact" halign="fill">
				<label class="shell-pop-sub" hexpand halign="center">No activity logged yet.</label>
			</box>
		{:else}
			<scrolledwindow
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
				max-content-height={280}
				propagate-natural-height
			>
				<box orientation="vertical" spacing={4} class="shell-card compact">
					{#each depotEngine.logs as entry (entry.id)}
						<box spacing={6} valign="start">
							<label class="shell-num shell-muted">{entry.time}</label>
							<label
								xalign={0}
								wrap
								max-width-chars={42}
								class={entry.tone === 'error'
									? 'shell-danger-icon'
									: entry.tone === 'good'
										? 'shell-good-icon'
										: 'shell-pop-sub'}
							>
								{entry.text}
							</label>
						</box>
					{/each}
				</box>
			</scrolledwindow>
		{/if}
	{/if}
</box>
