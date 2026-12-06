<script lang="ts">
	/**
	 * Universal Detail & Split-Pane Metadata Renderer (`src/modules/launcher/views/DetailView.svelte`).
	 *
	 * Renders both standalone `IRDetailView` and `List.Item.Detail` split panes:
	 * - Safe Markdown blocks (headings, Pango paragraphs, code blocks, quotes, lists, images)
	 * - Metadata sidebar / footer (`Label`, `Link`, `TagList`, `Separator`)
	 */
	import { openUriInAppScope } from '../app-scope.ts';
	import { CoverImage, MatIcon } from '#ui';
	import { resolveIRColor } from '../icons.ts';
	import type { IRMetadataItem } from '../ir.ts';
	import { parseMarkdownBlocks } from '../markdown.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	let {
		markdown = '',
		metadata = [],
		isLoading = false,
		compact = false,
		assetDir,
		onTagAction
	}: {
		markdown?: string;
		metadata?: ReadonlyArray<IRMetadataItem>;
		isLoading?: boolean;
		compact?: boolean;
		assetDir?: string;
		onTagAction?: (handlerId?: string, onAction?: () => void) => void;
	} = $props();

	const blocks = $derived(parseMarkdownBlocks(markdown ?? ''));
	const hasMetadata = $derived((metadata?.length ?? 0) > 0);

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
							{#if block.lang}
								<label class="lnch-md-code-lang" label={block.lang} xalign={0} />
							{/if}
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
						{#if block.src.startsWith('/') || block.src.startsWith('file://')}
							<CoverImage
								file={block.src.replace(/^file:\/\//, '')}
								width={compact ? 260 : 340}
								height={160}
								radius={8}
							/>
						{:else}
							<LauncherIcon icon={block.src} size={compact ? 140 : 180} {assetDir} radius={8} />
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
			height-request={compact ? 140 : -1}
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
										ellipsize="end"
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
								{/each}
							</flowbox>
						</box>
					{/if}
				{/each}
			</box>
		</scrolledwindow>
	{/if}
</box>
