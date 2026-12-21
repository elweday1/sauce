<script lang="ts">
	/**
	 * Unified Recents Dock Stack Trigger (`src/modules/dock/DockFolderStack.svelte`).
	 *
	 * Watches all configured folders with non-polling `#sys/fs` watchers:
	 * - Displays a smart badge (unseen arrivals since last open, or last-24h count).
	 * - Triggers a snappy bounce + badge pulse when a genuinely new non-temp file arrives.
	 * - Accepts OS file drops (copies into the primary watched folder).
	 * - Popup window is rendered as a top-level LayerShell sibling (`DockFolderStackWindow.svelte`).
	 */
	import { untrack } from 'svelte';
	import { icons } from '#sys/desktop';
	import { paths } from '#sys/desktop';
	import { watch } from '#sys/fs';
	import { nativeDropTarget } from '#ui/gestures';
	import { isReducedMotion } from '#ui/motion';
	import { setup, type UiAttachment } from '#ui/surface';
	import type { DockPosition } from './dock-store.svelte.ts';
	import {
		classifyDropPayload,
		dispatchRecentsDrop,
		type DropActionResult
	} from './dock-drop-actions.ts';
	import {
		countRecentWithinWindow,
		fetchRecentItems,
		resolveRecentsIconName,
		resolveWatchedFolders
	} from './recents-helper.ts';

	let {
		folderPaths,
		iconSize,
		position,
		monKey: _monKey = '',
		isOpen = false,
		badgeMode = 'unseen',
		attachVisual,
		attachButton,
		onOpenChange,
		onButtonReady,
		onDropStart,
		onDropFeedback,
		onHoverEnter,
		onHoverLeave
	}: {
		folderPaths: readonly string[];
		iconSize: number;
		position: DockPosition;
		monKey?: string;
		isOpen?: boolean;
		badgeMode?: 'unseen' | '24h' | 'off';
		attachVisual: UiAttachment;
		attachButton: UiAttachment;
		onOpenChange?: (open: boolean, buttonWidget?: any) => void;
		onButtonReady?: (buttonWidget: any | null) => void;
		onDropStart?: (info: { urlCount: number; destDir: string; firstUrl?: string }) => void;
		onDropFeedback?: (result: DropActionResult) => void;
		onHoverEnter?: () => void;
		onHoverLeave?: () => void;
	} = $props();

	let btnRef: any = null;
	const attachOwnBtnRef = setup((w: any) => {
		btnRef = w;
		onButtonReady?.(w);
		return () => {
			if (btnRef === w) {
				btnRef = null;
				onButtonReady?.(null);
			}
		};
	});

	let recentCount = $state(0);
	let unseenCount = $state(0);
	let activeDownloads = $state(0);
	let bounceActive = $state(false);
	let refreshGen = 0;
	let initialized = false;
	let knownPaths = new Set<string>();
	let bounceTimer: ReturnType<typeof setTimeout> | null = null;
	const downloadRingSvg = `${paths.home()}/.gemini/antigravity/scratch/shell/src/modules/dock/downloading-ring.svg`;

	const isVertical = $derived(position === 'left' || position === 'right');
	const watchedFolders = $derived(resolveWatchedFolders(folderPaths));
	const stackTitle = $derived(
		watchedFolders.length === 1 ? watchedFolders[0].label : 'Recents'
	);
	const iconName = $derived.by(() => {
		const preferred = resolveRecentsIconName(watchedFolders);
		if (icons.exists(preferred)) return preferred;
		if (icons.exists('folder-recent')) return 'folder-recent';
		if (icons.exists('folder-download')) return 'folder-download';
		return 'folder';
	});
	const badgeCount = $derived(
		badgeMode === 'off' ? 0 : badgeMode === '24h' ? recentCount : unseenCount > 0 ? unseenCount : recentCount
	);
	const badgeLabel = $derived(badgeCount > 99 ? '99+' : String(badgeCount));

	function triggerArrivalBounce(): void {
		if (isReducedMotion()) return;
		bounceActive = false;
		queueMicrotask(() => {
			bounceActive = true;
			if (bounceTimer !== null) clearTimeout(bounceTimer);
			bounceTimer = setTimeout(() => {
				bounceTimer = null;
				bounceActive = false;
			}, 420);
		});
	}

	async function refreshCounts(): Promise<void> {
		const folders = watchedFolders;
		const gen = ++refreshGen;
		if (folders.length === 0) {
			recentCount = 0;
			unseenCount = 0;
			return;
		}
		const { items } = await fetchRecentItems(folders, {
			perFolderStatLimit: 48,
			totalLimit: 96,
			isStale: () => gen !== refreshGen
		});
		if (gen !== refreshGen) return;

		const nextSet = new Set(items.map((it) => it.path));
		if (initialized) {
			let arrived = 0;
			for (const it of items) {
				if (!knownPaths.has(it.path)) arrived += 1;
			}
			// Ignore bulk burst reloads (>12 at once) so syncing doesn't spam bounces.
			if (arrived > 0 && arrived <= 12) {
				if (!isOpen) unseenCount += arrived;
				triggerArrivalBounce();
			}
		} else {
			initialized = true;
		}
		knownPaths = nextSet;
		recentCount = countRecentWithinWindow(items);
	}

	$effect(() => {
		if (isOpen && unseenCount > 0) {
			unseenCount = 0;
		}
	});

	$effect(() => {
		const key = watchedFolders.map((f) => f.path).join('\0');
		void key;
		const folders = watchedFolders;
		let disposed = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		const stops: Array<() => void> = [];
		initialized = false;
		knownPaths = new Set();

		untrack(() => {
			void refreshCounts();
		});

		const scheduleRefresh = () => {
			if (disposed) return;
			if (debounceTimer !== null) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				debounceTimer = null;
				if (!disposed) void refreshCounts();
			}, 220);
		};

		for (const folder of folders) {
			try {
				const stop = watch(folder.path, scheduleRefresh);
				if (stop) stops.push(stop);
			} catch {
				// Missing folder — ignore cleanly.
			}
		}

		return () => {
			disposed = true;
			refreshGen += 1;
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			if (bounceTimer !== null) {
				clearTimeout(bounceTimer);
				bounceTimer = null;
			}
			for (const stop of stops) {
				try {
					stop();
				} catch {
					// ignore
				}
			}
		};
	});

	const attachDrop = nativeDropTarget({
		accept: ['files', 'text'],
		action: 'all',
		readHtml: true,
		hoverClass: 'dnd-drop-over',
		onEnter: () => onHoverEnter?.(),
		onLeave: () => onHoverLeave?.(),
		onDrop: (payload) => {
			const downloadsFolder = watchedFolders.find(
				(f) => f.label.toLowerCase() === 'downloads'
			);
			const targetFolder = downloadsFolder?.path ?? watchedFolders[0]?.path;
			if (!targetFolder) return false;
			const classified = classifyDropPayload(payload);
			const urlCount = classified.remoteUrls.length;
			console.info(
				`[recents-drop] files=${classified.localFiles.length} urls=${urlCount} text=${Boolean(classified.plainText)} dest=${targetFolder}`
			);
			if (urlCount > 0) {
				activeDownloads += urlCount;
				onDropStart?.({
					urlCount,
					destDir: targetFolder,
					firstUrl: classified.remoteUrls[0]
				});
			}
			void dispatchRecentsDrop(payload, targetFolder)
				.then((result) => {
					if (result.handled) {
						onDropFeedback?.(result);
						void refreshCounts();
					}
				})
				.finally(() => {
					if (urlCount > 0) {
						activeDownloads = Math.max(0, activeDownloads - urlCount);
					}
				});
			return true;
		}
	});
</script>

<box class="dock-item-wrap" hexpand vexpand>
	<button
		class="dock-item dock-stack-btn"
		class:active={isOpen}
		class:dock-recents-bounce={bounceActive}
		hexpand
		vexpand
		focusable
		aria-label={badgeCount > 0 ? `${stackTitle} (${badgeCount} recent)` : stackTitle}
		onclick={() => {
			unseenCount = 0;
			onOpenChange?.(!isOpen, btnRef);
		}}
		onpointerenter={() => onHoverEnter?.()}
		onpointerleave={() => onHoverLeave?.()}
		{@attach attachButton}
		{@attach attachOwnBtnRef}
		{@attach attachDrop}
	>
		<box
			class="dock-item-inner"
			orientation={isVertical ? 'horizontal' : 'vertical'}
			spacing={3}
			halign="center"
			valign="center"
		>
			{#if position === 'right'}
				<box class="dock-dots vertical" valign="center" />
			{/if}

			<overlay
				class="dock-icon-slot"
				overflow="visible"
				width-request={iconSize}
				height-request={iconSize}
				can-target={false}
				halign="center"
				valign="center"
			>
				<box width-request={iconSize} height-request={iconSize} can-target={false} />
				<fixed
					type="overlay"
					class="dock-icon-fixed"
					overflow="visible"
					can-target={false}
					halign="fill"
					valign="fill"
				>
					<box
						class="dock-icon-visual"
						can-target={false}
						halign="center"
						valign="center"
						{@attach attachVisual}
					>
						<overlay
							class="dock-stack-visual"
							overflow="visible"
							width-request={iconSize}
							height-request={iconSize}
							can-target={false}
						>
							<image
								class="dock-icon-img"
								icon-name={iconName}
								pixel-size={iconSize}
							/>
							{#if activeDownloads > 0}
								<overlay
									type="overlay"
									class="dock-recents-dl-badge"
									width-request={20}
									height-request={20}
									halign="end"
									valign="start"
									can-target={false}
								>
									<image
										class="dock-recents-dl-ring"
										file={downloadRingSvg}
										pixel-size={20}
										can-target={false}
									/>
									<image
										type="overlay"
										class="dock-recents-dl-arrow"
										icon-name="folder-download-symbolic"
										pixel-size={11}
										halign="center"
										valign="center"
										can-target={false}
									/>
								</overlay>
							{:else if badgeCount > 0}
								<label
									type="overlay"
									class="dock-stack-count-badge shell-num"
									class:dock-recents-unseen={unseenCount > 0}
									class:dock-recents-pulse={bounceActive}
									halign="end"
									valign="start"
									can-target={false}
								>
									{badgeLabel}
								</label>
							{/if}
						</overlay>
					</box>
				</fixed>
			</overlay>

			{#if position === 'bottom'}
				<box class="dock-dots horizontal" halign="center" />
			{:else if position === 'left'}
				<box class="dock-dots vertical" valign="center" />
			{/if}
		</box>
	</button>
</box>
