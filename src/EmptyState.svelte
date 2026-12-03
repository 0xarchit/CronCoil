<script lang="ts">
  import type { Snippet } from 'svelte';
  let { text, actions }: { text: string; actions?: Snippet } = $props();
</script>

<div class="empty compact-empty"><p>{text}</p>{#if actions}{@render actions()}{/if}</div>
