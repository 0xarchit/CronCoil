<script lang="ts">
  import type { Snippet } from 'svelte';
  let { title, description, children, actions }: { title: string; description?: string; children: Snippet; actions?: Snippet } = $props();
</script>

<section class="panel section">
  <div class="section-heading">
    <div><h2>{title}</h2>{#if description}<p class="help">{description}</p>{/if}</div>
    {#if actions}{@render actions()}{/if}
  </div>
  {@render children()}
</section>
