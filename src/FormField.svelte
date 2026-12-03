<script lang="ts">
  import type { Snippet } from 'svelte';
  let { label, help, children }: { label: string; help?: string; children: Snippet } = $props();
</script>

<label>{label}{@render children()}{#if help}<small>{help}</small>{/if}</label>
