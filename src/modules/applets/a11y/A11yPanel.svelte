<script lang="ts">
	import type { AudioContract } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type { PortalContract } from './deps.types.ts';
	import type { ModuleContext, PresentationMode } from '#host';
	import { A11yQuickPanel, type A11ySettingsState } from '#ui';
	import { getA11yContext, syncA11yState, type A11yModuleConfig } from './index.ts';

	let {
		presentation = 'subpage',
		onBack,
		onback,
		ctx,
		portal: portalProp,
		inputMode: inputModeProp,
		audio: audioProp,
		targetWindows
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<A11yModuleConfig>;
		portal?: PortalContract | null;
		inputMode?: InputModeContract | null;
		audio?: AudioContract | null;
		targetWindows?: readonly any[];
	} = $props();

	const resolvedCtx = $derived(ctx ?? getA11yContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const inputMode = $derived(inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	function handleA11yChange(next: A11ySettingsState) {
		void syncA11yState(next, resolvedCtx, portal);
	}
</script>

<box
	class="a11y-module-panel"
	orientation="vertical"
	spacing={presentation === 'settings' ? 10 : 8}
	hexpand={presentation !== 'popover'}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	width-request={presentation === 'popover' ? 316 : undefined}
>
	<A11yQuickPanel
		{inputMode}
		{audio}
		compact={presentation === 'popover'}
		showHeader={true}
		{showBack}
		{targetWindows}
		onback={handleBack}
		onchange={handleA11yChange}
	/>
	{#if portal}
		<label
			xalign={0}
			wrap
			hexpand={presentation !== 'popover'}
			max-width-chars={presentation === 'popover' ? 44 : undefined}
			class="shell-pop-sub a11y-portal-hint"
		>
			Synced across GTK, Qt, Flatpak, Firefox &amp; Electron via XDG Portal
		</label>
	{/if}
</box>
