<script module lang="ts">
	let nextOverlayShellId = 0;
	function allocOverlayShellId(): number {
		nextOverlayShellId += 1;
		return nextOverlayShellId;
	}
</script>

<script lang="ts">
	/**
	 * Standardized Modal Layer-Shell Overlay (`src/ui/components/OverlayShell.svelte`).
	 *
	 * Bundles `createModalTransition`, fullscreen `<window layer="overlay">`, backdrop dismiss scrim,
	 * `<fixed>` spring stage, `blurTarget('modal')`, `focusTrap`, `Escape` shortcut, and `.tablet-mode`.
	 */
	import { untrack, type Snippet } from 'svelte';
	import { focusTrap, shortcut } from '../lib/a11y.ts';
	import { createDismissPolicy, dismissTopmostSurface } from '../lib/dismiss-policy.ts';
	import { setup } from '../lib/surface.ts';
	import { blurTarget } from '../lib/theme.ts';
	import { getA11yStore } from '../lib/a11y-state.ts';
	import {
		createModalTransition,
		type ModalSpringOptions
	} from '../lib/modal-transition.ts';
	import { resolveLayer, resolveLayerTransitionOptions } from '../lib/layers.svelte.ts';
	import LayerSurface from './LayerSurface.svelte';

	export interface OverlayShellSlotState {
		readonly entered: boolean;
		readonly exiting: boolean;
		readonly close: () => void;
	}

	let {
		open = false,
		onClose,
		namespace,
		ariaLabel,
		monitor = null,
		windowClass = '',
		scrimClass = 'shell-modal-scrim',
		dialogClass = '',
		dialogWidth,
		dialogHeight,
		stageMarginTop,
		spacing = 10,
		halign = 'center',
		valign = 'center',
		dismissOnBackdrop = true,
		dismissLabel,
		enableBlur = true,
		trapFocus = true,
		autoFocus = false,
		restoreFocus = true,
		closeOnEscape = true,
		ariaModal = true,
		enterDurationMs = 185,
		exitDurationMs = 175,
		spring = true,
		onEntered,
		onHidden,
		onWindowBind,
		onDialogBind,
		onkeydowncapture,
		onkeyupcapture,
		children
	}: {
		open: boolean;
		onClose: () => void;
		namespace: string;
		ariaLabel: string;
		monitor?: any;
		windowClass?: any;
		scrimClass?: string;
		dialogClass?: any;
		dialogWidth?: number;
		dialogHeight?: number;
		stageMarginTop?: number;
		spacing?: number;
		halign?: 'start' | 'center' | 'end' | 'fill';
		valign?: 'start' | 'center' | 'end' | 'fill';
		dismissOnBackdrop?: boolean;
		dismissLabel?: string;
		enableBlur?: boolean;
		trapFocus?: boolean;
		autoFocus?: boolean;
		restoreFocus?: boolean;
		closeOnEscape?: boolean;
		ariaModal?: boolean;
		enterDurationMs?: number;
		exitDurationMs?: number;
		spring?: boolean | ModalSpringOptions;
		onEntered?: () => void;
		onHidden?: () => void;
		onWindowBind?: (win: any | null) => void;
		onDialogBind?: (dialog: any | null) => void;
		onkeydowncapture?: (ev: any) => boolean | void;
		onkeyupcapture?: (ev: any) => void;
		children: Snippet<[OverlayShellSlotState]>;
	} = $props();

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const layerSpec = $derived(resolveLayer(`modal.${namespace}`, { durationMs: enterDurationMs }));
	const resolvedMotion = $derived(
		resolveLayerTransitionOptions(
			layerSpec,
			enterDurationMs,
			exitDurationMs,
			spring as boolean | Record<string, unknown>
		)
	);

	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition(
		{
			getOpen: () => open,
			setWindowVisible: (v) => { mounted = v; },
			getWindowVisible: () => mounted,
			setEntered: (v) => { entered = v; },
			setClosing: (v) => { exiting = v; },
			getClosing: () => exiting
		},
		{
			get enterDurationMs() { return resolvedMotion.enterDurationMs; },
			get exitDurationMs() { return resolvedMotion.exitDurationMs; },
			get spring() { return resolvedMotion.spring as boolean | ModalSpringOptions; },
			onEntered: () => onEntered?.(),
			onHidden: () => onHidden?.()
		}
	);

	$effect(() => {
		const isOpen = open;
		untrack(() => {
			modalTransition.syncOpen(isOpen);
		});
	});

	const dismissPolicy = createDismissPolicy({
		id: `overlay-shell:${allocOverlayShellId()}`,
		onDismiss: () => onClose()
	});

	$effect(() => {
		if (open) dismissPolicy.activate();
		else dismissPolicy.deactivate();
		return () => dismissPolicy.dispose();
	});

	$effect(() => () => modalTransition.dispose());

	const noopAttach = () => {};
	const attachBlur = $derived(enableBlur ? blurTarget('modal') : noopAttach);
	const handleTopmostEscape = () => {
		if (!open) return false;
		if (!dismissTopmostSurface()) onClose();
		return true;
	};
	const attachEscape = $derived(
		closeOnEscape
			? shortcut('Escape', handleTopmostEscape)
			: noopAttach
	);
	const attachFocusTrap = $derived(
		trapFocus
			? focusTrap({
					active: () => open,
					autoFocus,
					restoreFocus,
					onEscape: closeOnEscape ? handleTopmostEscape : undefined
				})
			: noopAttach
	);

	const attachWindow = setup((win: any) => {
		onWindowBind?.(win);
		const disposeTrans = modalTransition.attachWindow(win);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			onWindowBind?.(null);
		};
	});

	const attachDialog = setup((dialog: any) => {
		onDialogBind?.(dialog);
		const disposeTrans = modalTransition.attachDialog(dialog);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			onDialogBind?.(null);
		};
	});
	let winCleanups: Array<() => void> = [];
	function handleWindowBind(w: any | null): void {
		const hadCleanups = winCleanups.length > 0;
		for (const fn of winCleanups) fn();
		winCleanups = [];
		if (!w) {
			if (!hadCleanups) onWindowBind?.(null);
			return;
		}
		for (const attach of [attachWindow, attachEscape]) {
			const ret = attach({ widget: w } as any);
			if (typeof ret === 'function') winCleanups.push(ret);
		}
	}
</script>

{#if mounted}
	<LayerSurface
		id={`modal.${namespace}`}
		{namespace}
		windowClass={[windowClass, { 'tablet-mode': isTablet }]}
		keymodeOverride={open && !exiting ? 'exclusive' : 'none'}
		defaults={{
			layer: 'overlay',
			anchor: ['top', 'bottom', 'left', 'right'],
			margin: { top: 0, right: 0, bottom: 0, left: 0 },
			exclusivity: 'ignore',
			keymode: 'exclusive',
			inputMode: 'full',
			transition: 'auto',
			durationMs: enterDurationMs
		}}
		meta={{
			label: ariaLabel || namespace,
			description: `Modal overlay (${namespace})`,
			icon: 'select_window',
			group: 'Modals'
		}}
		{monitor}
		decorated={false}
		onWindowBind={handleWindowBind}
		{onkeydowncapture}
		onkeyupcapture={onkeyupcapture}
	>
		<overlay hexpand vexpand>
			{#if dismissOnBackdrop}
				<button
					class={scrimClass}
					class:entered
					class:exiting
					hexpand
					vexpand
					halign="fill"
					valign="fill"
					focusable={false}
					aria-label={dismissLabel || `Close ${ariaLabel}`}
					onclick={onClose}
				/>
			{/if}

			<fixed type="overlay" overflow="visible" {halign} {valign} margin-top={stageMarginTop} {@attach modalTransition.attachStage}>
				<box
					{@attach attachDialog}
					{@attach attachBlur}
					{@attach attachFocusTrap}
					class={['shell-surface-popover', dialogClass, { entered, exiting }]}
					orientation="vertical"
					{spacing}
					width-request={dialogWidth}
					height-request={dialogHeight}
					accessible-role="dialog"
					aria-modal={ariaModal || undefined}
					aria-label={ariaLabel}
				>
					{@render children({ entered, exiting, close: onClose })}
				</box>
			</fixed>
		</overlay>
	</LayerSurface>
{/if}
