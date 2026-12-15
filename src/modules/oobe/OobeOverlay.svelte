<script lang="ts">
	import { untrack } from 'svelte';
	import type { CompositorContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, focusTrap, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		applyA11yGlobally,
		createModalTransition,
		getA11yStore,
		KitButton,
		KitSegmented,
		MatIcon
	} from '#ui';
	import {
		closeOobe,
		completeOobe,
		getCompositorIncludeSnippet,
		getOobeContext,
		getOobeState,
		OOBE_PRESETS,
		OOBE_THEMES,
		selectOobePreset,
		selectOobeTheme,
		setOobeStep,
		subscribeOobeState,
		type OobeModuleConfig,
		type OobePresetId,
		type OobeThemeStyle
	} from './index.ts';

	let {
		monitor = null,
		ctx,
		compositor: compositorProp
	}: {
		monitor?: any;
		ctx?: ModuleContext<OobeModuleConfig>;
		compositor?: CompositorContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getOobeContext());
	const compositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);
	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));

	let oobeState = $state(getOobeState());
	let dialogWidget: any = null;
	let copiedSnippet = $state(false);
	let busy = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | null = null;

	const isOpen = $derived(oobeState.open);
	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition(
		{
			getOpen: () => isOpen,
			setWindowVisible: (v) => {
				mounted = v;
			},
			getWindowVisible: () => mounted,
			setEntered: (v) => {
				entered = v;
			},
			setClosing: (v) => {
				exiting = v;
			},
			getClosing: () => exiting
		},
		{
			enterDurationMs: 185,
			exitDurationMs: 175,
			spring: true,
			onEntered: () => {
				if (dialogWidget) {
					announce(dialogWidget, 'Sauce first-run setup opened', 'medium');
				}
			}
		}
	);

	$effect(() => subscribeOobeState((next) => (oobeState = next)));

	$effect(() => {
		const open = isOpen;
		untrack(() => {
			modalTransition.syncOpen(open);
		});
	});

	$effect(() => {
		return () => {
			if (copyTimer !== null) clearTimeout(copyTimer);
			modalTransition.dispose();
		};
	});

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		const disposeTrans = modalTransition.attachDialog(w);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (dialogWidget === w) dialogWidget = null;
		};
	});

	const STEP_OPTIONS = [
		{ value: 0, label: '1 · Welcome' },
		{ value: 1, label: '2 · Layout' },
		{ value: 2, label: '3 · Theme' },
		{ value: 3, label: '4 · Finish' }
	];

	const snippetInfo = $derived(getCompositorIncludeSnippet(compositor?.id));
	const monitorSummary = $derived.by(() => {
		const outs = compositor?.outputs ?? [];
		if (outs.length === 0) return 'Wayland display detected';
		return outs.map((o) => `${o.name} (${o.width}x${o.height})`).join(' · ');
	});

	function choosePreset(preset: OobePresetId): void {
		selectOobePreset(preset, resolvedCtx);
		if (preset === 'tablet') {
			const next = { ...a11yStore.current, largeTargets: true };
			a11yStore.set(next);
			applyA11yGlobally(next);
		}
		if (dialogWidget) announce(dialogWidget, `Selected ${preset} layout`, 'low');
	}

	function chooseTheme(theme: OobeThemeStyle): void {
		selectOobeTheme(theme, resolvedCtx);
		if (dialogWidget) announce(dialogWidget, `Previewing ${theme} theme`, 'low');
	}

	function copyIncludeSnippet(): void {
		clipboard.writeText(snippetInfo.includeLine);
		if (copyTimer !== null) clearTimeout(copyTimer);
		copiedSnippet = true;
		copyTimer = setTimeout(() => {
			copyTimer = null;
			copiedSnippet = false;
		}, 1600);
		if (dialogWidget) {
			announce(dialogWidget, `Copied ${snippetInfo.includeLine}`, 'medium');
		}
	}

	async function finish(disableModule: boolean): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			await completeOobe({ disableModule, config: resolvedCtx?.config });
		} finally {
			busy = false;
		}
	}
</script>

{#if mounted}
	<window
		class={['shell-oobe-window', { 'tablet-mode': isTablet }]}
		namespace="shell-oobe"
		layer="overlay"
		anchor={['top', 'bottom', 'left', 'right']}
		exclusivity="ignore"
		keymode={isOpen && !exiting ? 'exclusive' : 'none'}
		{monitor}
		visible={true}
		decorated={false}
		accessible-role="dialog"
		aria-label="Sauce First-Run Setup"
		{@attach setup((w: any) => modalTransition.attachWindow(w))}
		{@attach focusTrap({ restoreFocus: false })}
		{@attach shortcut('Escape', () => {
			closeOobe();
		})}
	>
		<overlay hexpand vexpand>
			<button
				class="oobe-dismiss-layer"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				focusable={false}
				aria-label="Close setup wizard"
				onclicked={() => closeOobe()}
			/>

			<fixed
				type="overlay"
				overflow="visible"
				halign="center"
				valign="center"
				hexpand={false}
				vexpand={false}
				{@attach modalTransition.attachStage}
			>
				<box
					class="shell-surface-popover shell-modal-card oobe-dialog"
					class:entered
					class:exiting
					orientation="vertical"
					spacing={14}
					width-request={560}
					halign="center"
					valign="center"
					hexpand={false}
					vexpand={false}
					{@attach attachDialog}
					{@attach blurTarget('modal')}
				>
				<centerbox>
					<box type="start" spacing={10} valign="center">
						<MatIcon name="auto_awesome" size={20} class="shell-primary-icon" />
						<box orientation="vertical" spacing={1}>
							<label xalign={0} class="oobe-title">Welcome to Sauce</label>
							<label xalign={0} class="shell-pop-sub">
								Modular Wayland Desktop · 60-second setup
							</label>
						</box>
					</box>
					<box type="end" spacing={6} valign="center">
						<KitButton
							icon="close"
							variant="ghost"
							size="sm"
							tooltip="Skip for now (Esc)"
							onclick={() => closeOobe()}
						/>
					</box>
				</centerbox>

				<KitSegmented
					options={STEP_OPTIONS}
					value={oobeState.step}
					onchange={(step) => setOobeStep(step)}
				/>

				{#if oobeState.step === 0}
					<box class="shell-card oobe-stage" orientation="vertical" spacing={10}>
						<label xalign={0} class="oobe-stage-heading">Ready to personalize your desktop</label>
						<label xalign={0} class="shell-pop-sub" wrap={true}>
							Every module runs independently. Pick a starter layout, preview a live theme,
							and verify your compositor config in under a minute — or disable this wizard
							forever when done.
						</label>
						<box class="oobe-meta-row" spacing={10} valign="center">
							<MatIcon name="view_quilt" size={16} class="shell-muted" />
							<label xalign={0} class="oobe-meta-label">
								Compositor: {snippetInfo.compositor.toUpperCase()} · {monitorSummary}
							</label>
						</box>
					</box>
				{:else if oobeState.step === 1}
					<box class="oobe-grid" orientation="vertical" spacing={8}>
						{#each OOBE_PRESETS as opt (opt.id)}
							<button
								class="shell-card oobe-choice-btn"
								class:selected={oobeState.preset === opt.id}
								focusable
								onclicked={() => choosePreset(opt.id)}
							>
								<box spacing={12} valign="center" hexpand>
									<MatIcon
										name={opt.icon}
										size={20}
										class={oobeState.preset === opt.id ? 'shell-primary-icon' : 'shell-muted'}
									/>
									<box orientation="vertical" spacing={2} hexpand>
										<label xalign={0} class="oobe-choice-title">{opt.title}</label>
										<label xalign={0} class="shell-pop-sub">{opt.subtitle}</label>
									</box>
									{#if oobeState.preset === opt.id}
										<MatIcon name="check_circle" size={18} class="shell-primary-icon" />
									{/if}
								</box>
							</button>
						{/each}
					</box>
				{:else if oobeState.step === 2}
					<box class="oobe-grid" orientation="vertical" spacing={8}>
						{#each OOBE_THEMES as opt (opt.id)}
							<button
								class="shell-card oobe-choice-btn"
								class:selected={oobeState.theme === opt.id}
								focusable
								onclicked={() => chooseTheme(opt.id)}
							>
								<box spacing={12} valign="center" hexpand>
									<MatIcon
										name={opt.icon}
										size={20}
										class={oobeState.theme === opt.id ? 'shell-primary-icon' : 'shell-muted'}
									/>
									<box orientation="vertical" spacing={2} hexpand>
										<label xalign={0} class="oobe-choice-title">{opt.title}</label>
										<label xalign={0} class="shell-pop-sub">{opt.subtitle}</label>
									</box>
									{#if oobeState.theme === opt.id}
										<MatIcon name="check_circle" size={18} class="shell-primary-icon" />
									{/if}
								</box>
							</button>
						{/each}
					</box>
				{:else}
					<box class="shell-card oobe-stage" orientation="vertical" spacing={10}>
						<label xalign={0} class="oobe-stage-heading">Compositor integration & keybinds</label>
						<label xalign={0} class="shell-pop-sub" wrap={true}>
							Ensure `{snippetInfo.configPath}` includes the Sauce drop-in for layer blur and
							default `Mod+Space` / `Alt+Tab` shortcuts:
						</label>
						<box class="oobe-code-row" spacing={8} valign="center">
							<label xalign={0} hexpand class="oobe-code-mono">
								{snippetInfo.includeLine}
							</label>
							<KitButton
								label={copiedSnippet ? 'Copied' : 'Copy'}
								icon={copiedSnippet ? 'check' : 'content_copy'}
								size="sm"
								onclick={copyIncludeSnippet}
							/>
						</box>
						<label xalign={0} class="shell-pop-sub" wrap={true}>
							You can remove this wizard permanently or re-open it later with `sauce call oobe open`.
						</label>
					</box>
				{/if}

				<centerbox class="oobe-footer">
					<box type="start" spacing={8}>
						{#if oobeState.step > 0}
							<KitButton
								label="Back"
								icon="arrow_back"
								variant="ghost"
								onclick={() => setOobeStep(oobeState.step - 1)}
							/>
						{/if}
					</box>
					<box type="end" spacing={8}>
						{#if oobeState.step < 3}
							<KitButton
								label="Next"
								iconEnd="arrow_forward"
								variant="primary"
								onclick={() => setOobeStep(oobeState.step + 1)}
							/>
						{:else}
							<KitButton
								label="Finish"
								variant="default"
								disabled={busy}
								onclick={() => void finish(false)}
							/>
							<KitButton
								label="Finish & Disable Wizard"
								icon="check"
								variant="primary"
								disabled={busy}
								onclick={() => void finish(true)}
							/>
						{/if}
					</box>
				</centerbox>
				</box>
			</fixed>
		</overlay>
	</window>
{/if}
