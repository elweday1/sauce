<script lang="ts">
	/**
	 * Themed Input / Search / Password Field Primitive (`src/kit/KitInput.svelte`).
	 *
	 * Features:
	 * - Clean icon prefix, placeholder, optional shortcut keycap hint (`Ctrl+K`),
	 *   optional clear button, password reveal toggle, validation error & hint line.
	 * - Uses `#gtk`'s persistent `bindProp('text', ...)` so keystrokes never drop cursor focus.
	 */
	import { bindProp, ref } from '#ui/surface';
	import KitButton from './KitButton.svelte';
	import KitIcon from './KitIcon.svelte';

	let {
		value = $bindable(''),
		type = 'text',
		placeholder = '',
		icon,
		shortcutHint,
		error,
		hint,
		clearable = false,
		disabled = false,
		width,
		class: className = '',
		onWidgetRef,
		oninput,
		onenter
	}: {
		value?: string;
		type?: 'text' | 'search' | 'password';
		placeholder?: string;
		icon?: string;
		shortcutHint?: string;
		error?: string;
		hint?: string;
		clearable?: boolean;
		disabled?: boolean;
		width?: number;
		class?: string;
		onWidgetRef?: (w: any | null) => void;
		oninput?: (next: string) => void;
		onenter?: (current: string) => void;
	} = $props();

	let showPassword = $state(false);
	let entryRef: any = null;

	const leadingIcon = $derived(icon ?? (type === 'search' ? 'search' : type === 'password' ? 'lock' : undefined));
	const isMasked = $derived(type === 'password' && !showPassword);

	function updateValue(next: string): void {
		if (next === value) return;
		value = next;
		oninput?.(next);
	}

	function clearValue(): void {
		value = '';
		oninput?.('');
		entryRef?.grab_focus?.();
	}
</script>

<box orientation="vertical" spacing={4} hexpand={width == null} width-request={width} class="kit-input-field {className}">
	<box
		orientation="horizontal"
		spacing={8}
		valign="center"
		hexpand={true}
		class="kit-input-wrap"
		class:has-error={Boolean(error)}
		class:disabled
	>
		{#if leadingIcon}
			<KitIcon name={leadingIcon} size={16} />
		{/if}

		<entry
			class="kit-entry"
			hexpand={true}
			sensitive={!disabled}
			placeholder-text={placeholder}
			visibility={!isMasked}
			aria-label={placeholder || 'Text input'}
			{@attach ref((w) => {
				entryRef = w;
				onWidgetRef?.(w);
			})}
			{@attach bindProp('text', () => value, updateValue)}
			onactivate={() => onenter?.(value)}
		/>

		{#if clearable && value.length > 0 && !disabled}
			<KitButton
				size="sm"
				variant="ghost"
				icon="close"
				tooltip="Clear"
				onclick={clearValue}
			/>
		{/if}

		{#if type === 'password'}
			<KitButton
				size="sm"
				variant="ghost"
				icon={showPassword ? 'visibility_off' : 'visibility'}
				tooltip={showPassword ? 'Hide password' : 'Show password'}
				{disabled}
				onclick={() => (showPassword = !showPassword)}
			/>
		{/if}

		{#if shortcutHint}
			<box class="kit-kbd" valign="center">
				<label label={shortcutHint} class="kit-mono" />
			</box>
		{/if}
	</box>

	{#if error}
		<label label={error} class="kit-input-error" xalign={0} hexpand={true} wrap={true} />
	{:else if hint}
		<label label={hint} class="kit-row-subtitle" xalign={0} hexpand={true} wrap={true} />
	{/if}
</box>
