<script lang="ts">
  import { untrack } from 'svelte';
  import { ArrowDown, ChevronDown, Copy, List, LoaderCircle, Search } from '@lucide/svelte';
  import { api, message, when } from './client';
  import { methods, type Attempt } from './model';
  import PageSkeleton from './PageSkeleton.svelte';
  import LogArchive from './LogArchive.svelte';

  type Filters = { job?: string; q: string; outcome: string; range: string; method: string };
  let { timezone, job, initialOutcome = '', initialAttempt, standalone = false, revision }: {
    timezone: string; job?: string; initialOutcome?: string; initialAttempt?: string; standalone?: boolean; revision: number;
  } = $props();
  let data = $state<{ rows: Attempt[]; next: string | null; archiveAvailable?: boolean }>({ rows: [], next: null });
  let q = $state('');
  let outcome = $state(untrack(() => ['success', 'failure', 'interrupted', 'running', 'unsuccessful'].includes(initialOutcome) ? initialOutcome : ''));
  let range = $state('');
  let method = $state('');
  let loading = $state(true);
  let loadingMore = $state(false);
  let issue = $state('');
  let stale = $state(false);
  let hasSnapshot = $state(false);
  let selected = $state(untrack(() => initialAttempt));
  let copyStatus = $state('');
  let request: AbortController | undefined;
  let previousFilters: Filters | undefined;
  let retryCursor: string | null = null;
  $effect(() => {
    const filters = { job, q: q.trim(), outcome, range, method };
    void revision;
    const delay = previousFilters && previousFilters.q !== filters.q ? 300 : 0;
    if (!previousFilters || previousFilters.job !== filters.job || previousFilters.q !== filters.q ||
        previousFilters.outcome !== filters.outcome || previousFilters.range !== filters.range || previousFilters.method !== filters.method) {
      hasSnapshot = false;
      issue = '';
      stale = false;
    }
    previousFilters = filters;
    request?.abort();
    loading = true;
    loadingMore = false;
    const timer = setTimeout(() => void load(filters, null), delay);
    return () => { clearTimeout(timer); request?.abort(); };
  });
  async function load(query: Filters, cursor: string | null) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading = true;
    loadingMore = cursor !== null;
    issue = '';
    retryCursor = cursor;
    try {
      const filters = initialAttempt ? new URLSearchParams({ attempt: initialAttempt }) : new URLSearchParams({
        q: query.q, outcome: query.outcome, range: query.range || (query.q ? '24h' : ''), method: query.method,
      });
      if (cursor) filters.set('cursor', cursor);
      if (query.job) filters.set('job', query.job);
      const incoming = await api<typeof data>('logs?' + filters.toString(), 'GET', undefined, controller.signal);
      if (controller.signal.aborted) return;
      data = { ...incoming, rows: cursor ? [...data.rows, ...incoming.rows] : incoming.rows };
      hasSnapshot = true;
      stale = false;
      issue = '';
      if (selected && !data.rows.some(row => row.id === selected)) selected = undefined;
    } catch (error) {
      if (!controller.signal.aborted) {
        stale = hasSnapshot && cursor === null;
        issue = message(error);
      }
    }
    finally {
      if (request === controller && !controller.signal.aborted) {
        loading = false;
        loadingMore = false;
      }
    }
  }
  function openAttempt(id: string) {
    selected = selected === id ? undefined : id;
    copyStatus = '';
  }
  async function copyRun(row: Attempt) {
    let status: string;
    try {
      await navigator.clipboard.writeText(row.run_id);
      status = 'Run ID copied.';
    } catch {
      status = 'Clipboard unavailable. Select and copy the Run ID above.';
    }
    if (selected === row.id) copyStatus = status;
  }
</script>

<section class="panel table-panel">
  {#if initialAttempt}
    <div class="toolbar">
      <span class="help">Linked attempt</span>
      <a class="button" href={job ? '/logs?' + new URLSearchParams({ job }) : '/logs'}>{job ? 'Show job attempts' : 'Show all attempts'}</a>
    </div>
  {:else}
  <div class="toolbar log-filters">
    <label class="search"><Search size={16}/><input aria-label="Search executions" type="search" placeholder="Search executions" bind:value={q}/></label>
    <select aria-label="Filter by outcome" bind:value={outcome}>
      <option value="">All outcomes</option><option value="success">Success</option><option value="failure">Failure</option>
      <option value="interrupted">Interrupted</option><option value="unsuccessful">Failed or interrupted</option><option value="running">Running</option>
    </select>
    <select aria-label="Filter by time" bind:value={range}>
      <option value="">{q.trim() ? 'Last 24h (auto)' : 'All retained time'}</option>
      <option value="24h">Last 24 hours</option><option value="7d">Last 7 days</option>
      {#if q.trim() || range === 'all'}<option value="all">All retained time</option>{/if}
    </select>
    <select aria-label="Filter by HTTP method" bind:value={method}>
      <option value="">All methods</option>{#each methods as value}<option value={value}>{value}</option>{/each}
      <option value="unknown">Unknown method</option>
    </select>
    {#if job && standalone}<a class="button" href={outcome ? '/logs?outcome=' + outcome : '/logs'}>All jobs</a>{/if}
    {#if loading && hasSnapshot && !loadingMore}
      <span class="toolbar-count toolbar-progress" role="status"><LoaderCircle class="spin" size={14}/> Updating…</span>
    {/if}
  </div>
  {/if}
  {#if issue}
    <p class={stale ? 'notice stale-notice inset' : 'error inset'} role={stale ? 'status' : 'alert'}>
      {#if stale}Couldn’t refresh. Showing the last loaded history. {/if}{issue}<button disabled={loading} onclick={() => load({ job, q: q.trim(), outcome, range, method }, retryCursor)}>Retry</button>
    </p>
  {/if}
  {#if loading && !hasSnapshot}<PageSkeleton title="Execution history" layout="rows"/>
  {:else if hasSnapshot && !data.rows.length}
    <div class="empty"><span class="empty-icon"><List size={22}/></span>
      <p>{initialAttempt ? 'This attempt is no longer available in retained history.' : 'No executions match this view.'}</p>
      {#if !initialAttempt && (q || outcome || range || method)}<button onclick={() => { q = outcome = range = method = ''; }}>Clear filters</button>{/if}
    </div>
  {:else if hasSnapshot}
    <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics when mobile rows use CSS grid.) -->
    <div class="table-scroll"><table class="logs-table" role="table" aria-label="Execution history">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">Execution</th><th role="columnheader" scope="col">Started</th><th role="columnheader" scope="col">Outcome</th>
        <th role="columnheader" scope="col">HTTP</th><th role="columnheader" scope="col">Duration</th>
      </tr></thead>
      <tbody role="rowgroup">
        {#each data.rows as row (row.id)}
          <tr role="row">
            <td class="log-identity" role="cell">
              <div class="log-identity-head">
                <button class="log-toggle" type="button" aria-expanded={selected === row.id}
                  aria-label={(selected === row.id ? 'Hide' : 'Show') + ' attempt details for ' + row.job_name}
                  onclick={() => openAttempt(row.id)}><ChevronDown size={15}/></button>
                <a class="row-link" href={'/jobs/' + row.job_id + '/history'} title="Open retained history for this job">{row.job_name}</a>
              </div>
              <small>{row.method ?? 'Unknown method'} · {row.triggeredBy === 'webhook' ? 'webhook' : row.source} · attempt {row.attempt}</small></td>
            <td class="log-start" role="cell"><span class="mobile-label" aria-hidden="true">Started</span>{when(row.started, timezone)}</td>
            <td class="log-outcome" role="cell">
              <span class={'badge ' + (row.readiness === 'retrying' && (!row.run_state || row.run_state === 'queued') ? 'running' : row.outcome)}>
                {#if row.readiness === 'ready'}Ready{row.attempt > 1 ? ' after retries' : ''}
                {:else if row.readiness === 'retrying'}
                  {['success', 'failure', 'interrupted', 'cancelled', 'missed'].includes(row.run_state ?? '') ? 'Retried · run ' + row.run_state : 'Retry queued'}
                {:else if row.readiness === 'not_ready'}Not ready{:else}{row.outcome}{/if}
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
              <div class="actions">
                <button type="button" onclick={() => copyRun(row)}><Copy size={15}/> Copy run ID</button>
                {#if copyStatus}<small role="status">{copyStatus}</small>{/if}
              </div>
              {#if row.error}<p class="error">{row.error}</p>{/if}
              {#if row.preview}<pre>{row.preview}</pre>{:else}<p class="help">No response preview recorded.</p>{/if}
            </td></tr>
          {/if}
        {/each}
      </tbody>
    </table></div>
    {#if data.next !== null}<div class="inset"><button disabled={loading || !!issue} onclick={() => load({ job, q: q.trim(), outcome, range, method }, data.next)}>{#if loadingMore}<LoaderCircle class="spin" size={15}/> Loading more…{:else}<ArrowDown size={15}/> Load more{/if}</button></div>{/if}
  {/if}
</section>
{#if data.archiveAvailable && !job && !initialAttempt}<LogArchive {timezone}/>{/if}
