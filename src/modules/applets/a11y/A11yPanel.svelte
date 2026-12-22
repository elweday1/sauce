<script lang="ts">
	import type { AudioContract } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type { PortalContract } from './deps.types.ts';
	import type { ModuleContext, PresentationMode } from '#host';
	import { A11yQuickPanel, PanelShell, type A11ySettingsState } from '#ui';
	import { getA11yContext, syncA11yState, type A11yModuleConfig } from './index.ts';

	let {
		presentation = 'subpage',
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		portal: portalProp,
		inputMode: inputModeProp,
		audio: audioProp,
		targetWindows
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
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

<PanelShell
	title="Accessibility"
	{presentation}
	showHeader={false}
	scrollable={false}
	width={316}
	spacing={presentation === 'settings' ? 10 : 8}
	class="a11y-module-panel"
	ariaLabel="Accessibility"
	{onBack}
	{onback}
	{onClose}
	{onclose}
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
	{#snippet footer()}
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
	{/snippet}
</PanelShell>
