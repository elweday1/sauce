<script lang="ts">
	import { animatePopover, copyToClipboard, setup } from 'svelte-gjs';
	import { middleClick } from '../lib/gestures.js';
	import {
		BatteryHistoryChart,
		ContextMenu,
		MatIcon,
		RadialGauge,
		SegmentedControl,
		loadBatteryHistory,
		shouldAutoOpen,
		type BatteryHistoryData,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '../shell/index.js';
	import { batteryService, type PowerProfileName } from '../services/battery.svelte.ts';
	import { z13 } from '../services/z13ctl.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';
	import { control } from '../services/control.svelte.ts';

	let ctxMenu: ContextMenuApi | null = null;
	let openCount = $state(0);
	let history = $state<BatteryHistoryData>({ samples: [], rangeStart: 0, rangeEnd: 1 });
	const b = $derived(batteryService.current);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr-prof', label: 'Power Profile', section: true },
		{
			id: 'ps',
			label: 'Power Saver',
			icon: 'eco',
			checked: b.powerProfile === 'power-saver',
			action: () => batteryService.setProfile('power-saver')
		},
		{
			id: 'bal',
			label: 'Balanced',
			icon: 'balance',
			checked: b.powerProfile === 'balanced',
			action: () => batteryService.setProfile('balanced')
		},
		{
			id: 'perf',
			label: 'Performance',
			icon: 'bolt',
			checked: b.powerProfile === 'performance',
			action: () => batteryService.setProfile('performance')
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'copy',
			label: 'Copy Battery Status',
			icon: 'content_copy',
			action: () =>
				copyToClipboard(
					`Battery ${b.percentage}% (${b.status}${b.timeRemaining ? `, ${b.timeRemaining}` : ''}${b.powerWatts > 0 ? `, ${b.powerWatts}W` : ''})`
				)
		},
		{
			id: 'settings',
			label: 'Power Settings',
			icon: 'settings',
			action: () => control.openSettings()
		}
	]);

	const isLow = $derived(b.present && !b.charging && b.percentage <= 20 && b.percentage > 10);
	const isCritical = $derived(b.present && !b.charging && b.percentage <= 10);

	const powerLabel = $derived(
		b.powerWatts > 0
			? b.charging
				? `+${b.powerWatts.toFixed(1)} W charging`
				: `${b.powerWatts.toFixed(1)} W draw`
			: b.charging
				? 'On AC power'
				: 'Idle power'
	);

	const gaugeColor = $derived<[number, number, number]>(
		b.charging
			? [0.56, 0.82, 0.96]
			: isCritical
				? [0.92, 0.25, 0.3]
				: isLow
					? [0.86, 0.63, 0.11]
					: [0.76, 0.85, 0.94]
	);

	const PROFILES: Array<SegmentOption<PowerProfileName>> = [
		{ id: 'power-saver', label: 'Saver', icon: 'eco' },
		{ id: 'balanced', label: 'Balanced', icon: 'balance' },
		{ id: 'performance', label: 'Perf', icon: 'bolt' }
	];
	const autoOpen = shouldAutoOpen('battery');
	const attachAuto = setup((w: any) => {
		const unregister = popouts.register('battery', {
			open: () => { if (!w.get_visible?.()) w.popup?.(); },
			close: () => w.popdown?.(),
			isOpen: () => Boolean(w.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => w.popup?.(), 550) : null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});
</script>

{#if b.present}
	<menubutton
		{@attach middleClick(() => batteryService.cycleProfile())}
		class="dms-pill"
		class:warn={isLow}
		class:danger={isCritical}
		tooltip="Battery: {b.percentage}% · {b.status}{b.timeRemaining ? ` (${b.timeRemaining})` : ''} (Scroll: Brightness · Middle-click: Profile · Right-click: Menu)"
		onscroll={({ dy }: { dy: number }) => {
			if (dy < 0) control.stepBrightness(5);
			else if (dy > 0) control.stepBrightness(-5);
		}}
		onrightclick={() => ctxMenu?.open()}
	>
		<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
		<box spacing={4} valign="center">
			<MatIcon
				name={b.charging
					? 'battery_charging_full'
					: b.percentage >= 90
						? 'battery_full'
						: b.percentage >= 70
							? 'battery_5_bar'
							: b.percentage >= 50
								? 'battery_4_bar'
								: b.percentage >= 30
									? 'battery_3_bar'
									: b.percentage >= 15
										? 'battery_2_bar'
										: 'battery_1_bar'}
				size={16}
				class={isCritical ? 'dms-danger-icon' : isLow ? 'dms-warn-icon' : b.charging ? 'dms-primary-icon' : ''}
			/>
			<label class="dms-num" width-chars={4} xalign={1}>{b.percentage}%</label>
		</box>

		<popover
			{@attach animatePopover()}
			{@attach attachAuto}
			autohide={!autoOpen}
			class="dms-popover"
			position="bottom" has-arrow={false}
			onmap={() => {
				openCount++;
				batteryService.refreshProfile();
				void batteryService.refreshPeripherals();
				if (z13.available) void z13.refresh();
				void loadBatteryHistory().then((data) => {
					history = data;
				});
			}}
		>
			<box orientation="vertical" spacing={10} width-request={308}>
				<!-- Hero Spring Gauge + Live Status -->
				<box class="dms-card" spacing={14} valign="center">
					<RadialGauge
						value={b.percentage}
						label={b.charging ? 'CHG' : 'BAT'}
						size={82}
						color={gaugeColor}
						triggerKey={openCount}
					/>
					<box orientation="vertical" spacing={3} hexpand valign="center">
						<label xalign={0} class="dms-pop-title">{b.status}</label>
						{#if b.timeRemaining}
							<label xalign={0} class="dms-accent-text dms-num">{b.timeRemaining}</label>
						{/if}
						{#if b.estimatedClockTime}
							<label xalign={0} class="dms-pop-sub dms-num">{b.estimatedClockTime}</label>
						{/if}
						<label xalign={0} class="dms-pop-sub dms-num">{powerLabel}</label>
					</box>
				</box>

				<!-- Clean Telemetry Details Card -->
				<box class="dms-card" orientation="vertical" spacing={7}>
					{#if b.healthPercent !== null}
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="favorite" size={14} class="dms-primary-icon" />
								<label class="dms-muted">Battery Health</label>
							</box>
							<label type="end" class="dms-badge accent dms-num">{b.healthPercent}%</label>
						</centerbox>
					{/if}
					{#if b.capacityWh !== null}
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="battery_std" size={14} class="dms-primary-icon" />
								<label class="dms-muted">Capacity</label>
							</box>
							<label type="end" class="dms-num">
								{b.capacityWh.toFixed(1)}{b.designWh !== null ? ` / ${b.designWh.toFixed(1)}` : ''} Wh
							</label>
						</centerbox>
					{/if}
					{#if b.cycles !== null}
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="autorenew" size={14} class="dms-primary-icon" />
								<label class="dms-muted">Charge Cycles</label>
							</box>
							<label type="end" class="dms-num">{b.cycles}</label>
						</centerbox>
					{/if}
					{#if b.voltageVolts !== null}
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="electric_bolt" size={14} class="dms-primary-icon" />
								<label class="dms-muted">Voltage</label>
							</box>
							<label type="end" class="dms-num">{b.voltageVolts.toFixed(2)} V</label>
						</centerbox>
					{/if}
					{#if b.tempC !== null}
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="thermostat" size={14} class="dms-primary-icon" />
								<label class="dms-muted">Temperature</label>
							</box>
							<label type="end" class="dms-num">{b.tempC.toFixed(1)} °C</label>
						</centerbox>
					{/if}
				</box>

				<!-- Live UPower Charge History Timeline Chart -->
				<BatteryHistoryChart
					samples={history.samples}
					rangeStart={history.rangeStart}
					rangeEnd={history.rangeEnd}
				/>

				<!-- Auto-detected Z13 Hardware Telemetry & Charge Limit -->
				{#if z13.available && (z13.status.apuTempC !== null || z13.status.batteryLimit !== null)}
					<box class="dms-card" orientation="vertical" spacing={7}>
						{#if z13.status.apuTempC !== null || z13.status.fanRpm !== null}
							<centerbox>
								<box type="start" spacing={7} valign="center">
									<MatIcon name="memory" size={14} class="dms-primary-icon" />
									<label class="dms-muted">APU & Fans</label>
								</box>
								<label type="end" class="dms-num">
									{[
										z13.status.apuTempC !== null ? `${z13.status.apuTempC}°C` : '',
										z13.status.fanRpm !== null ? `${z13.status.fanRpm} RPM` : ''
									]
										.filter(Boolean)
										.join(' · ')}
								</label>
							</centerbox>
						{/if}
						{#if z13.status.tdpSummary}
							<centerbox>
								<box type="start" spacing={7} valign="center">
									<MatIcon name="speed" size={14} class="dms-primary-icon" />
									<label class="dms-muted">TDP Limit</label>
								</box>
								<label type="end" class="dms-num">{z13.status.tdpSummary}</label>
							</centerbox>
						{/if}
						{#if z13.status.batteryLimit !== null}
							<centerbox>
								<box type="start" spacing={7} valign="center">
									<MatIcon name="battery_saver" size={14} class="dms-primary-icon" />
									<label class="dms-muted">Charge Limit</label>
								</box>
								<button
									type="end"
									class="dms-chip sm"
									class:on={z13.status.batteryLimit <= 85}
									disabled={z13.busy}
									tooltip="Toggle 80% longevity cap vs 100% full charge (z13ctl)"
									onclick={() => void z13.toggleBatteryLimit()}
								>
									{z13.status.batteryLimit <= 85 ? `${z13.status.batteryLimit}% Cap` : '100% Full'}
								</button>
							</centerbox>
						{/if}
					</box>
				{/if}

				<!-- Connected Peripheral Batteries (Headphones, Keyboard, Mouse, Stylus via UPower D-Bus) -->
				{#if batteryService.peripherals.length > 0}
					<box class="dms-card compact" orientation="vertical" spacing={5}>
						{#each batteryService.peripherals as dev (dev.objectPath)}
							<centerbox>
								<box type="start" spacing={7} valign="center">
									<MatIcon
										name={dev.icon}
										size={14}
										class={dev.percentage <= 15 && !dev.charging ? 'dms-danger-icon' : 'dms-primary-icon'}
									/>
									<label class="dms-muted" ellipsize="end" max-width-chars={20}>{dev.name}</label>
								</box>
								<label
									type="end"
									class="dms-num"
									class:dms-danger-icon={dev.percentage <= 15 && !dev.charging}
								>
									{dev.charging ? '⚡ ' : ''}{dev.percentage}%
								</label>
							</centerbox>
						{/each}
					</box>
				{/if}

				<!-- Reusable Segmented Power Profile Switcher -->
				<box orientation="vertical" spacing={6}>
					<label xalign={0} class="dms-section-label">POWER PROFILE</label>
					<SegmentedControl
						options={PROFILES}
						value={b.powerProfile}
						onchange={(id: PowerProfileName) => {
							batteryService.setProfile(id);
							if (z13.available) {
								const zProf = id === 'power-saver' ? 'quiet' : id;
								void z13.setProfile(zProf);
							}
						}}
					/>
				</box>
			</box>
		</popover>
	</menubutton>
{/if}
