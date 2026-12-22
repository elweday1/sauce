<script lang="ts">
	import type { InputModeContract, PortalContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import { getA11yStore, MatIcon, StatusPill, useCapability, type ContextMenuItem } from '#ui';
	import {
		applyA11yPatch,
		configRevision,
		getA11yContext,
		getActiveA11yFeatures,
		resolveShowPillWhenDefault,
		type A11yModuleConfig
	} from './index.ts';
	import A11yPanel from './A11yPanel.svelte';

	let {
		ctx,
		config,
		active = false,
		onOpenPanel,
		onTogglePanel,
		portal: portalProp,
		inputMode: inputModeProp
	}: {
		ctx?: ModuleContext<A11yModuleConfig> | null;
		config?: A11yModuleConfig;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		portal?: PortalContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getA11yContext());
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, null, 'portal');
	const inputModeCap = useCapability<InputModeContract>(() => resolvedCtx, null, 'input-mode');
	const portal = $derived(portalProp ?? portalCap.value ?? null);
	const inputMode = $derived(inputModeProp ?? inputModeCap.value ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const showWhenDefault = $derived.by(() => {
		void configRevision();
		return resolveShowPillWhenDefault(config, resolvedCtx?.config);
	});

	let a11yStore: ReturnType<typeof getA11yStore> | null = null;
	try {
		a11yStore = getA11yStore();
	} catch {
		// ignore outside shell host
	}

	const summary = $derived(getActiveA11yFeatures({ portal, inputMode, store: a11yStore?.current ?? null }));
	const hasActiveAssist = $derived(summary.hasAny);
	const hasVisualOverrides = $derived(
		summary.highContrast ||
			summary.reducedMotion ||
			summary.reducedTransparency ||
			summary.diffNoColor ||
			Math.abs(summary.textScale - 1.0) > 0.01 ||
			Math.abs(summary.animationSpeed - 1.0) > 0.01
	);

	let pillWidget: any = null;
	let popoverOpen = $state(false);

	async function toggleSetting(patch: Parameters<typeof applyA11yPatch>[0], announcement: string): Promise<void> {
		const updated = await applyA11yPatch(patch, resolvedCtx, portal);
		if (!updated && portal) {
			if (patch.highContrast !== undefined) await portal.setHighContrast?.(patch.highContrast);
			if (patch.reduceMotion !== undefined) await portal.setReducedMotion?.(patch.reduceMotion);
			if (patch.reduceTransparency !== undefined) await portal.setReducedTransparency?.(patch.reduceTransparency);
			if (patch.textScale !== undefined) await portal.setTextScale?.(patch.textScale);
			resolvedCtx?.emit('a11y:changed', patch);
		}
		announce(pillWidget, announcement, 'medium');
	}

	function toggleItem(
		id: string,
		label: string,
		icon: string,
		checked: boolean,
		makePatch: (next: boolean) => Parameters<typeof applyA11yPatch>[0]
	): ContextMenuItem {
		return {
			id,
			label,
			icon,
			checked,
			action: () => {
				const next = !checked;
				void toggleSetting(makePatch(next), `${label} ${next ? 'enabled' : 'disabled'}`);
			}
		};
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Accessibility Quick Toggles', section: true },
		toggleItem('hc', 'High Contrast', 'contrast', summary.highContrast, (next) => ({ highContrast: next })),
		toggleItem('rm', 'Reduce Motion', 'motion_photos_off', summary.reducedMotion, (next) => ({
			reduceMotion: next,
			animationSpeed: next ? 0 : 1.0
		})),
		toggleItem('rt', 'Reduce Transparency', 'opacity', summary.reducedTransparency, (next) => ({
			reduceTransparency: next
		})),
		toggleItem('dnc', 'Differentiate Without Color', 'shapes', summary.diffNoColor, (next) => ({ diffNoColor: next })),
		...(inputMode?.oskAvailable
			? [
					{ id: 'sep-osk', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'osk',
						label: inputMode.oskVisible ? 'Hide On-Screen Keyboard' : 'Show On-Screen Keyboard',
						icon: 'keyboard',
						checked: inputMode.oskVisible,
						action: () => {
							const willShow = !inputMode.oskVisible;
							void Promise.resolve(inputMode.toggleOsk?.())
								.then(() => announce(pillWidget, `On-screen keyboard ${willShow ? 'shown' : 'hidden'}`, 'medium'))
								.catch(() => announce(pillWidget, 'Could not toggle on-screen keyboard', 'high'));
						}
					} satisfies ContextMenuItem
				]
			: []),
		...(hasVisualOverrides
			? [
					{ id: 'sep-reset', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'reset',
						label: 'Reset Visual Settings',
						icon: 'restart_alt',
						action: () =>
							void toggleSetting(
								{
									highContrast: false,
									reduceTransparency: false,
									reduceMotion: false,
									diffNoColor: false,
									textScale: 1.0,
									animationSpeed: 1.0
								},
								'Accessibility visual settings reset to defaults'
							)
					} satisfies ContextMenuItem
				]
			: [])
	]);
</script>

{#if hasActiveAssist || active || popoverOpen || showWhenDefault}
	<StatusPill
		bind:open={popoverOpen}
		class="icon-only a11y-pill"
		active={hasActiveAssist || active}
		ariaExpanded={active || popoverOpen}
		ariaLabel={hasActiveAssist ? `Accessibility quick settings, active: ${summary.tags.join(', ')}` : 'Accessibility quick settings'}
		tooltip={hasActiveAssist
			? `Accessibility: ${summary.tags.join(' · ')} (Click: Controls · Right-click: Quick Toggles)`
			: 'Accessibility settings (Click: Controls · Right-click or long-press: Quick Toggles)'}
		onOpenPanel={delegateOpen}
		menuItems={ctxItems}
		menuLabel="Accessibility quick toggles"
		onbind={(w) => (pillWidget = w)}
	>
		{#snippet popover()}
			<A11yPanel presentation="popover" ctx={resolvedCtx ?? undefined} {portal} {inputMode} />
		{/snippet}

		<MatIcon
			name="accessibility_new"
			size={16}
			filled={hasActiveAssist}
			class={hasActiveAssist ? 'shell-primary-icon' : ''}
		/>
	</StatusPill>
{/if}
