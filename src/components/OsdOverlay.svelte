<script lang="ts">
	import { CoverImage, MatIcon } from '../shell/index.js';
	import { osd } from '../services/osd.svelte.ts';

	let { monitor }: { monitor: unknown } = $props();

	const o = $derived(osd.current);
	const fraction = $derived(Math.max(0, Math.min(1, o.value / 100)));
	const isMedia = $derived(o.kind === 'media');
	const isMeter = $derived(o.kind === 'volume' || o.kind === 'mic' || o.kind === 'brightness');
</script>

{#if osd.visible}
	<window
		class="dms-osd-window"
		namespace="shell-osd"
		layer="overlay"
		anchor="bottom"
		layer-margin-bottom={36}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<box class="osd-window-pad">
			{#if isMedia}
				<overlay class="osd-media-capsule blur-target blur-r-16" width-request={296} height-request={62}>
					{#if o.artPath}
						<CoverImage
							type="child"
							file={o.artPath}
							width={296}
							height={62}
							radius={16}
							blur={18}
							scrim="full"
							hexpand
							vexpand
						/>
					{:else}
						<box type="child" class="osd-media-fallback-bg" hexpand vexpand />
					{/if}

					<box type="overlay" class="osd-media-scrim" spacing={11} valign="center" hexpand vexpand>
						{#if o.artPath}
							<box
								class="osd-media-art"
								width-request={40}
								height-request={40}
								hexpand={false}
								vexpand={false}
								valign="center"
							>
								<CoverImage file={o.artPath} width={40} height={40} radius={9} />
							</box>
						{:else}
							<box
								class="osd-media-glyph"
								width-request={36}
								height-request={36}
								hexpand={false}
								vexpand={false}
								valign="center"
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="music_note" size={18} />
								</box>
							</box>
						{/if}

						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label
								xalign={0}
								class="osd-media-title"
								ellipsize="end"
								width-chars={1}
								max-width-chars={21}
							>
								{o.label}
							</label>
							{#if o.subtitle}
								<label
									xalign={0}
									class="osd-media-sub"
									ellipsize="end"
									width-chars={1}
									max-width-chars={25}
								>
									{o.subtitle}
								</label>
							{/if}
						</box>

						<box
							class="osd-media-glyph"
							class:paused={o.muted}
							width-request={32}
							height-request={32}
							hexpand={false}
							vexpand={false}
							valign="center"
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name={o.icon} size={18} filled />
							</box>
						</box>
					</box>
				</overlay>
			{:else if isMeter}
				<!-- Ultra-clean minimal pill: Icon + Progress Bar + Value (zero redundant title!) -->
				<box
					class="osd-meter-pill blur-target blur-r-24"
					class:danger={o.danger}
					spacing={11}
					valign="center"
					width-request={242}
				>
					<MatIcon
						name={o.icon}
						size={18}
						class={o.danger ? 'dms-danger-icon' : 'dms-primary-icon'}
					/>
					<progressbar
						class="osd-progress"
						class:danger={o.danger}
						{fraction}
						hexpand
						valign="center"
					/>
					<label width-request={34} xalign={1} class="osd-value dms-num">
						{o.displayText ?? `${o.value}%`}
					</label>
				</box>
			{:else}
				<!-- Clean compact info pill (e.g. Power Profile) -->
				<box
					class="osd-meter-pill blur-target blur-r-24"
					class:danger={o.danger}
					spacing={9}
					valign="center"
				>
					<MatIcon
						name={o.icon}
						size={18}
						class={o.danger ? 'dms-danger-icon' : 'dms-primary-icon'}
					/>
					<label class="osd-label">{o.displayText || o.label}</label>
				</box>
			{/if}
		</box>
	</window>
{/if}