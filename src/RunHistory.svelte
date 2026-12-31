<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { ArrowDown, ChevronDown, History, LoaderCircle } from '@lucide/svelte';
  import { api, message, when } from './client';
  import type { RunEvidence, RunHistoryPage, RunOutcome } from './model';

  let { job, timezone, monitor }: { job: string; timezone: string; monitor: boolean } = $props();
  let open = $state(false);
  let source = $state(untrack(() => monitor ? 'scheduled' : ''));
  let page = $state<RunHistoryPage>();
  let selected = $state<RunOutcome>();
  let evidence = $state<RunEvidence>();
  let loading = $state(false);
  let loadingEvidence = $state(false);
  let issue = $state('');
  let evidenceIssue = $state('');
  let loadedAt = $state<number>();
  let evidenceAt = $state<number>();
  let pageRequest: AbortController | undefined;
  let evidenceRequest: AbortController | undefined;
  let failedCursor: string | null = null;
  const endpoint = () => 'jobs/' + encodeURIComponent(job) + '/runs?';
  const outcomeText = { success: 'Success', failure: 'Failure', interrupted: 'Interrupted', cancelled: 'Cancelled', missed: 'Missed' };
  let markers = $derived(page?.rows.slice(0, 12).reverse() ?? []);

  onDestroy(() => { pageRequest?.abort(); evidenceRequest?.abort(); });

  function changeSource(value: string) {
    source = value;
    page = undefined;
    selected = undefined;
    evidence = undefined;
    evidenceIssue = '';
    loadingEvidence = false;
    evidenceRequest?.abort();
    void loadRuns(null);
  }
  function toggle() {
    open = !open;
    if (open && !page && !loading) void loadRuns(null);
  }
  async function loadRuns(cursor: string | null, refreshEvidence = false) {
    pageRequest?.abort();
    const request = new AbortController();
    pageRequest = request;
    loading = true;
    issue = '';
    failedCursor = cursor;
    const query = new URLSearchParams({ source });
    if (cursor) query.set('cursor', cursor);
    try {
      const incoming = await api<RunHistoryPage>(endpoint() + query, 'GET', undefined, request.signal);
      if (request.signal.aborted) return;
      page = { rows: cursor ? [...(page?.rows ?? []), ...incoming.rows] : incoming.rows, next: incoming.next };
      loadedAt = Date.now();
      const selectedRow = selected && page.rows.find(run => run.id === selected?.id);
      if (selected && !selectedRow) {
        selected = undefined;
        evidence = undefined;
        evidenceAt = undefined;
        evidenceIssue = '';
        loadingEvidence = false;
        evidenceRequest?.abort();
      } else if (selectedRow) {
        selected = selectedRow;
        if (cursor === null && refreshEvidence) await loadEvidence(selectedRow.id);
      }
    } catch (error) {
      if (!request.signal.aborted) issue = message(error);
    } finally {
      if (!request.signal.aborted) loading = false;
    }
  }
  function refreshHistory() { void loadRuns(null, true); }
  function select(run: RunOutcome, reveal = false) {
    if (selected?.id === run.id) {
      selected = undefined;
      evidence = undefined;
      evidenceAt = undefined;
      evidenceIssue = '';
      loadingEvidence = false;
      evidenceRequest?.abort();
      return;
    }
    selected = run;
    void loadEvidence(run.id);
    if (reveal) void tick().then(() => document.getElementById('selected-run-title')?.focus());
  }
  async function loadEvidence(run: string) {
    evidenceRequest?.abort();
    const request = new AbortController();
    evidenceRequest = request;
    evidence = undefined;
    evidenceIssue = '';
    evidenceAt = undefined;
    loadingEvidence = true;
    try {
      const incoming = await api<RunEvidence>(endpoint() + new URLSearchParams({ run }), 'GET', undefined, request.signal);
      if (!request.signal.aborted) {
        evidence = incoming;
        evidenceAt = Date.now();
      }
    } catch (error) {
      if (!request.signal.aborted) evidenceIssue = message(error);
    } finally {
      if (evidenceRequest === request && !request.signal.aborted) loadingEvidence = false;
    }
  }
</script>

<section class="panel section run-history">
  <div class="section-heading">
    <h2 class="icon-heading"><History size={17}/> {monitor ? 'Check history' : 'Run history'}</h2>
    <button type="button" aria-expanded={open} aria-controls="retained-runs" onclick={toggle}>
      {open ? 'Hide history' : 'Show history'} <ChevronDown size={15}/>
    </button>
  </div>
  <div id="retained-runs" hidden={!open}>
    {#if open}
      <div class="history-toolbar">
        <label>Run source<select value={source} onchange={event => changeSource(event.currentTarget.value)}>
          <option value="">All runs</option><option value="scheduled">Scheduled runs</option><option value="manual">Manual and webhook runs</option>
        </select></label>
        <button type="button" disabled={loading} onclick={refreshHistory}>{loading ? 'Refreshing…' : 'Refresh history'}</button>
        {#if loadedAt}<span class="help">History refreshed {when(loadedAt, timezone)}</span>{/if}
        {#if loading}<span class="inline-progress" role="status"><LoaderCircle size={15} class="spin"/> Loading history…</span>{/if}
      </div>
      {#if issue}<p class="error" role="alert">{issue}<button type="button" onclick={() => loadRuns(failedCursor)}>Retry</button></p>{/if}
      {#if page && !page.rows.length}
        <p class="help">There are no completed runs in the retained history for this filter.</p>
      {:else if page?.rows.length}
        {#if monitor}
          <div class="outcome-strip" role="group" aria-label="Recent check results, oldest to newest">
            {#each markers as run (run.id)}
              <button type="button" class={'outcome-mark ' + run.state} title={outcomeText[run.scheduleOutcome ?? run.state] + ' · ' + when(run.finished, timezone)}
                aria-pressed={selected?.id === run.id} aria-label={outcomeText[run.scheduleOutcome ?? run.state] + ', ' + when(run.finished, timezone)}
                onclick={() => select(run, true)}><span aria-hidden="true">{outcomeText[run.scheduleOutcome ?? run.state][0]}</span></button>
            {/each}
          </div>
        {/if}
        <ul class="plain-list run-history-list">
          {#each page.rows as run (run.id)}
            <li>
              <div class="history-row">
                <button type="button" class="row-link" aria-pressed={selected?.id === run.id} onclick={() => select(run)}>
                  <span class={'badge ' + run.state}>{outcomeText[run.scheduleOutcome ?? run.state]}</span>
                  <time datetime={new Date(run.finished).toISOString()}>{when(run.finished, timezone)}</time>
                </button>
                <small>{run.triggeredBy === 'webhook' ? 'Webhook' : run.source === 'manual' ? 'Manual' : 'Scheduled'}</small>
              </div>
              {#if selected?.id === run.id}{@render inspection(selected)}{/if}
            </li>
          {/each}
        </ul>
        {#if page.next}<button type="button" disabled={loading || !!issue} onclick={() => page && loadRuns(page.next)}><ArrowDown size={15}/> Load older runs</button>{/if}
      {/if}
    {/if}
  </div>
</section>

{#snippet inspection(selected: RunOutcome)}
  <section class="run-evidence" aria-labelledby="selected-run-title">
    <div class="section-heading"><h3 id="selected-run-title" tabindex="-1">Selected run</h3><div class="actions"><span class={'badge ' + selected.state}>{outcomeText[selected.scheduleOutcome ?? selected.state]}</span>
      <button type="button" disabled={loadingEvidence} onclick={() => loadEvidence(selected.id)}>{loadingEvidence ? 'Refreshing…' : 'Refresh selected run'}</button></div></div>
    <p class="help">Scheduled for {when(selected.scheduled, timezone)} · Finished {when(selected.finished, timezone)}{#if evidenceAt} · Evidence refreshed {when(evidenceAt, timezone)}{/if}</p>
    {#if evidence?.run}
      <h3>Run result</h3>
      <p class="help"><span class={'badge ' + evidence.run.state}>{outcomeText[evidence.run.scheduleOutcome ?? evidence.run.state]}</span>
        {#if evidence.run.responseMs != null} · run response {evidence.run.responseMs} ms{/if}
        {#if evidence.run.attempts != null} · {evidence.run.attempts} {evidence.run.attempts === 1 ? 'attempt' : 'attempts'}{/if}
        {#if evidence.run.readiness} · readiness {evidence.run.readiness === 'ready' ? 'ready' : evidence.run.readiness === 'retrying' ? 'waiting to retry' : 'not ready'}{/if}
      </p>
      {#if evidence.run.readyElapsedMs != null}<p class="help">Time to readiness · {evidence.run.readyElapsedMs} ms</p>{/if}
    {/if}
    {#if loadingEvidence}<p class="inline-progress" role="status"><LoaderCircle size={15} class="spin"/> Loading run details…</p>
    {:else if evidenceIssue}<p class="error" role="alert">{evidenceIssue}<button type="button" onclick={() => selected && loadEvidence(selected.id)}>Retry</button></p>
    {:else if evidence}
      <h3>Retained attempts</h3>
      {#if evidence.attempts.length}
        <ul class="plain-list">
          {#each evidence.attempts as attempt (attempt.id)}
            <li><div><strong>Attempt {attempt.attempt} · {attempt.outcome}</strong>
              <small>{when(attempt.started, timezone)}{#if attempt.status != null} · HTTP {attempt.status}{/if}
                {#if attempt.duration != null} · {attempt.duration} ms{/if}
                {#if attempt.readiness} · {attempt.readiness === 'ready' ? 'Ready' : attempt.readiness === 'retrying' ? 'Retry queued' : 'Not ready'}{/if}
                {#if selected.source === 'scheduled'} · Start delay {attempt.drift} ms{/if}</small>
              {#if attempt.error}<small>{attempt.error}</small>{/if}</div></li>
          {/each}
        </ul>
      {:else}<p class="help">No attempt details were retained for this run.</p>{/if}
      {#if evidence.deliveries.length}
        <h3>Alert deliveries</h3>
        <ul class="plain-list">
          {#each evidence.deliveries as delivery (delivery.id)}
            <li><div><strong>{delivery.name ?? 'Removed destination'}</strong>
              <small>{delivery.event} · {delivery.finished == null ? 'Pending' : delivery.error ?? 'Delivered'}
                {#if delivery.tries} · {delivery.tries} {delivery.tries === 1 ? 'try' : 'tries'}{/if}</small></div></li>
          {/each}
        </ul>
      {/if}
    {/if}
  </section>
{/snippet}
