<script lang="ts">
  import { api, message, when } from './client';

  type Batch = { id: string; first_started: number; last_started: number; entries: number };
  let { timezone }: { timezone: string } = $props();
  let rows = $state<Batch[]>([]);
  let next = $state<string | null>(null);
  let loaded = $state(false);
  let loading = $state(false);
  let issue = $state('');
  let failedCursor = $state<string | null>(null);

  async function load(cursor: string | null = null) {
    if (loading) return;
    loading = true;
    issue = '';
    failedCursor = cursor;
    try {
      const result = await api<{ rows: Batch[]; next: string | null }>(
        'log-archive' + (cursor ? '?' + new URLSearchParams({ cursor }) : ''));
      rows = cursor ? [...rows, ...result.rows] : result.rows;
      next = result.next;
      loaded = true;
    } catch (error) { issue = message(error); }
    finally { loading = false; }
  }
</script>

<details class="panel archive" ontoggle={event => {
  if (event.currentTarget.open && !loaded && !issue) void load();
}}>
  <summary>Archived attempts</summary>
  <p class="help">Download older attempt details in JSON batches.</p>
  {#if issue}<p class="error" role="alert">{issue} <button type="button" onclick={() => load(failedCursor)}>Retry</button></p>{/if}
  {#if rows.length}
    <ul>
      {#each rows as batch (batch.id)}
        <li><span>{when(batch.first_started, timezone)} to {when(batch.last_started, timezone)}</span>
          <a href={'/api/v1/log-archive/' + encodeURIComponent(batch.id)} download>Download {batch.entries} {batch.entries === 1 ? 'attempt' : 'attempts'}</a>
        </li>
      {/each}
    </ul>
    {#if next}<button type="button" disabled={loading || !!issue} onclick={() => load(next)}>Load older batches</button>{/if}
  {:else if loaded}<p>No archived attempts yet.</p>{/if}
  {#if loading}<p class="help" role="status">Loading archived attempts…</p>{/if}
</details>

<style>
  .archive { margin-top: 1rem; padding: 1rem; }
  summary { cursor: pointer; font-weight: 650; }
  p, ul { margin: 0.75rem 0 0; }
  ul { list-style: none; padding: 0; }
  li { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0.25rem 1rem; padding-block: 0.5rem; }
</style>
