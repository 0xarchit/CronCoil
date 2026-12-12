<script lang="ts">
  let { title, layout }: { title: string; layout: 'overview' | 'table' | 'detail' | 'rows' } = $props();
</script>

{#if layout !== 'rows'}
  <header class="page-head"><h1>{title}</h1></header>
{/if}
<div class="skeleton-stack" role="status" aria-label={'Loading ' + title.toLowerCase()}>
  {#if layout === 'overview'}
    <div class="stats overview-stats" aria-hidden="true">
      {#each [1, 2, 3] as card (card)}
        <div class="panel stat skeleton-stat"><span class="skeleton line short"></span><span class="skeleton number"></span><span class="skeleton line"></span></div>
      {/each}
    </div>
    <div class="overview-grid" aria-hidden="true">
      <div class="panel section skeleton-card"><span class="skeleton line short"></span><div class="skeleton chart-block"></div></div>
      <div class="panel section skeleton-card"><span class="skeleton line short"></span><span class="skeleton line"></span><span class="skeleton line"></span><span class="skeleton line short"></span></div>
    </div>
  {:else if layout === 'detail'}
    <div class="panel section skeleton-card" aria-hidden="true">
      <span class="skeleton line short"></span>
      <div class="skeleton-fields">
        {#each [1, 2, 3, 4] as field (field)}
          <div><span class="skeleton line short"></span><span class="skeleton field-block"></span></div>
        {/each}
      </div>
    </div>
  {:else}
    <div class:panel={layout === 'table'} class="skeleton-table" aria-hidden="true">
      {#each [1, 2, 3, 4, 5] as row (row)}
        <div class="skeleton-row"><span class="skeleton line"></span><span class="skeleton line"></span><span class="skeleton line short"></span></div>
      {/each}
    </div>
  {/if}
</div>
