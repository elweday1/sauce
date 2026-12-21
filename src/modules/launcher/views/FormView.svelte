<script lang="ts">
	/**
	 * Universal Form View Renderer (`src/modules/launcher/views/FormView.svelte`).
	 *
	 * Renders `IRFormView` for Raycast/Vicinae `Form` views, Extension Preferences
	 * editing, and multi-argument Script Commands.
	 */
	import { untrack } from 'svelte';
	import { setup } from '#ui/surface';
	import { MatIcon, openUriInAppScope, pickFiles } from '#ui';
	import type { IRFormField, IRFormView } from '../ir.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	let {
		view,
		values = {},
		onValuesChange,
		onFieldChange,
		onFieldBlur,
		onSubmit
	}: {
		view: IRFormView;
		values?: Record<string, unknown>;
		onValuesChange?: (vals: Record<string, unknown>) => void;
		onFieldChange?: (field: IRFormField, value: unknown) => void;
		onFieldBlur?: (field: IRFormField) => void;
		onSubmit?: (vals: Record<string, unknown>) => void;
	} = $props();

	let lastFormIdentity = '';
	let pickingField = $state<string | null>(null);
	let openDropdownId = $state<string | null>(null);
	let dropdownFocusIdx = $state(0);
	let rawTextDrafts = $state<Record<string, string>>({});
	const fieldWidgets = new Map<string, any>();

	function registerFieldWidget(fieldId: string) {
		return setup((w: any) => {
			fieldWidgets.set(fieldId, w);
			return () => {
				if (fieldWidgets.get(fieldId) === w) fieldWidgets.delete(fieldId);
			};
		});
	}

	function isInteractiveField(field: IRFormField): boolean {
		return (
			field.kind !== 'separator' &&
			field.kind !== 'description' &&
			field.kind !== 'linkAccessory'
		);
	}

	function focusInitialField(fields: ReadonlyArray<IRFormField>) {
		const target =
			fields.find((f) => f.autoFocus && isInteractiveField(f)) ??
			fields.find((f) => isInteractiveField(f));
		if (!target) return;
		queueMicrotask(() => {
			fieldWidgets.get(target.id)?.grab_focus?.();
		});
	}

	function syncTextViewBuffer(fieldId: string, text: string) {
		return setup((w: any) => {
			fieldWidgets.set(fieldId, w);
			const buf = w?.get_buffer?.();
			if (buf && buf.text !== text) {
				buf.set_text?.(text, -1);
			}
			return () => {
				if (fieldWidgets.get(fieldId) === w) fieldWidgets.delete(fieldId);
			};
		});
	}

	function handleTextAreaKeyDown(e: {
		key: string;
		ctrlKey: boolean;
		preventDefault(): void;
	}): boolean {
		if (e.ctrlKey && (e.key === 'Enter' || e.key === 'Return' || e.key === 'KP_Enter')) {
			onSubmit?.(values);
			e.preventDefault();
			return true;
		}
		return false;
	}

	function initialFieldValue(field: IRFormField): unknown {
		if (field.value !== undefined) return field.value;
		if (field.defaultValue !== undefined) return field.defaultValue;
		if (field.kind === 'checkbox') return false;
		if (field.kind === 'tagPicker' || field.kind === 'filePicker') return [];
		if (field.kind === 'dropdown' && field.options?.[0]) return field.options[0].value;
		return '';
	}

	function pad2(n: number): string {
		return n < 10 ? `0${n}` : String(n);
	}

	function formatDatePickerValue(val: unknown): string {
		if (val instanceof Date && Number.isFinite(val.getTime())) {
			const datePart = `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())}`;
			const hasTime =
				val.getHours() !== 0 || val.getMinutes() !== 0 || val.getSeconds() !== 0;
			return hasTime
				? `${datePart}T${pad2(val.getHours())}:${pad2(val.getMinutes())}`
				: datePart;
		}
		return String(val ?? '');
	}

	function parseDatePickerInput(raw: string): { valid: boolean; value: Date | null } {
		const trimmed = raw.trim();
		if (!trimmed) return { valid: true, value: null };
		const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
		if (dateOnly) {
			const y = Number(dateOnly[1]);
			const m = Number(dateOnly[2]);
			const d = Number(dateOnly[3]);
			const parsed = new Date(y, m - 1, d);
			if (
				parsed.getFullYear() === y &&
				parsed.getMonth() === m - 1 &&
				parsed.getDate() === d
			) {
				return { valid: true, value: parsed };
			}
			return { valid: false, value: null };
		}
		if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?/.test(trimmed)) {
			const parsed = new Date(trimmed.replace(' ', 'T'));
			if (Number.isFinite(parsed.getTime())) {
				return { valid: true, value: parsed };
			}
		}
		return { valid: false, value: null };
	}

	function handleDropdownTriggerKeyDown(
		field: IRFormField,
		e: { key: string; ctrlKey: boolean; preventDefault(): void }
	): boolean {
		const opts = field.options ?? [];
		if (opts.length === 0) return false;
		const isOpenHere = openDropdownId === field.id;
		const lower = e.key.toLowerCase();
		if (!isOpenHere) {
			if (
				e.key === 'ArrowDown' ||
				e.key === 'ArrowUp' ||
				e.key === ' ' ||
				e.key === 'Enter' ||
				e.key === 'Return'
			) {
				const curIdx = opts.findIndex((o) => o.value === String(values[field.id] ?? ''));
				dropdownFocusIdx = curIdx >= 0 ? curIdx : 0;
				openDropdownId = field.id;
				e.preventDefault();
				return true;
			}
			return false;
		}
		if (e.key === 'Escape' || e.key === 'Tab') {
			openDropdownId = null;
			if (e.key === 'Escape') {
				e.preventDefault();
				return true;
			}
			return false;
		}
		if (e.key === 'ArrowDown' || (e.ctrlKey && lower === 'n')) {
			dropdownFocusIdx = (dropdownFocusIdx + 1) % opts.length;
			e.preventDefault();
			return true;
		}
		if (e.key === 'ArrowUp' || (e.ctrlKey && lower === 'p')) {
			dropdownFocusIdx = (dropdownFocusIdx - 1 + opts.length) % opts.length;
			e.preventDefault();
			return true;
		}
		if (e.key === 'Enter' || e.key === 'Return' || e.key === 'KP_Enter' || e.key === ' ') {
			const picked = opts[dropdownFocusIdx];
			if (picked) setVal(field, picked.value);
			openDropdownId = null;
			e.preventDefault();
			return true;
		}
		return false;
	}

	$effect(() => {
		const fields = view.fields;
		const fieldSig = fields.map((f) => `${f.kind}:${f.id}`).join(',');
		const identity = `${view.id ?? ''}|${view.navigationTitle ?? ''}|${fieldSig}`;
		const isNewForm = identity !== lastFormIdentity;
		if (isNewForm) lastFormIdentity = identity;
		untrack(() => {
			if (isNewForm) {
				openDropdownId = null;
				rawTextDrafts = {};
			}
			const next: Record<string, unknown> = isNewForm ? {} : { ...values };
			let changed = isNewForm;
			for (const field of fields) {
				if (!isInteractiveField(field)) continue;
				if (isNewForm || !(field.id in next)) {
					next[field.id] = initialFieldValue(field);
					changed = true;
				}
			}
			if (changed) {
				onValuesChange?.(next);
			}
			if (isNewForm) {
				focusInitialField(fields);
			}
		});
	});

	$effect(() => {
		for (const field of view.fields) {
			if (field.kind !== 'textArea') continue;
			const w = fieldWidgets.get(field.id);
			const buf = w?.get_buffer?.();
			const str = String(values[field.id] ?? '');
			if (buf && buf.text !== str) {
				buf.set_text?.(str, -1);
			}
		}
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
		if (field.id in rawTextDrafts) return rawTextDrafts[field.id];
		const val = values[field.id];
		if (field.kind === 'datePicker') return formatDatePickerValue(val);
		if (Array.isArray(val)) return val.join(', ');
		return String(val ?? '');
	}

	function clearDraft(fieldId: string) {
		if (!(fieldId in rawTextDrafts)) return;
		const next = { ...rawTextDrafts };
		delete next[fieldId];
		rawTextDrafts = next;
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
			clearDraft(field.id);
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
								{@attach registerFieldWidget(field.id)}
								ontoggled={(w: any) => {
									const nextVal = Boolean(w?.get_active?.());
									if (nextVal !== Boolean(values[field.id])) {
										setVal(field, nextVal);
									}
								}}
								onblur={() => onFieldBlur?.(field)}
							/>
						{:else if field.kind === 'passwordField'}
							<entry
								class="lnch-form-entry"
								visibility={false}
								aria-label={field.title ?? field.id}
								text={String(values[field.id] ?? '')}
								placeholder-text={field.placeholder ?? ''}
								hexpand={true}
								{@attach registerFieldWidget(field.id)}
								oninput={(v: string) => setVal(field, v)}
								onblur={() => onFieldBlur?.(field)}
								onactivate={() => onSubmit?.(values)}
							/>
						{:else if field.kind === 'textArea'}
							<scrolledwindow
								class="lnch-form-textarea-scroll"
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								min-content-height={96}
								max-content-height={220}
								propagate-natural-height={true}
								hexpand={true}
							>
								<textview
									class="lnch-form-textarea"
									aria-label={field.title ?? field.id}
									wrap-mode="word-char"
									accepts-tab={false}
									editable={true}
									hexpand={true}
									vexpand={true}
									{@attach syncTextViewBuffer(field.id, String(values[field.id] ?? ''))}
									oninput={(v: string) => setVal(field, v)}
									onblur={() => onFieldBlur?.(field)}
									onkeydowncapture={handleTextAreaKeyDown}
								/>
							</scrolledwindow>
						{:else if field.kind === 'dropdown'}
							{@const opts = field.options ?? []}
							{@const curVal = String(values[field.id] ?? '')}
							{@const activeOpt = opts.find((o) => o.value === curVal)}
							{@const isOpenHere = openDropdownId === field.id}
							<box orientation="vertical" spacing={4} hexpand={true}>
								<button
									class="lnch-dd-trigger"
									class:active={isOpenHere}
									aria-label={field.title ?? field.id}
									aria-expanded={isOpenHere}
									hexpand={true}
									{@attach registerFieldWidget(field.id)}
									onkeydowncapture={(e: any) => handleDropdownTriggerKeyDown(field, e)}
									onblur={() => {
										if (!isOpenHere) onFieldBlur?.(field);
									}}
									onclick={() => {
										if (isOpenHere) {
											openDropdownId = null;
											return;
										}
										const curIdx = opts.findIndex((o) => o.value === curVal);
										dropdownFocusIdx = curIdx >= 0 ? curIdx : 0;
										openDropdownId = field.id;
									}}
								>
									<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
										{#if activeOpt?.icon}
											<LauncherIcon icon={activeOpt.icon} size={14} />
										{/if}
										<label
											class="lnch-dd-label"
											class:muted={!activeOpt}
											label={activeOpt?.title ?? field.placeholder ?? 'Select…'}
											xalign={0}
											hexpand={true}
											ellipsize="end"
										/>
										<MatIcon name={isOpenHere ? 'expand_less' : 'expand_more'} size={16} />
									</box>
								</button>
								{#if isOpenHere && opts.length > 0}
									<scrolledwindow
										class="lnch-dd-popover"
										hscrollbar-policy="never"
										vscrollbar-policy="automatic"
										max-content-height={200}
										propagate-natural-height={true}
										hexpand={true}
									>
										<box class="lnch-action-list" orientation="vertical" spacing={2} hexpand={true}>
											{#each opts as opt, optIdx (`opt-${opt.value}`)}
												{@const isSel = curVal === opt.value}
												<button
													class="lnch-action-row"
													class:selected={optIdx === dropdownFocusIdx}
													focusable={false}
													aria-label={opt.title}
													aria-pressed={isSel}
													hexpand={true}
													onpointerenter={() => {
														dropdownFocusIdx = optIdx;
													}}
													onclick={() => {
														setVal(field, opt.value);
														openDropdownId = null;
														queueMicrotask(() => fieldWidgets.get(field.id)?.grab_focus?.());
													}}
												>
													<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
														{#if opt.icon}
															<LauncherIcon icon={opt.icon} size={14} />
														{/if}
														<label
															class="lnch-action-row-title"
															label={opt.title}
															xalign={0}
															hexpand={true}
															ellipsize="end"
														/>
														{#if isSel}
															<MatIcon name="check" size={14} />
														{/if}
													</box>
												</button>
											{/each}
										</box>
									</scrolledwindow>
								{/if}
							</box>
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
										onblur={() => onFieldBlur?.(field)}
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
									{@attach registerFieldWidget(field.id)}
									oninput={(v: string) => {
										rawTextDrafts = { ...rawTextDrafts, [field.id]: v };
										setVal(
											field,
											typeof values[field.id] === 'string'
												? v
												: v
														.split(',')
														.map((s) => s.trim())
														.filter(Boolean)
										);
									}}
									onblur={() => {
										clearDraft(field.id);
										onFieldBlur?.(field);
									}}
									onactivate={() => {
										clearDraft(field.id);
										onSubmit?.(values);
									}}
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
						{:else if field.kind === 'datePicker'}
							<entry
								class="lnch-form-entry"
								aria-label={field.title ?? field.id}
								text={displayEntryValue(field)}
								placeholder-text={field.placeholder ?? 'YYYY-MM-DD'}
								hexpand={true}
								{@attach registerFieldWidget(field.id)}
								oninput={(v: string) => {
									rawTextDrafts = { ...rawTextDrafts, [field.id]: v };
									const parsed = parseDatePickerInput(v);
									if (parsed.valid) {
										setVal(field, parsed.value);
									}
								}}
								onblur={() => {
									const raw = rawTextDrafts[field.id];
									if (raw !== undefined) {
										const parsed = parseDatePickerInput(raw);
										if (parsed.valid) {
											setVal(field, parsed.value);
											clearDraft(field.id);
										}
									}
									onFieldBlur?.(field);
								}}
								onactivate={() => onSubmit?.(values)}
							/>
						{:else}
							<entry
								class="lnch-form-entry"
								aria-label={field.title ?? field.id}
								text={displayEntryValue(field)}
								placeholder-text={field.placeholder ?? ''}
								hexpand={true}
								{@attach registerFieldWidget(field.id)}
								oninput={(v: string) => setVal(field, v)}
								onblur={() => onFieldBlur?.(field)}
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
