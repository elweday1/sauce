<script lang="ts">
	/**
	 * Universal Form View Renderer (`src/modules/launcher/views/FormView.svelte`).
	 *
	 * Renders `IRFormView` for Raycast/Vicinae `Form` views, Extension Preferences
	 * editing, and multi-argument Script Commands.
	 */
	import { untrack } from 'svelte';
	import { MatIcon } from '#ui';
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

	$effect(() => {
		const fields = view.fields;
		untrack(() => {
			const next: Record<string, unknown> = { ...values };
			let changed = false;
			for (const field of fields) {
				if (field.kind === 'separator' || field.kind === 'description') continue;
				if (!(field.id in next)) {
					if (field.value !== undefined) {
						next[field.id] = field.value;
						changed = true;
					} else if (field.defaultValue !== undefined) {
						next[field.id] = field.defaultValue;
						changed = true;
					} else if (field.kind === 'checkbox') {
						next[field.id] = false;
						changed = true;
					} else if (field.kind === 'tagPicker' || field.kind === 'filePicker') {
						next[field.id] = [];
						changed = true;
					} else if (field.kind === 'dropdown' && field.options?.[0]) {
						next[field.id] = field.options[0].value;
						changed = true;
					} else {
						next[field.id] = '';
						changed = true;
					}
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
			{:else}
				<box class="lnch-form-row" orientation="horizontal" spacing={12} hexpand={true} valign="start">
					<label
						class="lnch-form-label"
						label={field.title ?? field.id}
						width-request={150}
						xalign={1}
						valign="center"
					/>
					<box orientation="vertical" spacing={4} hexpand={true}>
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
						{:else}
							<entry
								class="lnch-form-entry"
								aria-label={field.title ?? field.id}
								text={Array.isArray(values[field.id])
									? (values[field.id] as string[]).join(', ')
									: String(values[field.id] ?? '')}
								placeholder-text={field.placeholder ?? (field.kind === 'datePicker' ? 'YYYY-MM-DD' : '')}
								hexpand={true}
								oninput={(v: string) =>
									setVal(
										field,
										field.kind === 'filePicker'
											? v
													.split(',')
													.map((s) => s.trim())
													.filter(Boolean)
											: v
									)}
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
					</box>
				</box>
			{/if}
		{/each}
	</box>
</scrolledwindow>
