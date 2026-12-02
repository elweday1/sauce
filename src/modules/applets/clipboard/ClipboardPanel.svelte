<script lang="ts">
	/**
	 * Uniform Clipboard History Panel (`src/modules/applets/clipboard/ClipboardPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Search entry (`oninput`), pinned-first history list, FIXED `<CoverImage file={entry.imagePath}>`
	 *   image thumbnails, 1-click Copy, Pin/Unpin, 1-click QR Code preview (Klipper pattern via `#ui` QR),
	 *   Delete, and Wipe with explicit confirmation.
	 */
	import type { ClipboardContract, ClipboardEntry } from '#modules/clipboard-daemon/types';
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import { setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		CoverImage,
		generateQrMatrix,
		MatIcon,
		PopoverHeader,
		truncate,
		type ContextMenuItem,
		type QrMatrix
	} from '#ui';
	import { formatByteSize, getClipboardContext, type ClipboardConfig } from './index.ts';

	let {
		ctx,
		host,
		inputMode: inputModeProp,
		presentation = 'popover',
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<ClipboardConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		inputMode?: InputModeContract | null;
		config?: Partial<ClipboardConfig>;
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getClipboardContext());
	const clipboard = $derived<ClipboardContract | undefined>(
		resolvedCtx?.useOptional<ClipboardContract>('clipboard') ?? host?.registry?.useOptional<ClipboardContract>('clipboard')
	);
	const inputMode = $derived<InputModeContract | undefined>(
		inputModeProp ??
			resolvedCtx?.useOptional<InputModeContract>('input-mode') ??
			host?.registry?.useOptional<InputModeContract>('input-mode')
	);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);

	let searchText = $state('');
	let recentLimit = $state(30);
	let confirmWipe = $state(false);
	let refreshing = $state(false);

	$effect(() => {
		void searchText;
		recentLimit = 30;
	});

	// 1-click Klipper-style QR preview state
	let qrEntryId = $state<string | null>(null);
	let qrLabel = $state('');
	let qrMatrix = $state<QrMatrix | null>(null);
	let qrError = $state<string | null>(null);

	const allEntries = $derived(clipboard?.entries ?? []);

	const filteredEntries = $derived.by(() => {
		const q = searchText.trim().toLowerCase();
		if (!q) return allEntries;
		return allEntries.filter(
			(e) =>
				e.preview.toLowerCase().includes(q) ||
				(e.text ?? '').toLowerCase().includes(q) ||
				e.mime.toLowerCase().includes(q)
		);
	});

	const pinnedEntries = $derived(filteredEntries.filter((e) => Boolean(e.pinned)));
	const recentEntries = $derived(filteredEntries.filter((e) => !e.pinned));
	const visibleRecentEntries = $derived(recentEntries.slice(0, recentLimit));
	const remainingRecent = $derived(Math.max(0, recentEntries.length - visibleRecentEntries.length));
	const totalPinned = $derived(allEntries.filter((e) => Boolean(e.pinned)).length);

	function openQrForEntry(entry: ClipboardEntry) {
		if (qrEntryId === entry.id) {
			qrEntryId = null;
			qrMatrix = null;
			qrError = null;
			return;
		}
		const payload = (entry.text ?? entry.preview ?? '').trim();
		qrEntryId = entry.id;
		qrLabel = truncate(payload.replace(/\s+/g, ' '), 28);
		if (!payload) {
			qrMatrix = null;
			qrError = 'Entry has no text payload to encode.';
			return;
		}
		const mat = generateQrMatrix(payload);
		if (!mat) {
			qrMatrix = null;
			qrError = 'Clip is too long for QR preview (max ~130 bytes).';
		} else {
			qrMatrix = mat;
			qrError = null;
		}
	}

	const attachQrCanvas = setup((area: any) => {
		area.set_draw_func?.((_a: any, cr: any, w: number, h: number) => {
			const mat = qrMatrix;
			if (!mat || w <= 0 || h <= 0) return;
			const quiet = 3;
			const totalMods = mat.size + quiet * 2;
			const cell = Math.max(1, Math.floor(Math.min(w, h) / totalMods));
			const drawSize = cell * totalMods;
			const ox = Math.floor((w - drawSize) / 2);
			const oy = Math.floor((h - drawSize) / 2);

			const r = 10;
			cr.newSubPath();
			cr.arc(ox + drawSize - r, oy + r, r, -Math.PI / 2, 0);
			cr.arc(ox + drawSize - r, oy + drawSize - r, r, 0, Math.PI / 2);
			cr.arc(ox + r, oy + drawSize - r, r, Math.PI / 2, Math.PI);
			cr.arc(ox + r, oy + r, r, Math.PI, (3 * Math.PI) / 2);
			cr.closePath();
			cr.setSourceRGB(0.98, 0.98, 0.98);
			cr.fill();

			cr.setSourceRGB(0.08, 0.09, 0.11);
			for (let row = 0; row < mat.size; row++) {
				for (let col = 0; col < mat.size; col++) {
					if (mat.modules[row][col]) {
						cr.rectangle(ox + (col + quiet) * cell, oy + (row + quiet) * cell, cell, cell);
					}
				}
			}
			cr.fill();
		});
		$effect(() => {
			void qrMatrix;
			area.queue_draw?.();
		});
		return () => {
			area.set_draw_func?.(null);
		};
	});

	async function handleRefresh() {
		if (!clipboard || refreshing) return;
		refreshing = true;
		try {
			await clipboard.refresh?.();
		} finally {
			refreshing = false;
		}
	}

	async function performWipe() {
		if (!clipboard) return;
		confirmWipe = false;
		qrEntryId = null;
		qrMatrix = null;
		await clipboard.wipe();
	}

	function selectEntry(entry: ClipboardEntry) {
		if (!clipboard) return;
		void clipboard.select(entry.id);
		if (presentation === 'popover') handleClose?.();
	}

	function entryMenu(entry: ClipboardEntry): ContextMenuItem[] {
		if (!clipboard) return [];
		return [
			{
				id: 'copy',
				label: 'Copy to Clipboard',
				icon: 'content_copy',
				action: () => selectEntry(entry)
			},
			{
				id: 'pin',
				label: entry.pinned ? 'Unpin Entry' : 'Pin Entry',
				icon: entry.pinned ? 'keep_off' : 'push_pin',
				checked: Boolean(entry.pinned),
				action: () => void clipboard.togglePin(entry.id)
			},
			...(entry.kind === 'text'
				? [
						{
							id: 'qr',
							label: qrEntryId === entry.id ? 'Hide QR Code' : 'Show QR Code',
							icon: 'qr_code_2',
							checked: qrEntryId === entry.id,
							action: () => openQrForEntry(entry)
						} satisfies ContextMenuItem
					]
				: []),
			{ id: 'sep', label: '', separator: true },
			{
				id: 'del',
				label: 'Delete Entry',
				icon: 'delete',
				danger: true,
				action: () => {
					if (qrEntryId === entry.id) {
						qrEntryId = null;
						qrMatrix = null;
					}
					void clipboard.remove(entry.id);
				}
			}
		];
	}
</script>

<box
	class="clip-panel clip-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 356 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Clipboard History"
>
	<PopoverHeader
		title="Clipboard"
		subtitle={`${allEntries.length} item${allEntries.length === 1 ? '' : 's'}${totalPinned > 0 ? ` · ${totalPinned} pinned` : ''}`}
		icon="content_paste"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if clipboard}
				<button
					class="shell-icon-btn sm"
					focusable
					disabled={refreshing}
					aria-label="Refresh clipboard history"
					tooltip="Refresh"
					onclick={() => void handleRefresh()}
				>
					<MatIcon name="refresh" size={15} class={refreshing ? 'shell-spin' : ''} />
				</button>
				{#if allEntries.length > 0}
					<button
						class="shell-icon-btn sm danger"
						focusable
						aria-label="Wipe unpinned clipboard history"
						tooltip="Wipe History (keeps pinned)"
						onclick={() => (confirmWipe = !confirmWipe)}
					>
						<MatIcon name="delete_sweep" size={15} />
					</button>
				{/if}
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if !clipboard}
		<box class="shell-card" orientation="vertical" spacing={6} halign="center" margin={14}>
			<MatIcon name="content_paste_off" size={24} class="shell-muted" />
			<label class="shell-pop-sub">No clipboard provider connected</label>
		</box>
	{:else}
		<!-- WIPE CONFIRMATION CARD -->
		{#if confirmWipe}
			<box class="shell-card compact clip-confirm-card" orientation="vertical" spacing={8} accessible-role="alert">
				<box spacing={8} valign="center">
					<MatIcon name="delete_sweep" size={17} class="shell-danger-icon" />
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title">Wipe Clipboard History?</label>
						<label xalign={0} class="shell-pop-sub">
							{totalPinned > 0
								? `Clears unpinned items. Your ${totalPinned} pinned item${totalPinned === 1 ? '' : 's'} will be kept.`
								: 'Clears all items from clipboard history.'}
						</label>
					</box>
				</box>
				<box spacing={6} halign="end">
					<button class="shell-chip sm" focusable onclick={() => (confirmWipe = false)}>Cancel</button>
					<button
						class="shell-btn danger"
						focusable
						aria-label="Confirm wipe clipboard history"
						onclick={() => void performWipe()}
					>
						Wipe History
					</button>
				</box>
			</box>
		{/if}

		<!-- 1-CLICK QR CODE PREVIEW CARD (Klipper Pattern) -->
		{#if qrEntryId !== null}
			<box class="shell-card compact" orientation="vertical" spacing={8}>
				<centerbox>
					<box type="start" spacing={6} valign="center">
						<MatIcon name="qr_code_2" size={16} class="shell-primary-icon" />
						<label class="shell-pop-title" ellipsize="end" max-width-chars={24}>{qrLabel}</label>
					</box>
					<button
						type="end"
						class="shell-icon-btn sm"
						focusable
						aria-label="Close QR preview"
						onclick={() => {
							qrEntryId = null;
							qrMatrix = null;
							qrError = null;
						}}
					>
						<MatIcon name="close" size={15} />
					</button>
				</centerbox>
				{#if qrMatrix}
					<drawingarea
						{@attach attachQrCanvas}
						accessible-role="img"
						aria-label={`QR code for clipboard text: ${qrLabel}`}
						width-request={156}
						height-request={156}
						halign="center"
					/>
				{:else if qrError}
					<label class="shell-pop-sub shell-warn-icon" halign="center">{qrError}</label>
				{/if}
			</box>
		{/if}

		<!-- SEARCH ENTRY (Fixed: uses `oninput` receiving string value + tablet OSK auto-summon on focus) -->
		<searchentry
			class="shell-entry"
			hexpand
			aria-label="Search clipboard history"
			placeholder-text="Search clipboard history…"
			value={searchText}
			onfocus={() => {
				if (inputMode?.tabletMode) {
					void inputMode.showOsk?.()?.catch(() => {});
				}
			}}
			oninput={(v: string) => (searchText = v)}
		/>

		<scrolledwindow
			vexpand={presentation !== 'popover' && presentation !== 'subpage'}
			max-content-height={presentation === 'popover' || presentation === 'subpage' ? 320 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				{#if pinnedEntries.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">PINNED ({pinnedEntries.length})</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each pinnedEntries as entry (entry.id)}
								<ActionRow
									selected={qrEntryId === entry.id}
									label={`Pinned: ${truncate(entry.preview, 40)}`}
									tooltip={`${truncate(entry.preview, 120)} · Click to copy`}
									menuItems={entryMenu(entry)}
									onclick={() => selectEntry(entry)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											{#if entry.kind === 'image' && entry.imagePath}
												<!-- FIXED: `<CoverImage file={entry.imagePath}>` -->
												<CoverImage
													file={entry.imagePath}
													width={40}
													height={28}
													radius={6}
													label="Pinned clipboard image thumbnail"
												/>
											{:else}
												<MatIcon name="push_pin" size={15} class="shell-primary-icon" />
											{/if}
											<box orientation="vertical" spacing={0}>
												<label xalign={0} ellipsize="end" max-width-chars={24}>
													{entry.preview.replace(/\s+/g, ' ').trim()}
												</label>
												{#if entry.size > 0}
													<label xalign={0} class="shell-pop-sub shell-num">
														{entry.kind === 'image' ? 'Image' : 'Text'} · {formatByteSize(entry.size)}
													</label>
												{/if}
											</box>
										</box>
										{#if entry.kind === 'text'}
											<box type="end" spacing={2} valign="center">
												<button
													class="shell-micro-btn"
													class:on={qrEntryId === entry.id}
													focusable
													aria-label="Preview clipboard item as QR code"
													aria-pressed={qrEntryId === entry.id}
													tooltip="Show QR Code"
													onclick={() => openQrForEntry(entry)}
												>
													<MatIcon name="qr_code_2" size={14} />
												</button>
											</box>
										{/if}
									</centerbox>
								</ActionRow>
							{/each}
						</box>
					</box>
				{/if}

				{#if recentEntries.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">RECENT ({recentEntries.length})</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each visibleRecentEntries as entry (entry.id)}
								<ActionRow
									selected={qrEntryId === entry.id}
									label={truncate(entry.preview, 40)}
									tooltip={`${truncate(entry.preview, 120)} · Click to copy`}
									menuItems={entryMenu(entry)}
									onclick={() => selectEntry(entry)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											{#if entry.kind === 'image' && entry.imagePath}
												<!-- FIXED: `<CoverImage file={entry.imagePath}>` -->
												<CoverImage
													file={entry.imagePath}
													width={40}
													height={28}
													radius={6}
													label="Clipboard image thumbnail"
												/>
											{:else}
												<MatIcon
													name={entry.kind === 'image' ? 'image' : 'notes'}
													size={15}
													class="shell-muted"
												/>
											{/if}
											<box orientation="vertical" spacing={0}>
												<label xalign={0} ellipsize="end" max-width-chars={24}>
													{entry.preview.replace(/\s+/g, ' ').trim()}
												</label>
												{#if entry.size > 0}
													<label xalign={0} class="shell-pop-sub shell-num">
														{entry.kind === 'image' ? 'Image' : 'Text'} · {formatByteSize(entry.size)}
													</label>
												{/if}
											</box>
										</box>
										{#if entry.kind === 'text'}
											<box type="end" spacing={2} valign="center">
												<button
													class="shell-micro-btn"
													class:on={qrEntryId === entry.id}
													focusable
													aria-label="Preview clipboard item as QR code"
													aria-pressed={qrEntryId === entry.id}
													tooltip="Show QR Code"
													onclick={() => openQrForEntry(entry)}
												>
													<MatIcon name="qr_code_2" size={14} />
												</button>
											</box>
										{/if}
									</centerbox>
								</ActionRow>
							{/each}
							{#if remainingRecent > 0}
								<button
									class="shell-btn ghost"
									halign="center"
									margin-top={4}
									focusable
									aria-label={`Show more clipboard entries (${remainingRecent} remaining)`}
									onclick={() => (recentLimit += 30)}
								>
									Show more ({remainingRecent} remaining)
								</button>
							{/if}
						</box>
					</box>
				{/if}

				{#if pinnedEntries.length === 0 && recentEntries.length === 0}
					<box class="shell-card clip-empty-state" orientation="vertical" spacing={6} halign="fill">
						<MatIcon name="content_paste_off" size={26} class="shell-muted" />
						<label class="shell-pop-title" halign="center">
							{searchText.trim() ? 'No matching clips' : 'Clipboard is empty'}
						</label>
						<label class="shell-pop-sub" halign="center">
							{searchText.trim() ? 'Try another search query' : 'Copy text or images to see them here'}
						</label>
					</box>
				{/if}
			</box>
		</scrolledwindow>
	{/if}
</box>
