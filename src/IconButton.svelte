<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  let { label, children, ...props }: HTMLButtonAttributes & { label: string; children: Snippet } = $props();
</script>

<button type="button" {...props} class={'icon icon-control ' + (props.class ?? '')} aria-label={label}>
  {@render children()}<span class="icon-tooltip" aria-hidden="true">{label}</span>
</button>
