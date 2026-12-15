<script lang="ts">
	import type { InputModeContract, PortalContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		getA11yStore,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { configRevision } from './config-rev.svelte.ts';
	import {
		applyA11yPatch,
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
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const inputMode = $derived(inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const showWhenDefault = $derived.by(() => {
		void configRevision();
		return resolveShowPillWhenDefault(config, resolvedCtx?.config);
	});

	const a11yStore = (() => {
		try {
			return getA11yStore();
		} catch {
			return null;
		}
	})();

	const summary = $derived(
		getActiveA11yFeatures({
			portal,
			inputMode,
			store: a11yStore?.current ?? null
		})
	);
	const highContrast = $derived(summary.highContrast);
	const reducedMotion = $derived(summary.reducedMotion);
	const reducedTransparency = $derived(summary.reducedTransparency);
	const diffNoColor = $derived(summary.diffNoColor);
	const hasActiveAssist = $derived(summary.hasAny);
	const hasVisualOverrides = $derived(
		highContrast ||
			reducedMotion ||
			reducedTransparency ||
			diffNoColor ||
			Math.abs(summary.textScale - 1.0) > 0.01 ||
			Math.abs(summary.animationSpeed - 1.0) > 0.01
	);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	async function toggleSetting(
		patch: Parameters<typeof applyA11yPatch>[0],
		announcement: string
	): Promise<void> {
		const updated = await applyA11yPatch(patch, resolvedCtx, portal);
		if (!updated && portal) {
			if (patch.highContrast !== undefined) await portal.setHighContrast?.(patch.highContrast);
			if (patch.reduceMotion !== undefined) await portal.setReducedMotion?.(patch.reduceMotion);
			if (patch.reduceTransparency !== undefined) {
				await portal.setReducedTransparency?.(patch.reduceTransparency);
			}
			if (patch.textScale !== undefined) await portal.setTextScale?.(patch.textScale);
			resolvedCtx?.emit('a11y:changed', patch);
		}
		announce(pillWidget, announcement, 'medium');
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Accessibility Quick Toggles', section: true },
		{
			id: 'hc',
			label: 'High Contrast',
			icon: 'contrast',
			checked: highContrast,
			action: () => {
				const next = !highContrast;
				void toggleSetting({ highContrast: next }, `High contrast ${next ? 'enabled' : 'disabled'}`);
			}
		},
		{
			id: 'rm',
			label: 'Reduce Motion',
			icon: 'motion_photos_off',
			checked: reducedMotion,
			action: () => {
				const next = !reducedMotion;
				void toggleSetting(
					{ reduceMotion: next, animationSpeed: next ? 0 : 1.0 },
					`Reduce motion ${next ? 'enabled' : 'disabled'}`
				);
			}
		},
		{
			id: 'rt',
			label: 'Reduce Transparency',
			icon: 'opacity',
			checked: reducedTransparency,
			action: () => {
				const next = !reducedTransparency;
				void toggleSetting(
					{ reduceTransparency: next },
					`Reduce transparency ${next ? 'enabled' : 'disabled'}`
				);
			}
		},
		{
			id: 'dnc',
			label: 'Differentiate Without Color',
			icon: 'shapes',
			checked: diffNoColor,
			action: () => {
				const next = !diffNoColor;
				void toggleSetting(
					{ diffNoColor: next },
					`Differentiate without color ${next ? 'enabled' : 'disabled'}`
				);
			}
		},
		...(inputMode?.oskAvailable
			? [
					{ id: 'sep-osk', label: '', separator: true },
					{
						id: 'osk',
						label: inputMode.oskVisible ? 'Hide On-Screen Keyboard' : 'Show On-Screen Keyboard',
						icon: 'keyboard',
						checked: inputMode.oskVisible,
						action: () => {
							const willShow = !inputMode.oskVisible;
							void Promise.resolve(inputMode.toggleOsk?.())
								.then(() => {
									announce(
										pillWidget,
										`On-screen keyboard ${willShow ? 'shown' : 'hidden'}`,
										'medium'
									);
								})
								.catch(() => {
									announce(pillWidget, 'Could not toggle on-screen keyboard', 'high');
								});
						}
					}
				]
			: []),
		...(hasVisualOverrides
			? [
					{ id: 'sep-reset', label: '', separator: true },
					{
						id: 'reset',
						label: 'Reset Visual Settings',
						icon: 'restart_alt',
						action: () => {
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
							);
						}
					}
				]
			: [])
	]);

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen && popoverWidget) popoverWidget.popdown?.();
		else popoverOpen = true;
	}

	const attachPill = setup((w: any) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		queueMicrotask(() => {
			if (popoverOpen && popoverWidget === w) w.popup?.();
		});
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});
</script>

{#if hasActiveAssist || active || popoverOpen || showWhenDefault}
	<button
		{@attach attachPill}
		class="shell-pill icon-only a11y-pill"
		class:active={hasActiveAssist || active || popoverOpen}
		valign="center"
		focusable
		aria-label={hasActiveAssist
			? `Accessibility quick settings, active: ${summary.tags.join(', ')}`
			: 'Accessibility quick settings'}
		aria-expanded={active || popoverOpen}
		aria-haspopup={true}
		tooltip={hasActiveAssist
			? `Accessibility: ${summary.tags.join(' · ')} (Click: Controls · Right-click: Quick Toggles)`
			: 'Accessibility settings (Click: Controls · Right-click or long-press: Quick Toggles)'}
		onclick={handleClick}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={ctxItems} label="Accessibility quick toggles" onbind={(api) => (ctxMenu = api)} />

		{#if popoverOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popoverOpen = false)}
			>
				<A11yPanel
					presentation="popover"
					ctx={resolvedCtx ?? undefined}
					{portal}
					{inputMode}
				/>
			</popover>
		{/if}

		<MatIcon
			name="accessibility_new"
			size={16}
			filled={hasActiveAssist}
			class={hasActiveAssist ? 'shell-primary-icon' : ''}
		/>
	</button>
{/if}
