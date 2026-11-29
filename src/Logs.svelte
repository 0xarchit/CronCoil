<script lang="ts">
  import { untrack } from 'svelte';
  import { ArrowDown, ChevronDown, List, LoaderCircle, Search } from '@lucide/svelte';
  import { api, message, when } from './client';
  import type { Attempt } from './model';
  import PageSkeleton from './PageSkeleton.svelte';

  type Filters = { job?: string; q: string; outcome: string };
  let { timezone, job, revision, refresh }: { timezone: string; job?: string; revision: number; refresh: number } = $props();
  let data = $state<{ rows: Attempt[]; next: string | null }>({ rows: [], next: null });
  let q = $state('');
  let outcome = $state(new URLSearchParams(location.search).get('outcome') ?? '');
  let loading = $state(true);
  let loadingMore = $state(false);
  let issue = $state('');
  let selected = $state<string>();
  let request: AbortController | undefined;
  let previousFilters: Filters | undefined;
  let retryCursor: string | null = null;
  let seenRefresh: number | undefined;
  let hasOlderPages = false;
  $effect(() => {
    const filters = { job, q: q.trim(), outcome };
    void revision;
    const delay = previousFilters && previousFilters.q !== filters.q ? 300 : 0;
    previousFilters = filters;
    hasOlderPages = false;
    request?.abort();
    loading = true;
    loadingMore = false;
    const timer = setTimeout(() => void load(filters, null), delay);
    return () => { clearTimeout(timer); request?.abort(); };
  });
  $effect(() => {
    const revision = refresh;
    if (seenRefresh !== undefined) untrack(() => {
      if (!loading && !hasOlderPages && previousFilters) void load(previousFilters, null, true);
    });
    seenRefresh = revision;
  });
  async function load(query: Filters, cursor: string | null, quiet = false) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading = true;
    loadingMore = cursor !== null;
    if (!quiet) issue = '';
    retryCursor = cursor;
    try {
      const filters = new URLSearchParams({ q: query.q, outcome: query.outcome });
      if (cursor) filters.set('cursor', cursor);
      if (query.job) filters.set('job', query.job);
      const incoming = await api<typeof data>('logs?' + filters.toString(), 'GET', undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (cursor) hasOlderPages = true;
      data = { next: incoming.next, rows: cursor ? [...data.rows, ...incoming.rows] : incoming.rows };
      if (selected && !data.rows.some(row => row.id === selected)) selected = undefined;
    } catch (error) { if (!controller.signal.aborted && !quiet) issue = message(error); }
    finally {
      if (request === controller && !controller.signal.aborted) {
        loading = false;
        loadingMore = false;
      }
    }
  }
</script>

<section class="panel table-panel">
  <div class="toolbar">
    <label class="search"><Search size={16}/><input aria-label="Search executions" type="search" placeholder="Search executions" bind:value={q}/></label>
    <select aria-label="Filter by outcome" bind:value={outcome}>
      <option value="">All outcomes</option><option value="success">Success</option><option value="failure">Failure</option>
      <option value="interrupted">Interrupted</option><option value="running">Running</option>
    </select>
    {#if loading && data.rows.length && !loadingMore}
      <span class="toolbar-count toolbar-progress" role="status"><LoaderCircle class="spin" size={14}/> Updating…</span>
    {/if}
  </div>
  {#if issue}
    <p class="error inset" role="alert">{issue}<button disabled={loading} onclick={() => load({ job, q: q.trim(), outcome }, retryCursor)}>Retry</button></p>
  {/if}
  {#if loading && !data.rows.length}<PageSkeleton title="Execution history" layout="rows"/>
  {:else if !data.rows.length && !issue}
    <div class="empty"><span class="empty-icon"><List size={22}/></span><p>No executions match this view.</p>
      {#if q || outcome}<button onclick={() => { q = ''; outcome = ''; }}>Clear filters</button>{/if}
    </div>
  {:else if data.rows.length}
    <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics when mobile rows use CSS grid.) -->
    <div class="table-scroll"><table class="logs-table" role="table" aria-label="Execution history">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">Execution</th><th role="columnheader" scope="col">Started</th><th role="columnheader" scope="col">Outcome</th>
        <th role="columnheader" scope="col">HTTP</th><th role="columnheader" scope="col">Duration</th>
      </tr></thead>
      <tbody role="rowgroup">
        {#each data.rows as row (row.id)}
          <tr role="row">
            <td class="log-identity" role="cell"><button class="row-link log-toggle" aria-expanded={selected === row.id} onclick={() => selected = selected === row.id ? undefined : row.id}><ChevronDown size={15}/><span>{row.job_name}</span></button>
              <small>{row.source} · attempt {row.attempt}</small></td>
            <td class="log-start" role="cell"><span class="mobile-label" aria-hidden="true">Started</span>{when(row.started, timezone)}</td>
            <td class="log-outcome" role="cell">
              <span class={'badge ' + (row.readiness === 'retrying' ? 'running' : row.outcome)}>
                {row.readiness === 'ready' ? (row.attempt > 1 ? 'Ready after retries' : 'Ready') :
                  row.readiness === 'retrying' ? 'Retry queued' : row.readiness === 'not_ready' ? 'Not ready' : row.outcome}
              </span>
            </td>
            <td class="log-http mono" role="cell"><span class="mobile-label" aria-hidden="true">HTTP</span>{row.status ?? '—'}</td>
            <td class="log-duration mono" role="cell"><span class="mobile-label" aria-hidden="true">Duration</span>{row.duration == null ? '—' : row.duration + ' ms'}</td>
          </tr>
          {#if selected === row.id}
            <tr class="inspection" role="row"><td colspan="5" role="cell">
              <dl class="details"><div><dt>Run ID</dt><dd class="mono">{row.run_id}</dd></div><div><dt>Scheduled</dt><dd>{when(row.scheduled, timezone)}</dd></div>
                <div><dt>Completed</dt><dd>{when(row.finished, timezone)}</dd></div><div><dt>Scheduling drift</dt><dd>{row.drift} ms</dd></div>
                {#if row.ready_elapsed != null}<div><dt>Time to readiness</dt><dd>{row.ready_elapsed} ms</dd></div>{/if}
              </dl>
              {#if row.error}<p class="error">{row.error}</p>{/if}
              {#if row.preview}<pre>{row.preview}</pre>{:else}<p class="help">No response preview recorded.</p>{/if}
            </td></tr>
          {/if}
        {/each}
      </tbody>
    </table></div>
    {#if data.next !== null}<div class="inset"><button disabled={loading || !!issue} onclick={() => load({ job, q: q.trim(), outcome }, data.next)}>{#if loadingMore}<LoaderCircle class="spin" size={15}/> Loading more…{:else}<ArrowDown size={15}/> Load more{/if}</button></div>{/if}
  {/if}
</section>
