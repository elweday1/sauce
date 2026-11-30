<script lang="ts">
	import { MatIcon } from '../shell/index.js';
	import { capture } from '../services/capture.svelte.ts';
</script>

{#if capture.recording}
	<button
		class="dms-pill rec-pill"
		tooltip="Recording {capture.recordMode} — Click to stop & save"
		onclick={() => capture.stopRecording()}
	>
		<box spacing={6} valign="center">
			<MatIcon name="radio_button_checked" size={14} class="rec-dot" />
			<label class="dms-num rec-time">{capture.elapsedFormatted}</label>
		</box>
	</button>
{/if}
