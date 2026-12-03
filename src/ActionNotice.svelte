<script lang="ts">
  import { CheckCircle2, X } from '@lucide/svelte';
  let { text, dismiss }: { text: string; dismiss: () => void } = $props();
</script>

<div class="notice action-notice" role="status">
  <CheckCircle2 size={17} aria-hidden="true"/><span>{text}</span>
  <button type="button" class="icon" aria-label="Dismiss message" onclick={dismiss}><X size={15}/></button>
</div>
