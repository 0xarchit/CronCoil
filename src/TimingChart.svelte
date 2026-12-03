<script lang="ts">
  import { when } from './client';
  import type { TimingSample } from './model';

  let { title, samples, timezone, field, empty }: {
    title: string; samples: TimingSample[]; timezone: string; field: 'duration' | 'drift'; empty: string;
  } = $props();
  const format = new Intl.NumberFormat('en-US').format;
  let points = $derived(samples.flatMap(sample => {
    const value = sample[field];
    return value == null ? [] : [{ ...sample, value: Math.max(0, value) }];
  }));
  let end = $derived(points[0]?.started ?? 0);
  let start = $derived(points.at(-1)?.started ?? 0);
  let ceiling = $derived(Math.max(1, ...points.map(point => point.value)));
  let selectedId = $state<string>();
  let selected = $derived(points.find(point => point.id === selectedId) ?? points[0]);

  function unit(ms: number) {
    return ms >= 1000 ? (ms / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 }) + ' s' : format(ms) + ' ms';
  }
</script>

<section class="timing-chart">
  <h3>{title}</h3>
  {#if selected}
    <p class="help">{points.length} {points.length === 1 ? 'sample' : 'samples'}</p>
    <div class="timing-plot" aria-hidden="true">
      <div class="timing-axis"><span>{unit(ceiling)}</span><span>0 ms</span></div>
      <div class="timing-grid">
        {#each points as point (point.id)}
          <span class={'timing-point ' + point.outcome} class:selected={point.id === selected.id}
            style:left={(start === end ? 50 : (point.started - start) / (end - start) * 100) + '%'}
            style:bottom={point.value / ceiling * 100 + '%'}></span>
        {/each}
      </div>
    </div>
    <p class="help timing-coverage">{when(start, timezone)}{#if end > start}{' to ' + when(end, timezone)}{/if}</p>
    <div class="timing-selection">
      <strong>{unit(selected.value)}</strong><span>{selected.outcome} · {when(selected.started, timezone)}</span>
    </div>
    <details>
      <summary>View samples</summary>
      <ul class="plain-list">
        {#each points as point (point.id)}
          <li><button type="button" class="row-link" aria-pressed={point.id === selected.id} onclick={() => selectedId = point.id}>
            <span>{unit(point.value)}</span><small>{point.outcome} · {when(point.started, timezone)}</small>
          </button></li>
        {/each}
      </ul>
    </details>
  {:else}
    <p class="help">{empty}</p>
  {/if}
</section>
