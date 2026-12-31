<script lang="ts">
  import { historyRanges, type HistoryRange } from './model';
  let { value, label, select }: { value?: HistoryRange; label: string; select: (value: HistoryRange) => void } = $props();
</script>

<div class="range-picker" role="group" aria-label={label}>
  {#each historyRanges as range}
    <button type="button" aria-pressed={value === range} onclick={() => select(range)}>{range}</button>
  {/each}
</div>
