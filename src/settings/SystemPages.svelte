<script lang="ts">
	import type { ShellHost } from '#host';
	import { MatIcon } from '#ui';

	let {
		host,
		pageId
	}: {
		host: ShellHost;
		pageId: 'system/modules' | 'system/about';
	} = $props();

	let revision = $state(0);
	let busyId = $state<string | null>(null);

	const activeModules = $derived.by(() => {
		void revision;
		return host.getActiveModules();
	});
	const activeById = $derived(new Map(activeModules.map((m) => [m.id, m])));
	const modules = $derived.by(() => {
		void revision;
		const ids = new Set<string>([...host.loader.listBuiltinModules(), ...activeById.keys()]);
		return [...ids].sort().map((id) => {
			const handle = activeById.get(id);
			const manifest = host.loader.getBuiltinManifest(id);
			return {
				id,
				running: Boolean(handle),
				protected: host.isModuleProtected(id),
				meta: handle?.def.meta ?? manifest?.meta
			};
		});
	});
	const activeIds = $derived(new Set(activeModules.map((m) => m.id)));
	const failedModules = $derived.by(() => {
		void revision;
		return host.getFailedModules();
	});
	const profiles = $derived.by(() => {
		void revision;
		return Object.keys(host.config.profiles ?? {}).sort();
	});
	const status = $derived.by(() => {
		void revision;
		return {
			moduleCount: activeModules.length,
			capabilityCount: host.registry.listCapabilities().length,
			uptimeMs: activeModules.reduce((max, m) => Math.max(max, Date.now() - m.startedAt), 0)
		};
	});

	async function toggleModule(id: string, nextEnabled: boolean) {
		busyId = id;
		try {
			if (nextEnabled) {
				await host.enableModule(id);
			} else {
				await host.disableModule(id);
			}
			revision++;
		} catch (err) {
			console.error(`[settings] Failed to toggle module "${id}":`, err);
		} finally {
			busyId = null;
		}
	}

	function rowPos(idx: number, total: number): string {
		if (total <= 1) return 'single';
		if (idx === 0) return 'first';
		if (idx === total - 1) return 'last';
		return 'middle';
	}
</script>

{#if pageId === 'system/modules'}
	<box orientation="vertical" spacing={16}>
		{#if profiles.length > 0}
			<box class="m3-group-section" orientation="vertical" spacing={2}>
				<label label="PROFILES" xalign={0} class="m3-group-title" />
				{#each profiles as prof, idx (prof)}
					<box class={`m3-pref-row pos-${rowPos(idx, profiles.length)}`} spacing={12} valign="center">
						<MatIcon name="tune" size={18} class="shell-muted" />
						<box orientation="vertical" spacing={2} hexpand>
							<label label={prof} xalign={0} class="m3-pref-title" />
							<label label="Owned-settings profile override" xalign={0} class="m3-pref-desc" />
						</box>
					</box>
				{/each}
			</box>
		{/if}

		<box class="m3-group-section" orientation="vertical" spacing={2}>
			<label label={`ACTIVE & AVAILABLE MODULES (${modules.length})`} xalign={0} class="m3-group-title" />
			{#each modules as mod, idx (mod.id)}
				<box class={`m3-pref-row pos-${rowPos(idx, modules.length)}`} spacing={12} valign="center">
					<MatIcon name={mod.meta?.icon ?? 'extension'} size={18} class="shell-muted" />
					<box orientation="vertical" spacing={2} hexpand>
						<box spacing={6} valign="center">
							<label label={mod.meta?.label ?? mod.id} xalign={0} class="m3-pref-title" />
							<label label={mod.id} class="m3-source-pill" />
						</box>
						{#if mod.meta?.description}
							<label label={mod.meta.description} xalign={0} class="m3-pref-desc" wrap />
						{/if}
					</box>
					<switch
						active={activeIds.has(mod.id)}
						sensitive={busyId !== mod.id && !mod.protected}
						valign="center"
						aria-label={`Toggle ${mod.meta?.label ?? mod.id}`}
						onstate-set={(_w: any, next: boolean) => {
							if (next !== activeIds.has(mod.id)) {
								void toggleModule(mod.id, next);
							}
							return false;
						}}
					/>
				</box>
			{/each}
		</box>
	</box>
{:else}
	<box orientation="vertical" spacing={16}>
		<box class="m3-group-section" orientation="vertical" spacing={2}>
			<label label="RUNTIME STATUS" xalign={0} class="m3-group-title" />
			<box class="m3-pref-row pos-first" spacing={12} valign="center">
				<MatIcon name="memory" size={18} class="shell-muted" />
				<label label="Active Modules" xalign={0} class="m3-pref-title" hexpand />
				<label label={String(status.moduleCount)} class="m3-pref-value" />
			</box>
			<box class="m3-pref-row pos-middle" spacing={12} valign="center">
				<MatIcon name="hub" size={18} class="shell-muted" />
				<label label="Capabilities Provided" xalign={0} class="m3-pref-title" hexpand />
				<label label={String(status.capabilityCount)} class="m3-pref-value" />
			</box>
			<box class="m3-pref-row pos-middle" spacing={12} valign="center">
				<MatIcon name="schedule" size={18} class="shell-muted" />
				<label label="Uptime" xalign={0} class="m3-pref-title" hexpand />
				<label label={`${Math.round(status.uptimeMs / 1000)}s`} class="m3-pref-value" />
			</box>
			<box class="m3-pref-row pos-last" spacing={12} valign="center">
				<MatIcon name="health_and_safety" size={18} class="shell-muted" />
				<label label="Quarantined / Failed Modules" xalign={0} class="m3-pref-title" hexpand />
				<label label={String(failedModules.length)} class="m3-pref-value" />
			</box>
		</box>

		{#if failedModules.length > 0}
			<box class="m3-group-section" orientation="vertical" spacing={2}>
				<label label="QUARANTINED MODULES" xalign={0} class="m3-group-title" />
				{#each failedModules as fm, idx (fm.id)}
					<box class={`m3-pref-row pos-${rowPos(idx, failedModules.length)}`} orientation="vertical" spacing={2}>
						<label label={fm.id} xalign={0} class="m3-pref-title" />
						<label label={fm.error} xalign={0} class="m3-pref-desc" wrap />
					</box>
				{/each}
			</box>
		{/if}
	</box>
{/if}
