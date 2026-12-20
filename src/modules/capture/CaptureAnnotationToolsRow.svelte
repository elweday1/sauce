<script lang="ts">
	import { MatIcon } from '#ui';
	import {
		ANNOTATION_COLORS,
		ANNOTATION_TOOLS,
		ANNOTATION_WIDTHS,
		type AnnotationTool
	} from './annotate.ts';

	let {
		annotTool,
		colorIdx = $bindable(0),
		widthIdx = $bindable(1),
		itemCount,
		redoCount,
		onSelectTool,
		onUndo,
		onRedo,
		onClear,
		onClose
	}: {
		annotTool: 'select' | AnnotationTool;
		colorIdx: number;
		widthIdx: number;
		itemCount: number;
		redoCount: number;
		onSelectTool: (tool: 'select' | AnnotationTool) => void;
		onUndo: () => void;
		onRedo: () => void;
		onClear: () => void;
		onClose: () => void;
	} = $props();

	const currentWidth = $derived(ANNOTATION_WIDTHS[widthIdx] ?? ANNOTATION_WIDTHS[1]);
</script>

<box
	class="cap-annot-row"
	spacing={6}
	valign="center"
	accessible-role="toolbar"
	aria-label="Annotation tools"
>
	<button
		class="cap-tool-btn"
		class:on={annotTool === 'select'}
		width-request={30}
		height-request={30}
		hexpand={false}
		vexpand={false}
		focusable
		aria-pressed={annotTool === 'select'}
		aria-label="Select and resize region"
		tooltip="Select / Resize Region (V or 0)"
		onclick={() => onSelectTool('select')}
	>
		<box hexpand vexpand halign="center" valign="center">
			<MatIcon name="crop_free" size={16} />
		</box>
	</button>

	<box class="cap-divider" />

	<box spacing={3} valign="center">
		{#each ANNOTATION_TOOLS as tool (tool.id)}
			<button
				class="cap-tool-btn"
				class:on={annotTool === tool.id}
				width-request={30}
				height-request={30}
				hexpand={false}
				vexpand={false}
				focusable
				aria-pressed={annotTool === tool.id}
				aria-label={tool.label}
				tooltip={`${tool.label} (${tool.shortcut})`}
				onclick={() => onSelectTool(tool.id)}
			>
				<box hexpand vexpand halign="center" valign="center">
					<MatIcon name={tool.icon} size={16} />
				</box>
			</button>
		{/each}
	</box>

	<box class="cap-divider" />

	<box spacing={3} valign="center">
		{#each ANNOTATION_COLORS as col, idx (col.id)}
			<button
				class="cap-annot-swatch"
				class:active={colorIdx === idx}
				width-request={22}
				height-request={22}
				hexpand={false}
				vexpand={false}
				focusable
				aria-pressed={colorIdx === idx}
				aria-label={`${col.label} ink`}
				tooltip={col.label}
				onclick={() => (colorIdx = idx)}
			>
				<box
					class="shell-indicator-dot cap-annot-swatch-dot"
					style={`background-color: ${col.hex};`}
					width-request={14}
					height-request={14}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				/>
			</button>
		{/each}

		<button
			class="cap-pill-opt"
			focusable
			aria-label={`Stroke size ${currentWidth.label}`}
			tooltip="Cycle stroke thickness"
			onclick={() => (widthIdx = (widthIdx + 1) % ANNOTATION_WIDTHS.length)}
		>
			<label class="shell-num">{currentWidth.label}</label>
		</button>
	</box>

	<box class="cap-divider" />

	<box spacing={3} valign="center">
		<button
			class="cap-tool-btn"
			width-request={30}
			height-request={30}
			focusable
			disabled={itemCount === 0}
			aria-label="Undo annotation"
			tooltip="Undo (Ctrl+Z)"
			onclick={onUndo}
		>
			<box hexpand vexpand halign="center" valign="center">
				<MatIcon name="undo" size={16} />
			</box>
		</button>
		<button
			class="cap-tool-btn"
			width-request={30}
			height-request={30}
			focusable
			disabled={redoCount === 0}
			aria-label="Redo annotation"
			tooltip="Redo (Ctrl+Shift+Z)"
			onclick={onRedo}
		>
			<box hexpand vexpand halign="center" valign="center">
				<MatIcon name="redo" size={16} />
			</box>
		</button>
		<button
			class="cap-tool-btn"
			width-request={30}
			height-request={30}
			focusable
			disabled={itemCount === 0}
			aria-label="Clear annotations"
			tooltip="Clear all"
			onclick={onClear}
		>
			<box hexpand vexpand halign="center" valign="center">
				<MatIcon name="delete_sweep" size={16} />
			</box>
		</button>
	</box>

	<button
		class="cap-close-btn"
		width-request={28}
		height-request={28}
		hexpand={false}
		vexpand={false}
		focusable
		aria-label="Hide annotation tools"
		tooltip="Close annotation tools (Esc)"
		onclick={onClose}
	>
		<box hexpand vexpand halign="center" valign="center">
			<MatIcon name="close" size={14} />
		</box>
	</button>
</box>
