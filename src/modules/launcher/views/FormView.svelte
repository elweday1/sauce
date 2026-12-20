<script lang="ts">
	/**
	 * Universal Form View Renderer (`src/modules/launcher/views/FormView.svelte`).
	 *
	 * Renders `IRFormView` for Raycast/Vicinae `Form` views, Extension Preferences
	 * editing, and multi-argument Script Commands.
	 */
	import { untrack } from 'svelte';
	import { MatIcon, openUriInAppScope, pickFiles } from '#ui';
	import type { IRFormField, IRFormView } from '../ir.ts';

	let {
		view,
		values = {},
		onValuesChange,
		onFieldChange,
		onSubmit
	}: {
		view: IRFormView;
		values?: Record<string, unknown>;
		onValuesChange?: (vals: Record<string, unknown>) => void;
		onFieldChange?: (field: IRFormField, value: unknown) => void;
		onSubmit?: (vals: Record<string, unknown>) => void;
	} = $props();

	let lastFormIdentity = '';
	let pickingField = $state<string | null>(null);

	function initialFieldValue(field: IRFormField): unknown {
		if (field.value !== undefined) return field.value;
		if (field.defaultValue !== undefined) return field.defaultValue;
		if (field.kind === 'checkbox') return false;
		if (field.kind === 'tagPicker' || field.kind === 'filePicker') return [];
		if (field.kind === 'dropdown' && field.options?.[0]) return field.options[0].value;
		return '';
	}

	$effect(() => {
		const fields = view.fields;
		const identity = `${view.id ?? ''}|${view.navigationTitle ?? ''}`;
		const isNewForm = identity !== lastFormIdentity;
		if (isNewForm) lastFormIdentity = identity;
		untrack(() => {
			const next: Record<string, unknown> = isNewForm ? {} : { ...values };
			let changed = isNewForm;
			for (const field of fields) {
				if (
					field.kind === 'separator' ||
					field.kind === 'description' ||
					field.kind === 'linkAccessory'
				) {
					continue;
				}
				if (isNewForm || !(field.id in next)) {
					next[field.id] = initialFieldValue(field);
					changed = true;
				}
			}
			if (changed) {
				onValuesChange?.(next);
			}
		});
	});

	function setVal(field: IRFormField, val: unknown) {
		const next = { ...values, [field.id]: val };
		onValuesChange?.(next);
		onFieldChange?.(field, val);
	}

	function toggleTag(field: IRFormField, tagVal: string) {
		const current = Array.isArray(values[field.id]) ? (values[field.id] as string[]) : [];
		const next = current.includes(tagVal)
			? current.filter((v) => v !== tagVal)
			: [...current, tagVal];
		setVal(field, next);
	}

	function displayEntryValue(field: IRFormField): string {
		const val = values[field.id];
		if (Array.isArray(val)) return val.join(', ');
		return String(val ?? '');
	}

	async function browseFile(field: IRFormField) {
		if (pickingField) return;
		pickingField = field.id;
		try {
			const directoriesOnly = Boolean(field.canChooseDirectories && !field.canChooseFiles);
			const allowsFiles = field.canChooseFiles !== false;
			const picked = await pickFiles({
				title: `Choose ${field.title ?? field.id}`,
				directories: directoriesOnly || (Boolean(field.canChooseDirectories) && !allowsFiles),
				files: allowsFiles,
				multiple: Boolean(field.allowMultipleSelection)
			});
			if (picked.length === 0) return;
			const current = values[field.id];
			if (typeof current === 'string') {
				const next = field.allowMultipleSelection
					? Array.from(new Set([current, ...picked].filter(Boolean))).join(', ')
					: picked[0];
				setVal(field, next);
				return;
			}
			const currentList = Array.isArray(current) ? (current as string[]) : [];
			const next = field.allowMultipleSelection
				? Array.from(new Set([...currentList, ...picked]))
				: picked.slice(0, 1);
			setVal(field, next);
		} finally {
			pickingField = null;
		}
	}

	function openLink(target: string | undefined) {
		if (!target) return;
		openUriInAppScope(target);
	}
</script>

<scrolledwindow
	class="lnch-form-scroll"
	hexpand={true}
	vexpand={true}
	hscrollbar-policy="never"
	vscrollbar-policy="automatic"
>
	<box class="lnch-form-root" orientation="vertical" spacing={12} hexpand={true}>
		{#each view.fields as field, idx (`ff-${field.id}-${idx}`)}
			{#if field.kind === 'separator'}
				<separator orientation="horizontal" hexpand={true} />
			{:else if field.kind === 'description'}
				<box class="lnch-form-row" orientation="horizontal" spacing={12} hexpand={true} valign="start">
					<label class="lnch-form-label" label={field.title ?? ''} width-request={150} xalign={1} />
					<label
						class="muted"
						label={field.text ?? ''}
						wrap={true}
						xalign={0}
						hexpand={true}
					/>
				</box>
			{:else if field.kind === 'linkAccessory'}
				<box class="lnch-form-row" orientation="horizontal" spacing={12} hexpand={true} valign="center">
					<label
						class="lnch-form-label"
						label={field.title ?? field.text ?? 'Link'}
						width-request={150}
						xalign={1}
						valign="center"
					/>
					<button
						class="lnch-meta-link"
						tooltip={field.target ?? ''}
						aria-label={field.text ?? field.target ?? 'Open link'}
						halign="start"
						onclick={() => openLink(field.target)}
					>
						<box orientation="horizontal" spacing={4} valign="center">
							<label label={field.text ?? field.target ?? 'Open'} ellipsize="end" />
							<MatIcon name="open_in_new" size={12} />
						</box>
					</button>
				</box>
			{:else}
				<box class="lnch-form-row" orientation="horizontal" spacing={12} hexpand={true} valign="start">
					<label
						class="lnch-form-label"
						label={field.required ? `${field.title ?? field.id} *` : (field.title ?? field.id)}
						width-request={150}
						xalign={1}
						valign="center"
					/>
					<box orientation="vertical" spacing={4} hexpand={true}>
						{#if field.badge}
							<label
								class="lnch-form-badge"
								class:accent={field.badgeTone === 'accent'}
								class:warn={field.badgeTone === 'warn'}
								label={field.badge}
								halign="start"
							/>
						{/if}
						{#if field.kind === 'checkbox'}
							<checkbutton
								label={field.label ?? ''}
								aria-label={field.title ?? field.label ?? field.id}
								active={Boolean(values[field.id])}
								ontoggled={(w: any) => {
									const nextVal = Boolean(w?.get_active?.());
									if (nextVal !== Boolean(values[field.id])) {
										setVal(field, nextVal);
									}
								}}
							/>
						{:else if field.kind === 'passwordField'}
							<entry
								class="lnch-form-entry"
								visibility={false}
								aria-label={field.title ?? field.id}
								text={String(values[field.id] ?? '')}
								placeholder-text={field.placeholder ?? ''}
								hexpand={true}
								oninput={(v: string) => setVal(field, v)}
								onactivate={() => onSubmit?.(values)}
							/>
						{:else if field.kind === 'dropdown'}
							<flowbox
								selection-mode="none"
								homogeneous={false}
								column-spacing={6}
								row-spacing={6}
								max-children-per-line={6}
								hexpand={true}
							>
								{#each field.options ?? [] as opt (`opt-${opt.value}`)}
									<button
										class="lnch-tab-btn"
										class:on={String(values[field.id] ?? '') === opt.value}
										aria-label={opt.title}
										aria-pressed={String(values[field.id] ?? '') === opt.value}
										onclick={() => setVal(field, opt.value)}
									>
										<label class="lnch-tab-label" label={opt.title} />
									</button>
								{/each}
							</flowbox>
						{:else if field.kind === 'tagPicker'}
							{@const selected = Array.isArray(values[field.id]) ? (values[field.id] as string[]) : []}
							<flowbox
								selection-mode="none"
								homogeneous={false}
								column-spacing={6}
								row-spacing={6}
								max-children-per-line={6}
								hexpand={true}
							>
								{#each field.options ?? [] as opt (`tag-${opt.value}`)}
									<button
										class="lnch-tab-btn"
										class:on={selected.includes(opt.value)}
										aria-label={opt.title}
										aria-pressed={selected.includes(opt.value)}
										onclick={() => toggleTag(field, opt.value)}
									>
										<label class="lnch-tab-label" label={opt.title} />
									</button>
								{/each}
							</flowbox>
						{:else if field.kind === 'filePicker'}
							<box orientation="horizontal" spacing={6} hexpand={true}>
								<entry
									class="lnch-form-entry"
									aria-label={field.title ?? field.id}
									text={displayEntryValue(field)}
									placeholder-text={field.placeholder ?? ''}
									hexpand={true}
									oninput={(v: string) =>
										setVal(
											field,
											typeof values[field.id] === 'string'
												? v
												: v
														.split(',')
														.map((s) => s.trim())
														.filter(Boolean)
										)}
									onactivate={() => onSubmit?.(values)}
								/>
								<button
									class="lnch-tab-btn"
									aria-label={`Browse for ${field.title ?? field.id}`}
									onclick={() => void browseFile(field)}
								>
									<label
										class="lnch-tab-label"
										label={pickingField === field.id ? '…' : 'Browse'}
									/>
								</button>
							</box>
						{:else}
							<entry
								class="lnch-form-entry"
								aria-label={field.title ?? field.id}
								text={displayEntryValue(field)}
								placeholder-text={field.placeholder ?? (field.kind === 'datePicker' ? 'YYYY-MM-DD' : '')}
								hexpand={true}
								oninput={(v: string) => setVal(field, v)}
								onactivate={() => onSubmit?.(values)}
							/>
						{/if}

						{#if field.error}
							<box orientation="horizontal" spacing={4} valign="center">
								<MatIcon name="error" size={14} />
								<label class="lnch-form-error" label={field.error} xalign={0} wrap={true} />
							</box>
						{:else if field.info}
							<label class="caption muted" label={field.info} xalign={0} wrap={true} />
						{/if}
						{#if field.accessory?.target}
							<button
								class="lnch-meta-link"
								tooltip={field.accessory.target}
								aria-label={field.accessory.text ?? field.accessory.target}
								halign="start"
								onclick={() => openLink(field.accessory?.target)}
							>
								<box orientation="horizontal" spacing={4} valign="center">
									<label label={field.accessory.text ?? field.accessory.target} ellipsize="end" />
									<MatIcon name="open_in_new" size={12} />
								</box>
							</button>
						{/if}
					</box>
				</box>
			{/if}
		{/each}
	</box>
</scrolledwindow>
