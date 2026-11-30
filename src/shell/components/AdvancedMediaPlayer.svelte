<script lang="ts">
	/**
	 * Compact, Integrated Cover-Tinted Media Player (`AdvancedMediaPlayer.svelte`).
	 *
	 * Design:
	 * - Single unified compact glass card (`332px` wide!) with ambient cover-art backdrop wash
	 *   — zero clunky side-by-side bolted-on panels.
	 * - Top Hero Row: sharp `58×58` HiDPI album art + Track Title & Artist + clickable Player chip
	 *   + quick Bar Display toggle (Title & Artist vs Live Bar Lyrics) + Audio & Lyrics buttons.
	 * - Seamlessly Integrated Lyrics:
	 *   - Collapsed: ultra-compact mini-player with an optional clickable 1-line live lyric teaser
	 *     when synced lyrics are active.
	 *   - Expanded: smooth `Gtk.Revealer` glides open synchronized karaoke `LyricsView` directly
	 *     inside the same tinted card between the track header and playback controls.
	 * - Inline frosted overlay sheets (`players`, `audio`, `lyrics`) keep the card crisp & minimal.
	 */
	import { copyToClipboard, getGI } from 'svelte-gjs';
	import { formatDuration, media } from '../../services/media.svelte.ts';
	import { lyrics } from '../../services/lyrics.svelte.ts';
	import { control } from '../../services/control.svelte.ts';
	import { extractArtAccent } from '../lib/art-accent.js';
	import { normalizeTrackQuery, type LyricsProviderId } from '../lib/lyrics.js';
	import { truncate } from '../../lib/format.js';
	import MatIcon from '../../components/MatIcon.svelte';
	import MaterialSlider from '../../components/MaterialSlider.svelte';
	import ActionRow from './ActionRow.svelte';
	import BarLyricLine from './BarLyricLine.svelte';
	import WavySeekbar from './WavySeekbar.svelte';
	import LyricsView from './LyricsView.svelte';
	import CoverImage from './CoverImage.svelte';

	type SheetId = 'none' | 'players' | 'audio' | 'lyrics';

	let {
		compact = false
	}: {
		compact?: boolean;
	} = $props();

	const envSheet = getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_MEDIA_SHEET') as SheetId | null;
	let sheet = $state<SheetId>(
		envSheet && ['none', 'players', 'audio', 'lyrics'].includes(envSheet) ? envSheet : 'none'
	);
	let previewSec = $state<number | null>(null);

	const m = $derived(media.current);
	const c = $derived(control.current);
	const clean = $derived(normalizeTrackQuery({ title: m.title, artist: m.artist, album: m.album }));
	const accent = $derived(extractArtAccent(m.artPath));
	const accentRgb = $derived<[number, number, number]>([accent.r, accent.g, accent.b]);
	const accentRgb2 = $derived<[number, number, number]>([accent.r2, accent.g2, accent.b2]);
	const shownPos = $derived(previewSec !== null ? previewSec : m.positionSec);

	const displayPlayerName = $derived.by(() => {
		const raw = (m.player || 'Player').replace(/\.instance\d+$/i, '').trim();
		if (!raw) return 'Player';
		return raw.charAt(0).toUpperCase() + raw.slice(1);
	});
	const cardW = $derived(compact ? 316 : 324);
	const lyricsH = $derived(compact ? 148 : 158);
	const showLyrics = $derived(lyrics.lyricsOpen && sheet === 'none');
	const showTeaser = $derived(
		!lyrics.lyricsOpen && sheet === 'none' && lyrics.synced && (m.playing || m.isDemo)
	);

	const lyricsProviders = $derived<Array<{ id: LyricsProviderId; label: string; subtitle: string; icon: string }>>([
		{ id: 'auto', label: 'Auto (Recommended)', subtitle: 'BetterLyrics → LyricsPlus → LRCLIB', icon: 'auto_awesome' },
		{ id: 'betterlyrics', label: 'BetterLyrics', subtitle: 'Apple Music word-synced karaoke', icon: 'lyrics' },
		{ id: 'lyricsplus', label: 'LyricsPlus', subtitle: 'Word & syllable synced + duets', icon: 'graphic_eq' },
		{ id: 'lrclib', label: 'LRCLIB', subtitle: 'Community synced & plain lyrics', icon: 'subtitles' },
		...(m.trackUrl.startsWith('file://')
			? [{ id: 'sidecar' as LyricsProviderId, label: 'Local Sidecar (.lrc)', subtitle: 'Read .lrc next to local audio file', icon: 'description' }]
			: [])
	]);

	function toggleSheet(target: Exclude<SheetId, 'none'>) {
		if (sheet === target) {
			sheet = 'none';
		} else {
			sheet = target;
			if (target === 'audio') control.refreshDetails();
		}
	}

	const volIcon = $derived(
		c.muted || c.volume === 0
			? 'volume_off'
			: c.volume < 35
				? 'volume_mute'
				: c.volume < 70
					? 'volume_down'
					: 'volume_up'
	);

	// Fetch lyrics automatically while player popover is open so integrated teaser/drawer is instant
	$effect(() => {
		void m.active;
		void m.title;
		void m.artist;
		void lyrics.lyricsOpen;
		if (m.active) {
			media.setPositionSyncWanted(true);
			lyrics.ensureLoaded();
		}
	});
</script>

{#if m.active}
	<overlay class="mp-card" width-request={cardW}>
		<!-- Ambient Blurred/Dimmed Album Cover Wash Edge-to-Edge across the Popover -->
		<CoverImage
			type="child"
			file={m.artPath}
			width={cardW}
			height={showLyrics ? 336 : showTeaser ? 198 : 168}
			radius={15}
			blur={14}
			scrim="full"
			hexpand
			vexpand
		/>

		<box
			type="overlay"
			class="mp-tint-layer"
			orientation="vertical"
			spacing={0}
			width-request={cardW}
			halign="fill"
			valign="fill"
		>
			{#if sheet === 'none'}
				<!-- Ultra-Clean Compact Track Header (Cover + Title/Artist + Subtle Ghost Icons) -->
				<box class="mp-header" spacing={11} valign="center">
					<box
						class="mp-art-thumb"
						width-request={50}
						height-request={50}
						hexpand={false}
						vexpand={false}
						valign="center"
					>
						<CoverImage file={m.artPath} width={50} height={50} radius={9} />
					</box>

					<box orientation="vertical" spacing={2} hexpand valign="center">
						<label
							xalign={0}
							class="mp-title"
							ellipsize="end"
							width-chars={1}
							max-width-chars={18}
						>
							{clean.title || 'Unknown Track'}
						</label>
						<label
							xalign={0}
							class="mp-artist"
							ellipsize="end"
							width-chars={1}
							max-width-chars={21}
						>
							{[clean.artist, clean.album].filter(Boolean).join(' · ') || 'Unknown Artist'}
						</label>
					</box>

					<box spacing={2} valign="center">
						{#if showLyrics}
							<button
								class="mp-hdr-icon-btn"
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								valign="center"
								tooltip="Lyrics source ({lyrics.provider})"
								onclick={() => toggleSheet('lyrics')}
							>
								<MatIcon name="tune" size={15} />
							</button>
						{/if}
						<button
							class="mp-hdr-icon-btn"
							class:on={lyrics.barLyricsEnabled}
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							valign="center"
							tooltip={lyrics.barLyricsEnabled
								? 'Bar: Live Lyrics · Click to show Title & Artist'
								: 'Bar: Title & Artist · Click to show Live Lyrics'}
							onclick={() => lyrics.toggleBarLyrics()}
						>
							<MatIcon name="subtitles" size={15} />
						</button>
						{#if m.players.length > 1}
							<button
								class="mp-hdr-icon-btn"
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								valign="center"
								tooltip="Switch player ({displayPlayerName})"
								onclick={() => toggleSheet('players')}
							>
								<MatIcon name="queue_music" size={15} />
							</button>
						{/if}
					</box>
				</box>

				<!-- Clickable 1-Line Live Lyric Teaser (when lyrics drawer is collapsed & synced lyrics exist) -->
				<revealer
					reveal-child={showTeaser}
					transition-type="slide-down"
					transition-duration={180}
				>
					<button
						class="mp-lyric-teaser"
						tooltip="Expand synchronized lyrics"
						onclick={() => lyrics.setLyricsOpen(true)}
					>
						<box spacing={7} valign="center" hexpand>
							<MatIcon name="lyrics" size={13} class="dms-primary-icon" />
							<box hexpand valign="center">
								<BarLyricLine
									groups={lyrics.groups}
									playing={m.playing}
									maxWidth={cardW - 116}
									{accentRgb}
									fallbackText="Tap to open lyrics"
									getTime={() => media.getExactPosition()}
								/>
							</box>
							<MatIcon name="keyboard_arrow_down" size={14} class="dms-muted" />
						</box>
					</button>
				</revealer>

				<!-- Seamlessly Integrated Karaoke Lyrics Stage (100% unobstructed text!) -->
				<revealer
					reveal-child={showLyrics}
					transition-type="slide-down"
					transition-duration={220}
				>
					<box class="mp-lyrics-stage" height-request={lyricsH} hexpand>
						<LyricsView
							status={lyrics.state}
							groups={lyrics.groups}
							plainLines={lyrics.plainLines}
							syncKind={lyrics.syncKind}
							attributionName={lyrics.attributionName}
							playing={m.playing}
							canSeek={m.canSeek}
							getTime={() => media.getExactPosition()}
							{accentRgb}
							{accentRgb2}
							onseek={(t) => media.seek(t)}
							onretry={() => lyrics.retry()}
						/>
					</box>
				</revealer>

				<!-- Compact Unified Playback & Utility Deck -->
				<box class="mp-deck" orientation="vertical" spacing={10}>
					{#if m.lengthSec > 0}
						<box orientation="vertical" spacing={2}>
							<WavySeekbar
								value={shownPos}
								max={m.lengthSec}
								playing={m.playing}
								canSeek={m.canSeek}
								{accentRgb}
								getTime={() => media.getExactPosition()}
								onpreview={(s) => (previewSec = s)}
								onseek={(s) => media.seek(s)}
							/>
							<centerbox margin-start={3} margin-end={3}>
								<label type="start" class="dms-cover-time dms-num">{formatDuration(shownPos)}</label>
								<label type="end" class="dms-cover-time dms-num">{formatDuration(m.lengthSec)}</label>
							</centerbox>
						</box>
					{/if}

					<centerbox>
						<!-- Left: Audio & Output -->
						<box type="start" spacing={2} valign="center">
							<button
								class="mp-ghost-btn"
								width-request={30}
								height-request={30}
								hexpand={false}
								vexpand={false}
								tooltip="Volume & Output ({c.muted ? 'Muted' : `${c.volume}%`}) · Scroll to adjust"
								onclick={() => toggleSheet('audio')}
								onscroll={({ dy }: { dy: number }) => {
									if (dy < 0) control.stepVolume(5);
									else if (dy > 0) control.stepVolume(-5);
								}}
							>
								<MatIcon name={volIcon} size={16} />
							</button>
							<button
								class="mp-ghost-btn"
								class:on={m.shuffle}
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								tooltip="Shuffle: {m.shuffle ? 'On' : 'Off'}"
								onclick={() => media.toggleShuffle()}
							>
								<MatIcon name="shuffle" size={15} />
							</button>
						</box>

						<!-- Center: Transport Controls -->
						<box type="center" spacing={6} valign="center">
							<button
								class="mp-ghost-btn"
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								tooltip="Previous"
								onclick={() => media.previous()}
							>
								<MatIcon name="skip_previous" size={20} filled />
							</button>

							<button
								class="mp-play-btn"
								class:playing={m.playing}
								width-request={38}
								height-request={38}
								hexpand={false}
								vexpand={false}
								tooltip={m.playing ? 'Pause' : 'Play'}
								onclick={() => media.playPause()}
							>
								<MatIcon name={m.playing ? 'pause' : 'play_arrow'} size={20} filled />
							</button>

							<button
								class="mp-ghost-btn"
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								tooltip="Next"
								onclick={() => media.next()}
							>
								<MatIcon name="skip_next" size={20} filled />
							</button>
						</box>

						<!-- Right: Repeat + Integrated Lyrics Toggle -->
						<box type="end" spacing={2} valign="center">
							<button
								class="mp-ghost-btn"
								class:on={m.loop !== 'None'}
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								tooltip="Repeat: {m.loop}"
								onclick={() => media.cycleLoop()}
							>
								<MatIcon name={m.loop === 'Track' ? 'repeat_one' : 'repeat'} size={15} />
							</button>
							<button
								class="mp-ghost-btn"
								class:on={lyrics.lyricsOpen}
								width-request={30}
								height-request={30}
								hexpand={false}
								vexpand={false}
								tooltip={lyrics.lyricsOpen ? 'Hide Lyrics' : 'Show Integrated Lyrics'}
								onclick={() => lyrics.toggleLyricsOpen()}
							>
								<MatIcon name="lyrics" size={16} />
							</button>
						</box>
					</centerbox>
				</box>
			{:else}
				<!-- Clean Inline Frosted Sheet (Players / Audio / Lyrics Source) -->
				<box class="mp-sheet" orientation="vertical" spacing={8} hexpand vexpand>
					<box spacing={6} valign="center">
						<button
							class="mp-mini-icon-btn"
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							tooltip="Back"
							onclick={() => (sheet = 'none')}
						>
							<MatIcon name="arrow_back" size={15} />
						</button>
						<label hexpand xalign={0} class="dms-pop-title">
							{sheet === 'players' ? 'Players' : sheet === 'audio' ? 'Audio & Output' : 'Lyrics Source'}
						</label>
						{#if sheet === 'lyrics'}
							<button
								class="mp-mini-icon-btn"
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								tooltip="Retry lyrics"
								onclick={() => lyrics.retry()}
							>
								<MatIcon name="refresh" size={15} />
							</button>
						{/if}
					</box>

					{#if sheet === 'players'}
						<scrolledwindow height-request={152} vscrollbar-policy="automatic" hscrollbar-policy="never">
							<box orientation="vertical" spacing={4}>
								{#each m.players as pName (pName)}
									{@const isCur = pName === m.player}
									{@const isPinned = pName === m.pinnedPlayer}
									<ActionRow
										active={isCur}
										tooltip="Click to switch player"
										menuItems={[
											{
												id: 'pin',
												label: isPinned ? 'Unpin Player' : 'Pin Preferred Player',
												icon: 'push_pin',
												checked: isPinned,
												action: () => media.togglePinPlayer(pName)
											},
											{
												id: 'copy',
												label: 'Copy Player Name',
												icon: 'content_copy',
												action: () => copyToClipboard(pName)
											}
										]}
										onclick={() => {
											media.selectPlayer(pName);
											sheet = 'none';
										}}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon
													name={isCur ? 'graphic_eq' : 'music_note'}
													size={15}
													class={isCur ? 'dms-primary-icon' : 'dms-muted'}
												/>
												<label xalign={0} ellipsize="end" max-width-chars={18}>{pName}</label>
											</box>
											<box type="end" spacing={4} valign="center">
												{#if isPinned}
													<MatIcon name="push_pin" size={13} class="dms-primary-icon" />
												{/if}
												{#if isCur}
													<MatIcon name="check" size={14} class="dms-primary-icon" />
												{/if}
											</box>
										</centerbox>
									</ActionRow>
								{/each}
							</box>
						</scrolledwindow>
					{:else if sheet === 'audio'}
						<box class="dms-card compact" spacing={8} valign="center">
							<button class="dms-micro-btn" tooltip="Mute" onclick={() => control.toggleMute()}>
								<MatIcon name={volIcon} size={16} class={c.muted ? 'dms-muted' : 'dms-primary-icon'} />
							</button>
							<MaterialSlider
								value={c.volume}
								min={0}
								max={100}
								disabled={c.muted}
								onchange={(v) => control.setVolume(v)}
							/>
							<label width-request={34} xalign={1} class="dms-pop-sub dms-num">
								{c.muted ? 'Off' : `${c.volume}%`}
							</label>
						</box>

						<scrolledwindow height-request={118} vscrollbar-policy="automatic" hscrollbar-policy="never">
							<box orientation="vertical" spacing={3}>
								{#each c.sinks as sink (sink.id)}
									<button
										class="dms-list-btn"
										class:active={sink.isDefault}
										onclick={() => {
											control.setDefaultSink(sink.id);
											sheet = 'none';
										}}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon
													name={sink.name.toLowerCase().includes('head') ? 'headphones' : 'speaker'}
													size={15}
													class={sink.isDefault ? 'dms-primary-icon' : 'dms-muted'}
												/>
												<label xalign={0} ellipsize="end" max-width-chars={22}>{sink.name}</label>
											</box>
											{#if sink.isDefault}
												<box type="end" valign="center">
													<MatIcon name="check" size={14} class="dms-primary-icon" />
												</box>
											{/if}
										</centerbox>
									</button>
								{/each}
							</box>
						</scrolledwindow>
					{:else if sheet === 'lyrics'}
						<scrolledwindow height-request={156} vscrollbar-policy="automatic" hscrollbar-policy="never">
							<box orientation="vertical" spacing={3}>
								{#each lyricsProviders as prov (prov.id)}
									<button
										class="dms-list-btn"
										class:active={lyrics.provider === prov.id}
										onclick={() => {
											lyrics.setProvider(prov.id);
											sheet = 'none';
										}}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon
													name={prov.icon}
													size={15}
													class={lyrics.provider === prov.id ? 'dms-primary-icon' : 'dms-muted'}
												/>
												<box orientation="vertical" spacing={1}>
													<label xalign={0}>{prov.label}</label>
													<label xalign={0} class="dms-pop-sub" ellipsize="end" max-width-chars={26}>
														{prov.subtitle}
													</label>
												</box>
											</box>
											{#if lyrics.provider === prov.id}
												<box type="end" valign="center">
													<MatIcon name="check" size={14} class="dms-primary-icon" />
												</box>
											{/if}
										</centerbox>
									</button>
								{/each}
							</box>
						</scrolledwindow>
					{/if}
				</box>
			{/if}
		</box>
	</overlay>
{:else}
	<box
		class="dms-card"
		orientation="vertical"
		spacing={8}
		halign="center"
		valign="center"
		width-request={compact ? 324 : 300}
	>
		<box orientation="vertical" spacing={6} halign="center" margin={22}>
			<box class="cc-icon-badge" width-request={42} height-request={42} halign="center" valign="center">
				<box hexpand vexpand halign="center" valign="center">
					<MatIcon name="music_off" size={20} class="dms-muted" />
				</box>
			</box>
			<label class="dms-pop-title">No Media Playing</label>
			<label class="dms-pop-sub">Start playback in Spotify, YouTube, or any MPRIS player</label>
		</box>
	</box>
{/if}
