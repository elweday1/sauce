<script lang="ts">
	import { onDestroy } from 'svelte';
	import { MatIcon } from '#ui';
	import { exec } from '#sys/process';
	import type { MediaContract } from '../media/types.ts';
	import {
		DEFAULT_RADIAL_ACTIONS,
		closeRadialMenu,
		getRadialMenuContext,
		subscribeRadialMenu,
		type RadialActionDef,
		type RadialMenuState
	} from './index.ts';

	interface NotificationsLike {
		readonly dnd?: boolean;
		setDnd?(enabled: boolean): void;
		toggleDnd?(): void;
	}

	const ctx = getRadialMenuContext();
	let menuState = $state<RadialMenuState>({ open: false, mode: 'full', openSeq: 0 });
	let hoveredId = $state<string | null>(null);

	const unsub = subscribeRadialMenu((next) => {
		menuState = next;
		if (!next.open) hoveredId = null;
	});
	onDestroy(() => unsub());

	const isOpen = $derived(menuState.open);
	const mode = $derived(menuState.mode);
	const radius = $derived(Number(ctx?.config?.radius ?? 112));
	const itemSize = 68;
	const pad = 18;

	// Full circle: square stage centered on screen.
	// Half fan: quarter/semi-arc anchored bottom-left above the launcher button.
	const fullSize = $derived((radius + itemSize / 2 + pad) * 2);
	const halfW = $derived(radius + itemSize + pad * 2);
	const halfH = $derived(radius + itemSize + pad * 2);

	const items = $derived(
		DEFAULT_RADIAL_ACTIONS.map((action, i, arr) => {
			const angle =
				mode === 'half'
					? -Math.PI / 2 + (i / Math.max(1, arr.length - 1)) * (Math.PI / 2)
					: -Math.PI / 2 + (i / arr.length) * Math.PI * 2;
			const cx = mode === 'half' ? pad + itemSize / 2 : fullSize / 2;
			const cy = mode === 'half' ? halfH - pad - itemSize / 2 : fullSize / 2;
			const x = Math.round(cx + Math.cos(angle) * radius - itemSize / 2);
			const y = Math.round(cy + Math.sin(angle) * radius - itemSize / 2);
			return { ...action, x, y, index: i };
		})
	);

	const centerLabel = $derived(
		hoveredId ? (DEFAULT_RADIAL_ACTIONS.find((a) => a.id === hoveredId)?.label ?? '') : ''
	);

	function runAction(action: RadialActionDef) {
		closeRadialMenu();
		switch (action.id) {
			case 'lock':
				void exec(['loginctl', 'lock-session']);
				break;
			case 'dnd': {
				const n = ctx?.useOptional<NotificationsLike>('notifications');
				if (typeof n?.toggleDnd === 'function') n.toggleDnd();
				else if (typeof n?.setDnd === 'function') n.setDnd(!n.dnd);
				else ctx?.emit('notifications:dnd-toggle');
				break;
			}
			case 'color-picker':
				ctx?.emit('panel:toggle', { id: 'color-picker' });
				break;
			case 'emoji':
				ctx?.emit('launcher:open', { tab: 'emoji' });
				break;
			case 'media': {
				const m = ctx?.useOptional<MediaContract>('media');
				if (m) void m.playPause();
				break;
			}
			case 'screenshot':
				ctx?.emit('capture:toggle');
				break;
			case 'power':
				ctx?.emit('powermenu:toggle');
				break;
			case 'settings':
				ctx?.emit('settings:open');
				break;
		}
	}

	function handleKeyDown(e: { key: string; preventDefault?: () => void }) {
		if (!isOpen) return false;
		if (e.key === 'Escape') {
			closeRadialMenu();
			e.preventDefault?.();
			return true;
		}
		if (/^[1-8]$/.test(e.key)) {
			const idx = Number(e.key) - 1;
			const action = DEFAULT_RADIAL_ACTIONS[idx];
			if (action) {
				runAction(action);
				e.preventDefault?.();
				return true;
			}
		}
		return false;
	}
</script>

{#if isOpen}
	<window
		class="radial-window"
		layer="overlay"
		anchor={['top', 'bottom', 'left', 'right']}
		exclusivity="ignore"
		keymode="exclusive"
		namespace="shell-radial-menu"
		visible={true}
		title="Radial Action Wheel"
		onkeydowncapture={handleKeyDown}
	>
		<overlay hexpand={true} vexpand={true}>
			<button
				class="radial-scrim"
				hexpand={true}
				vexpand={true}
				focusable={false}
				aria-label="Close radial menu"
				onclick={() => closeRadialMenu()}
			>
				<box hexpand={true} vexpand={true} />
			</button>

			{#if mode === 'full'}
				<fixed
					type="overlay"
					halign="center"
					valign="center"
					width-request={fullSize}
					height-request={fullSize}
				>
					<box
						class="radial-ring-shell"
						width-request={fullSize}
						height-request={fullSize}
						x={0}
						y={0}
					/>

					{#each items as item (item.id)}
						<button
							class="radial-slice-btn"
							class:active={hoveredId === item.id}
							width-request={itemSize}
							height-request={itemSize}
							x={item.x}
							y={item.y}
							aria-label={item.label}
							onpointerenter={() => {
								hoveredId = item.id;
							}}
							onpointerleave={() => {
								if (hoveredId === item.id) hoveredId = null;
							}}
							onclick={() => runAction(item)}
						>
							<box orientation="vertical" spacing={2} halign="center" valign="center">
								<MatIcon name={item.icon} size={20} />
								<label class="radial-slice-label" label={item.label} />
							</box>
						</button>
					{/each}

					<button
						class="radial-center-btn"
						width-request={76}
						height-request={76}
						x={Math.round(fullSize / 2 - 38)}
						y={Math.round(fullSize / 2 - 38)}
						aria-label="Close wheel"
						onclick={() => closeRadialMenu()}
					>
						{#if centerLabel}
							<label class="radial-center-label" label={centerLabel} />
						{:else}
							<MatIcon name="close" size={20} />
						{/if}
					</button>
				</fixed>
			{:else}
				<fixed
					type="overlay"
					halign="start"
					valign="end"
					margin-left={16}
					margin-bottom={74}
					width-request={halfW}
					height-request={halfH}
				>
					<box
						class="radial-ring-shell half"
						width-request={halfW}
						height-request={halfH}
						x={0}
						y={0}
					/>

					{#each items as item (item.id)}
						<button
							class="radial-slice-btn"
							class:active={hoveredId === item.id}
							width-request={itemSize}
							height-request={itemSize}
							x={item.x}
							y={item.y}
							aria-label={item.label}
							onpointerenter={() => {
								hoveredId = item.id;
							}}
							onpointerleave={() => {
								if (hoveredId === item.id) hoveredId = null;
							}}
							onclick={() => runAction(item)}
						>
							<box orientation="vertical" spacing={2} halign="center" valign="center">
								<MatIcon name={item.icon} size={18} />
								<label class="radial-slice-label" label={item.label} />
							</box>
						</button>
					{/each}

					<button
						class="radial-center-btn"
						width-request={56}
						height-request={56}
						x={pad}
						y={halfH - pad - 56}
						aria-label="Close wheel"
						onclick={() => closeRadialMenu()}
					>
						<MatIcon name="close" size={18} />
					</button>
				</fixed>
			{/if}
		</overlay>
	</window>
{/if}
