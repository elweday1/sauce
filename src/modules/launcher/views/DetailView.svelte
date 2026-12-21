<script lang="ts">
	/**
	 * Universal Detail & Split-Pane Metadata Renderer (`src/modules/launcher/views/DetailView.svelte`).
	 *
	 * Renders both standalone `IRDetailView` and `List.Item.Detail` split panes:
	 * - Safe Markdown blocks (headings, Pango paragraphs, code blocks, quotes, lists, images)
	 * - Metadata sidebar / footer (`Label`, `Link`, `TagList`, `Separator`)
	 */
	import { clipboard } from '#sys/desktop';
	import { existsSync } from '#sys/fs';
	import { openUriInAppScope } from '../app-scope.ts';
	import { CoverImage, MatIcon } from '#ui';
	import { resolveIRColor } from '../icons.ts';
	import type { IRMetadataItem } from '../ir.ts';
	import { parseMarkdownBlocks } from '../markdown.ts';
	import { parseColorSwatch } from '../unified.svelte.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	let {
		markdown = '',
		metadata = [],
		isLoading = false,
		compact = false,
		assetDir,
		maxImageWidth,
		primaryActionLabel,
		primaryActionShortcut,
		onPrimaryAction,
		onTagAction
	}: {
		markdown?: string;
		metadata?: ReadonlyArray<IRMetadataItem>;
		isLoading?: boolean;
		compact?: boolean;
		assetDir?: string;
		maxImageWidth?: number;
		primaryActionLabel?: string;
		primaryActionShortcut?: string;
		onPrimaryAction?: () => void;
		onTagAction?: (handlerId?: string, onAction?: () => void) => void;
	} = $props();

	const blocks = $derived(parseMarkdownBlocks(markdown ?? ''));
	const hasMetadata = $derived((metadata?.length ?? 0) > 0);
	let copiedKey = $state<string | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;

	const colorSwatch = $derived.by(() => {
		for (const item of metadata ?? []) {
			if (item.kind !== 'label') continue;
			const titleLower = item.title.toLowerCase();
			if (
				titleLower === 'color' ||
				titleLower === 'swatch' ||
				titleLower === 'hex' ||
				titleLower === 'rgb' ||
				titleLower === 'hsl'
			) {
				const raw = typeof item.text === 'string' ? item.text : item.text?.value;
				const parsed = raw ? parseColorSwatch(raw) : null;
				if (parsed) return parsed;
				if (typeof item.text === 'object' && item.text?.color) {
					const fromTint = parseColorSwatch(item.text.color);
					if (fromTint) return fromTint;
				}
			}
		}
		for (const block of blocks) {
			if (block.kind === 'code') {
				const parsed = parseColorSwatch(block.text.trim());
				if (parsed) return parsed;
			}
		}
		return null;
	});

	$effect(() => {
		return () => {
			if (copiedTimer !== null) {
				clearTimeout(copiedTimer);
				copiedTimer = null;
			}
		};
	});

	function copySnippet(text: string, key: string) {
		clipboard.writeText(text);
		copiedKey = key;
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => {
			copiedKey = null;
			copiedTimer = null;
		}, 1200);
	}

	function openExternalLink(target: string) {
		if (!target) return;
		openUriInAppScope(target);
	}
</script>

<box
	class="lnch-detail-root"
	class:compact
	orientation={compact ? 'vertical' : 'horizontal'}
	spacing={12}
	hexpand={true}
	vexpand={true}
>
	<scrolledwindow
		class="lnch-detail-scroll"
		hexpand={true}
		vexpand={true}
		hscrollbar-policy="never"
		vscrollbar-policy="automatic"
	>
		<box class="lnch-detail-body" orientation="vertical" spacing={8} hexpand={true}>
			{#if colorSwatch}
				<box class="lnch-color-swatch-card" orientation="horizontal" spacing={10} valign="center" hexpand={true}>
					<box
						class="lnch-color-swatch-box"
						width-request={42}
						height-request={42}
						style={`background: ${colorSwatch.css};`}
					/>
					<box orientation="vertical" spacing={2} hexpand={true} valign="center">
						<label class="lnch-color-swatch-hex" label={colorSwatch.hex} xalign={0} ellipsize="end" />
						<label class="muted lnch-color-swatch-sub" label={colorSwatch.rgb} xalign={0} ellipsize="end" />
					</box>
					<button
						class="lnch-md-code-copy"
						tooltip="Copy Hex"
						aria-label="Copy color hex"
						onclick={() => copySnippet(colorSwatch.hex, 'swatch')}
					>
						<MatIcon name={copiedKey === 'swatch' ? 'check' : 'content_copy'} size={14} />
					</button>
				</box>
			{/if}
			{#if isLoading && blocks.length === 0}
				<box class="lnch-empty-inline" orientation="horizontal" spacing={8} valign="center">
					<spinner spinning={true} />
					<label class="muted" label="Loading detail…" />
				</box>
			{:else if blocks.length === 0 && !hasMetadata}
				<label class="muted" label="No preview available" halign="start" />
			{:else}
				{#each blocks as block, i (`b-${i}`)}
					{#if block.kind === 'heading'}
						<label
							class={block.level === 1
								? 'lnch-md-h1'
								: block.level === 2
									? 'lnch-md-h2'
									: 'lnch-md-h3'}
							label={block.pango}
							use-markup={true}
							wrap={true}
							selectable={true}
							xalign={0}
							halign="fill"
							hexpand={true}
						/>
					{:else if block.kind === 'paragraph'}
						<label
							class="lnch-md-p"
							label={block.pango}
							use-markup={true}
							wrap={true}
							selectable={true}
							xalign={0}
							halign="fill"
							hexpand={true}
						/>
					{:else if block.kind === 'code'}
						<box class="lnch-md-code-box" orientation="vertical" spacing={4} hexpand={true}>
							<box class="lnch-md-code-header" orientation="horizontal" spacing={6} valign="center" hexpand={true}>
								<label
									class="lnch-md-code-lang"
									label={block.lang || 'Snippet'}
									xalign={0}
									hexpand={true}
								/>
								<button
									class="lnch-md-code-copy"
									tooltip="Copy snippet"
									aria-label="Copy code snippet"
									onclick={() => copySnippet(block.text, `code-${i}`)}
								>
									<MatIcon name={copiedKey === `code-${i}` ? 'check' : 'content_copy'} size={13} />
								</button>
							</box>
							<label
								class="lnch-md-code"
								label={block.text}
								wrap={true}
								selectable={true}
								xalign={0}
								halign="fill"
								hexpand={true}
							/>
						</box>
					{:else if block.kind === 'quote'}
						<box class="lnch-md-quote" orientation="horizontal" hexpand={true}>
							<label
								class="lnch-md-quote-text"
								label={block.pango}
								use-markup={true}
								wrap={true}
								selectable={true}
								xalign={0}
								hexpand={true}
							/>
						</box>
					{:else if block.kind === 'list'}
						<box class="lnch-md-list" orientation="vertical" spacing={4} hexpand={true}>
							{#each block.items as item, idx (`li-${idx}`)}
								<box orientation="horizontal" spacing={6} hexpand={true} valign="start">
									<label
										class="muted"
										label={block.ordered ? `${idx + 1}.` : '•'}
										valign="start"
									/>
									<label
										class="lnch-md-p"
										label={item}
										use-markup={true}
										wrap={true}
										selectable={true}
										xalign={0}
										hexpand={true}
									/>
								</box>
							{/each}
						</box>
					{:else if block.kind === 'image'}
						{@const imgW = maxImageWidth ?? (compact ? 280 : 340)}
						{@const imgH = compact ? 140 : 180}
						{#if block.src.startsWith('/') || block.src.startsWith('file://')}
							{@const localImg = block.src.replace(/^file:\/\//, '')}
							{#if existsSync(localImg)}
								<CoverImage
									file={localImg}
									width={imgW}
									height={160}
									radius={8}
								/>
							{:else}
								<label class="muted" label="Image preview unavailable" xalign={0} />
							{/if}
						{:else}
							<LauncherIcon
								icon={block.src}
								size={Math.min(imgW, imgH)}
								width={imgW}
								height={imgH}
								{assetDir}
								radius={8}
							/>
						{/if}
					{:else if block.kind === 'hr'}
						<separator orientation="horizontal" hexpand={true} />
					{/if}
				{/each}
			{/if}
		</box>
	</scrolledwindow>

	{#if hasMetadata}
		<separator orientation={compact ? 'horizontal' : 'vertical'} />
		<scrolledwindow
			class="lnch-meta-scroll"
			width-request={compact ? -1 : 220}
			max-content-height={compact ? 170 : -1}
			propagate-natural-height={compact}
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
		>
			<box class="lnch-meta-list" orientation="vertical" spacing={6} hexpand={true}>
				{#each metadata as item, idx (`m-${idx}`)}
					{#if item.kind === 'separator'}
						<separator orientation="horizontal" hexpand={true} />
					{:else if item.kind === 'label'}
						{@const textVal = typeof item.text === 'string' ? item.text : item.text?.value}
						{@const textColor =
							typeof item.text === 'object' ? resolveIRColor(item.text?.color) : undefined}
						<box class="lnch-meta-row" orientation="horizontal" spacing={8} hexpand={true} valign="center">
							<label class="lnch-meta-key" label={item.title} xalign={0} ellipsize="end" />
							<box orientation="horizontal" spacing={4} hexpand={true} halign="end" valign="center">
								{#if item.icon}
									<LauncherIcon icon={item.icon} size={14} {assetDir} />
								{/if}
								{#if textVal}
									<label
										class="lnch-meta-val"
										label={textVal}
										style={textColor ? `color: ${textColor};` : undefined}
										ellipsize={item.title === 'Path' || item.title === 'Location' || item.title === 'File'
											? 'middle'
											: 'end'}
										selectable={true}
										xalign={1}
									/>
								{/if}
							</box>
						</box>
					{:else if item.kind === 'link'}
						<box class="lnch-meta-row" orientation="horizontal" spacing={8} hexpand={true} valign="center">
							<label class="lnch-meta-key" label={item.title} xalign={0} ellipsize="end" />
							<button
								class="lnch-meta-link"
								tooltip={item.target}
								aria-label={item.text}
								halign="end"
								hexpand={true}
								onclick={() => openExternalLink(item.target)}
							>
								<box orientation="horizontal" spacing={4} valign="center">
									<label label={item.text} ellipsize="end" />
									<MatIcon name="open_in_new" size={12} />
								</box>
							</button>
						</box>
					{:else if item.kind === 'tagList'}
						<box class="lnch-meta-tags-row" orientation="vertical" spacing={4} hexpand={true}>
							<label class="lnch-meta-key" label={item.title} xalign={0} />
							<flowbox
								selection-mode="none"
								homogeneous={false}
								column-spacing={4}
								row-spacing={4}
								max-children-per-line={6}
								hexpand={true}
							>
								{#each item.tags as tag, tIdx (`t-${tIdx}`)}
									{@const tagColor = resolveIRColor(tag.color)}
									{#if tag.onAction || tag.handlerId}
										<button
											class="lnch-meta-tag"
											aria-label={tag.text}
											style={tagColor ? `border-color: ${tagColor}; color: ${tagColor};` : undefined}
											onclick={() => onTagAction?.(tag.handlerId, tag.onAction)}
										>
											<box orientation="horizontal" spacing={4} valign="center">
												{#if tag.icon}
													<LauncherIcon icon={tag.icon} size={12} {assetDir} />
												{/if}
												<label label={tag.text} />
											</box>
										</button>
									{:else}
										<box
											class="lnch-meta-tag"
											orientation="horizontal"
											spacing={4}
											valign="center"
											style={tagColor ? `border-color: ${tagColor}; color: ${tagColor};` : undefined}
										>
											{#if tag.icon}
												<LauncherIcon icon={tag.icon} size={12} {assetDir} />
											{/if}
											<label label={tag.text} />
										</box>
									{/if}
								{/each}
							</flowbox>
						</box>
					{/if}
				{/each}
			</box>
		</scrolledwindow>
	{/if}
	{#if compact && onPrimaryAction && primaryActionLabel}
		<box class="lnch-detail-quickbar" orientation="horizontal" spacing={8} valign="center" hexpand={true}>
			<box hexpand={true} />
			<button
				class="lnch-detail-primary-btn"
				aria-label={primaryActionLabel}
				onclick={onPrimaryAction}
			>
				<box orientation="horizontal" spacing={6} valign="center">
					<label class="lnch-detail-primary-label" label={primaryActionLabel} />
					{#if primaryActionShortcut}
						<label class="lnch-kbd-badge" label={primaryActionShortcut} />
					{/if}
				</box>
			</button>
		</box>
	{/if}
</box>
