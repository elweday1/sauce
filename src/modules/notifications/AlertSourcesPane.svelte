<script lang="ts">
	/**
	 * Runtime-Discovered Alert & Toast Policy Pane (`src/modules/notifications/AlertSourcesPane.svelte`).
	 *
	 * Lists every `toast` and `preview` source discovered at runtime —
	 * ZERO hardcoded domain names — letting the user enable/disable or test any alert source.
	 */
	import { MatIcon } from '#ui';
	import { ephemeralStore, type AlertSourceRule } from './ephemeral-store.svelte.ts';

	const sources = $derived(ephemeralStore.sourcesList);

	function testSource(src: AlertSourceRule): void {
		if (src.stream === 'toast') {
			ephemeralStore.showToast({
				id: src.id,
				icon: src.icon,
				title: src.label,
				body: `Test alert from "${src.id}"`,
				level: 'info'
			});
		} else {
			ephemeralStore.showToast({
				id: `test-${src.id}`,
				icon: src.icon,
				level: 'info',
				title: `${src.label} (${src.stream})`,
				body: src.enabled ? 'Enabled' : 'Muted'
			});
		}
	}
</script>

<adw-preferencesgroup
	title="Alert & OSD Sources"
	description="Sources appear automatically as modules emit OSD meters, preview cards, or toasts. Toggle any source off to silence it."
>
	{#if sources.length === 0}
		<adw-statuspage
			class="compact"
			icon-name="preferences-system-notifications-symbolic"
			title="No Alert Sources Seen Yet"
			description="Adjust volume, brightness, or take a screenshot to populate this list."
		/>
	{:else}
		{#each sources as src (src.id)}
			<adw-switchrow
				title={src.label}
				subtitle={`${src.id} · ${src.stream}`}
				active={src.enabled}
				onchange={(next: boolean) => ephemeralStore.setSourceEnabled(src.id, Boolean(next))}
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
					<MatIcon
						name={src.icon}
						size={17}
						center
						class={src.enabled ? 'shell-primary-icon' : 'shell-muted-icon'}
					/>
				</box>
				<button
					type="suffix"
					class="shell-chip sm"
					valign="center"
					focusable
					disabled={!src.enabled}
					aria-label={`Test ${src.label}`}
					onclick={() => testSource(src)}
				>
					<label>Test</label>
				</button>
			</adw-switchrow>
		{/each}
	{/if}
</adw-preferencesgroup>
