<script lang="ts">
	import { systemService } from '../../services/control.svelte.ts';
	import { displays } from '../../services/displays.svelte.ts';
	import { tabletService } from '../../services/tablet.svelte.ts';
	import { MatIcon, MaterialSlider, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
</script>

<PopoverHeader
	title="Displays & Brightness"
	subtitle="{displays.outputs.length} display{displays.outputs.length === 1 ? '' : 's'} · {systemService.brightness}% backlight"
	showBack
	{onback}
>
	{#snippet actions()}
		<button
			class="dms-icon-btn sm"
			tooltip="Refresh Displays & DDC/CI"
			onclick={() => displays.refresh(true)}
		>
			<MatIcon name="refresh" size={16} />
		</button>
	{/snippet}
</PopoverHeader>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box orientation="vertical" spacing={8} valign="start">
		{#each displays.outputs as out (out.name)}
			{@const curMode = out.modes[out.currentModeIndex]}
			{@const outBright = out.isInternal ? systemService.brightness : out.ddcBrightness}
			<box class="dms-card" orientation="vertical" spacing={8}>
				<centerbox>
					<box type="start" spacing={8} valign="center">
						<MatIcon
							name={out.isInternal ? 'laptop_mac' : 'monitor'}
							size={18}
							class={out.enabled ? 'dms-primary-icon' : 'dms-muted'}
						/>
						<box
							orientation="vertical"
							spacing={1}
							tooltip={[out.make, out.model, curMode?.label].filter(Boolean).join(' · ') || out.name}
						>
							<label xalign={0} class="dms-pop-title">{out.name}</label>
							<label xalign={0} class="dms-pop-sub dms-num" ellipsize="end" max-width-chars={24}>
								{curMode
									? `${curMode.width}×${curMode.height} · ${Math.round(curMode.refreshHz)}Hz`
									: out.model || out.make || 'Display'}
							</label>
						</box>
					</box>
					<box type="end" spacing={6} valign="center">
						{#if out.vrrSupported}
							<button
								class="dms-chip sm"
								class:on={out.vrrEnabled}
								tooltip="Toggle Variable Refresh Rate (Adaptive Sync)"
								onclick={() => displays.toggleVrr(out.name)}
							>
								VRR
							</button>
						{/if}
						<button
							class="dms-icon-btn sm"
							tooltip="Rotate Display ({out.transform}°)"
							onclick={() => displays.cycleTransform(out.name)}
						>
							<MatIcon name="screen_rotation" size={15} />
						</button>
						<button
							class="dms-chip sm"
							class:on={out.enabled}
							disabled={out.enabled && displays.enabledCount <= 1}
							tooltip={out.enabled ? 'Disable Display' : 'Enable Display'}
							onclick={() => displays.togglePower(out.name)}
						>
							{out.enabled ? 'On' : 'Off'}
						</button>
					</box>
				</centerbox>

				{#if out.enabled}
					{#if outBright !== null}
						<box spacing={8} valign="center">
							<MatIcon name="brightness_6" size={15} class="dms-primary-icon" />
							<MaterialSlider
								size="sm"
								min={5}
								max={100}
								step={1}
								wheelStep={5}
								value={outBright}
								oninput={(v: number) => displays.setOutputBrightness(out, v)}
							/>
							<label width-request={34} xalign={1} class="dms-pop-sub dms-num">{outBright}%</label>
						</box>
					{/if}

					{#if !out.isInternal && out.ddcContrast !== null}
						<box spacing={8} valign="center">
							<MatIcon name="contrast" size={15} class="dms-muted" />
							<MaterialSlider
								size="sm"
								min={0}
								max={100}
								step={1}
								wheelStep={5}
								value={out.ddcContrast}
								oninput={(v: number) => displays.setOutputContrast(out, v)}
							/>
							<label width-request={34} xalign={1} class="dms-pop-sub dms-num">{out.ddcContrast}%</label>
						</box>
					{/if}

					<centerbox>
						<box type="start" spacing={5} valign="center">
							<label class="dms-pop-sub">Scale</label>
							<button
								class="dms-icon-btn sm"
								tooltip="Decrease Scale"
								disabled={out.scale <= 0.5}
								onclick={() => displays.stepScale(out.name, -0.25)}
							>
								<MatIcon name="remove" size={14} />
							</button>
							<label width-request={42} xalign={0.5} class="dms-num">{out.scale.toFixed(2)}×</label>
							<button
								class="dms-icon-btn sm"
								tooltip="Increase Scale"
								disabled={out.scale >= 3.0}
								onclick={() => displays.stepScale(out.name, 0.25)}
							>
								<MatIcon name="add" size={14} />
							</button>
						</box>

						<box type="end" spacing={4} valign="center">
							{#each out.modes.slice(0, 4) as mode (mode.index)}
								<button
									class="dms-chip sm"
									class:on={mode.index === out.currentModeIndex}
									tooltip="Apply {mode.label}"
									onclick={() => displays.setMode(out.name, mode)}
								>
									{Math.round(mode.refreshHz)}Hz
								</button>
							{/each}
						</box>
					</centerbox>
				{/if}
			</box>
		{/each}

		<box class="dms-card" orientation="vertical" spacing={8}>
			{#if systemService.kbdDevice}
				<box spacing={8} valign="center">
					<MatIcon name="keyboard" size={16} class="dms-primary-icon" />
					<label width-request={64} xalign={0} class="dms-pop-sub">Keyboard</label>
					<MaterialSlider
						size="sm"
						min={0}
						max={100}
						step={Math.max(1, Math.round(100 / Math.max(1, systemService.kbdMax)))}
						wheelStep={34}
						value={systemService.kbdBrightness}
						oninput={(v: number) => systemService.setKbdBrightness(v)}
					/>
					<label width-request={34} xalign={1} class="dms-pop-sub dms-num">
						{systemService.kbdBrightness}%
					</label>
				</box>
			{/if}

			<box spacing={8} valign="center">
				<button
					class="dms-chip sm"
					class:on={systemService.nightMode}
					tooltip="Toggle Night Light Warmth"
					onclick={() => systemService.toggleNightMode()}
				>
					<box spacing={4} valign="center">
						<MatIcon name="nightlight" size={14} />
						<label>Night</label>
					</box>
				</button>
				<MaterialSlider
					size="sm"
					min={2500}
					max={6000}
					step={100}
					wheelStep={200}
					muted={!systemService.nightMode}
					value={systemService.nightTempK}
					oninput={(v: number) => systemService.setNightTemp(v)}
				/>
				<label width-request={44} xalign={1} class="dms-pop-sub dms-num">
					{systemService.nightTempK}K
				</label>
			</box>

			<centerbox>
				<box type="start" spacing={6} valign="center">
					{#if tabletService.hasAccelerometer}
						<button
							class="dms-chip sm"
							class:on={tabletService.autoRotate}
							tooltip="Toggle automatic screen rotation via IIO accelerometer"
							onclick={() => tabletService.toggleAutoRotate()}
						>
							<box spacing={4} valign="center">
								<MatIcon name={tabletService.autoRotate ? 'screen_rotation' : 'screen_lock_rotation'} size={14} />
								<label>Auto-Rotate</label>
							</box>
						</button>
					{/if}
					<button
						class="dms-chip sm"
						class:on={tabletService.tabletMode}
						tooltip="Enlarge top bar & touch targets for tablet / touch use"
						onclick={() => tabletService.toggleTabletMode()}
					>
						<box spacing={4} valign="center">
							<MatIcon name={tabletService.tabletMode ? 'tablet_mac' : 'touch_app'} size={14} />
							<label>Touch Mode</label>
						</box>
					</button>
				</box>
				<label type="end" class="dms-pop-sub">
					{tabletService.tabletMode ? 'Touch targets on' : 'Swipe bar ↓'}
				</label>
			</centerbox>
		</box>
	</box>
</scrolledwindow>
