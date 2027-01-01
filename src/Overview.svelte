<script lang="ts">
  import { Activity, ArrowUpRight, CalendarClock, CheckCircle2, Clock3, TriangleAlert } from '@lucide/svelte';
  import { onDestroy } from 'svelte';
  import { api, message, when } from './client';
  import type { Analytics, AnalyticsHistory, HistoryRange, SchedulerUsage } from './model';
  import RangePicker from './RangePicker.svelte';
  let { data, timezone, now, retention }: {
    data: Analytics; timezone: string; now?: number; retention: number;
  } = $props();

  const count = new Intl.NumberFormat('en-IN').format;
  const shortCount = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 }).format;
  const weekday = new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' });
  const dateLabel = new Intl.DateTimeFormat('en-IN', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const hourLabel = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  const relative = new Intl.RelativeTimeFormat('en', { numeric: 'always' });
  const runKinds = { monitor: 'Monitor', cron: 'Cron', interval: 'Interval', random: 'Random interval', once: 'One-time' };
  function startsIn(next: number, from: number) {
    const minutes = Math.ceil((next - from) / 60000);
    if (minutes <= 0) return 'Due';
    if (minutes < 60) return relative.format(minutes, 'minute');
    if (minutes < 1440) return relative.format(Math.floor(minutes / 60), 'hour');
    return relative.format(Math.floor(minutes / 1440), 'day');
  }
  let selectedDate = $state<string>();
  let range = $state<HistoryRange>('7d');
  let history = $state<Partial<Record<HistoryRange, AnalyticsHistory & { at: number }>>>({});
  let pending = $state(false);
  let rangeIssue = $state('');
  let request: AbortController | undefined;
  let loadedUsage = $state<SchedulerUsage>();
  let usage = $derived(loadedUsage ?? data.usage);
  let usagePending = $state(false);
  let usageError = $state('');
  let usageRequest: AbortController | undefined;
  let snapshot = $derived(range === '7d' ? { ...data, at: data.historyAt } : history[range]);
  let activity = $derived(snapshot?.activity ?? []);
  let selected = $derived(activity.find(day => day.day === selectedDate) ?? activity.at(-1));
  let total = $derived((snapshot?.success ?? 0) + (snapshot?.failures ?? 0));
  let scale = $derived(Math.max(4, Math.ceil(Math.max(0, ...activity.map(day => day.success + day.failures)) / 4) * 4));
  let ticks = $derived([scale, scale * .75, scale / 2, scale * .25, 0]);
  let rangeLabel = $derived(range === '24h' ? '24 UTC hours' : range === '30d' ? '30 UTC days' : '7 UTC days');
  onDestroy(() => { request?.abort(); usageRequest?.abort(); });
  async function loadUsage() {
    const controller = new AbortController();
    usageRequest = controller;
    usagePending = true;
    usageError = '';
    try { loadedUsage = await api<SchedulerUsage>('usage', 'GET', undefined, controller.signal); }
    catch (error) { if (!controller.signal.aborted) usageError = message(error); }
    finally { if (!controller.signal.aborted) usagePending = false; }
  }
  async function selectRange(value: HistoryRange, force = false) {
    range = value;
    rangeIssue = '';
    request?.abort();
    pending = false;
    if (value === '7d' || (history[value] && !force)) return;
    request = new AbortController();
    const signal = request.signal;
    pending = true;
    const query = new URLSearchParams({ range: value, activity: '1' });
    if (force) query.set('refresh', 'fresh');
    try {
      const result = await api<AnalyticsHistory & { at: number }>('analytics?' + query, 'GET', undefined, signal);
      if (!signal.aborted) history[value] = result;
    } catch (error) { if (!signal.aborted) rangeIssue = message(error); }
    finally { if (!signal.aborted) pending = false; }
  }
  function bucketLabel(value: string) {
    const date = new Date(value);
    return range === '24h' ? dateLabel.format(date) + ', ' + hourLabel.format(date) + ' UTC' : dateLabel.format(date);
  }
</script>

<div class="stats overview-stats">
    <section class="panel stat"><h2><span class="metric-icon"><CalendarClock size={17}/></span> <a href="/jobs">Scheduled jobs</a></h2>
      <strong>{count(data.total)}</strong><p>{count(data.active)} active <span aria-hidden="true">·</span> {count(data.paused)} paused</p>
    </section>
  <section class="panel stat"><h2><span class="metric-icon"><Activity size={17}/></span> Executions</h2>
    <strong>{snapshot ? count(total) : '—'}</strong><p>{snapshot ? count(snapshot.success) + ' succeeded · ' + count(snapshot.failures) + ' unsuccessful' : 'Waiting for range data'}</p>
  </section>
  <section class="panel stat"><h2><span class="metric-icon"><CheckCircle2 size={17}/></span> Run success rate</h2>
    <strong>{snapshot && total ? (100 * snapshot.success / total).toFixed(1) + '%' : '—'}</strong><p>{snapshot && total ? count(snapshot.success) + ' of ' + count(total) + ' runs · ' + rangeLabel : snapshot ? 'No runs yet in this period' : 'Waiting for range data'}</p>
  </section>
</div>

<div class="overview-grid">
  <div class="overview-column">
    <section class="panel section attention-panel">
      <div class="section-heading"><div><h2>Recent failures</h2><p class="help">From the latest retained attempts</p></div><a class="subtle-link" href="/logs?outcome=unsuccessful">View logs <ArrowUpRight size={14}/></a></div>
      {#if !data.recent.length}
        <div class="empty attention-empty"><span class="empty-icon"><CheckCircle2 size={22}/></span><p>No failures in recent attempts.</p></div>
      {:else}
        <ul class="plain-list failure-list">{#each data.recent.slice(0, 3) as attempt (attempt.id)}
          <li><a class="failure-item" href={'/logs?' + new URLSearchParams({ job: attempt.job_id, outcome: attempt.outcome, attempt: attempt.id })}>
            <span class="failure-icon"><TriangleAlert size={16}/></span>
            <div><strong>{attempt.job_name}</strong><small>{attempt.error ?? attempt.outcome}</small>
              <time class="run-time" datetime={new Date(attempt.started).toISOString()}>{when(attempt.started, timezone)}</time></div></a>
          </li>
        {/each}</ul>
      {/if}
    </section>
  <section class="panel section upcoming-panel">
    <div class="section-heading"><div><h2>Upcoming runs</h2><p class="help">{timezone}</p></div><a href="/jobs" class="subtle-link">View jobs <ArrowUpRight size={14}/></a></div>
    {#if data.queue}
      <p class="help" role="status">Daily attempts used: {data.queue.budget.attemptsToday} of {data.queue.budget.dailyAttempts}{#if data.queue.queued} · {data.queue.queued} queued{/if}{#if data.queue.deferred} · {data.queue.deferred} deferred until {when(data.queue.nextEligibleAt, timezone)}{/if}.</p>
    {/if}
    {#if !data.upcoming.length}<p class="help compact-empty">No upcoming runs.</p>{/if}
    <ul class="plain-list run-list">{#each data.upcoming as job (job.id)}
      <li><div class="run-summary"><a class="run-title" href={'/jobs/' + job.id}><Clock3 size={15}/><span>{job.name}</span></a>
        {#if job.kind}<small class="run-kind">{runKinds[job.kind]}</small>{/if}</div>
        <div class="run-time"><time datetime={new Date(job.next).toISOString()}>{when(job.next, timezone)}</time>
          {#if now}<small>{startsIn(job.next, now)}</small>{/if}</div></li>
    {/each}</ul>
  </section>
  </div>
  <div class="overview-support">
  <section class="panel section activity-panel">
    <div class="section-heading activity-head">
      <div><h2>Execution activity</h2><p class="help">Last {rangeLabel}{retention < (range === '30d' ? 30 : 7) && range !== '24h' ? ' · ' + retention + '-day retention' : ''}</p>
        {#if snapshot?.at}<p class="help">History refreshed {when(snapshot.at, timezone)}{#if range !== '7d'} <button type="button" class="text-button" disabled={pending} onclick={() => selectRange(range, true)}>Refresh range</button>{/if}</p>{/if}</div>
      <RangePicker value={range} label="Execution activity range" select={selectRange}/>
    </div>
    {#if pending}<p class="help" role="status">Loading activity…</p>{/if}
    {#if rangeIssue}<p class="error" role="alert">{rangeIssue}<button type="button" onclick={() => selectRange(range, true)}>Retry</button></p>{/if}
    {#if snapshot && total}
      <div class="legend"><span><i class="good-bar"></i>Success</span><span><i class="fail-bar"></i>Unsuccessful</span></div>
      <div class="chart" class:extended-chart={range !== '7d'} role="group" aria-label={range === '24h' ? 'Hourly successful and unsuccessful runs' : 'Daily successful and unsuccessful runs'}>
        <div class="chart-axis" aria-hidden="true">{#each ticks as value}<span>{shortCount(value)}</span>{/each}</div>
        <div class="chart-plot" style:--bucket-count={activity.length}>
          <div class="chart-grid" aria-hidden="true">{#each ticks as _}<i></i>{/each}</div>
          {#each activity as day, index (day.day)}
            <button type="button" class="chart-day" aria-pressed={day.day === selected?.day}
              aria-label={bucketLabel(day.day) + ', ' + count(day.success) + ' successful, ' + count(day.failures) + ' unsuccessful'}
              onclick={() => selectedDate = day.day}>
              <span class="bar-track" aria-hidden="true">
                {#if day.failures}<span class="bar fail-bar" style:height={day.failures / scale * 100 + '%'}></span>{/if}
                {#if day.success}<span class="bar good-bar" style:height={day.success / scale * 100 + '%'}></span>{/if}
              </span>
              <span aria-hidden="true">{range === '7d' ? weekday.format(new Date(day.day)) : index % 4 === 0 ? range === '24h' ? hourLabel.format(new Date(day.day)) : new Date(day.day).getUTCDate() : ''}</span>
            </button>
          {/each}
        </div>
      </div>
      {#if selected}
        <div class="chart-summary" aria-live="polite">
          <strong>{bucketLabel(selected.day)}</strong>
          <span>{count(selected.success)} successful</span><span>{count(selected.failures)} unsuccessful</span>
        </div>
      {/if}
    {:else if snapshot && !pending}
      <div class="empty chart-empty"><span class="empty-icon"><Activity size={22}/></span><p>Execution activity appears after your first run.</p></div>
    {/if}
  </section>
  {#if data.monitoring}
    <section class="panel section monitoring-panel">
      <div class="section-heading"><div><h2>Monitoring</h2><p class="help">Private incidents, heartbeats, and maintenance</p></div>
        <a class="subtle-link" href="/operations">Open operations <ArrowUpRight size={14}/></a></div>
      <dl class="details">
        <div><dt>Monitored jobs</dt><dd>{count(data.monitoring.monitoredJobs)}</dd></div>
        <div><dt>Open incidents</dt><dd>{count(data.monitoring.openIncidents)}</dd></div>
        <div><dt>Overdue heartbeats</dt><dd>{count(data.monitoring.overdueHeartbeats)} of {count(data.monitoring.totalHeartbeats)}</dd></div>
        <div><dt>Active maintenance</dt><dd>{count(data.monitoring.activeMaintenance)}</dd></div>
        <div><dt>Pending alerts</dt><dd>{count(data.monitoring.pendingAlerts)}</dd></div>
      </dl>
    </section>
  {/if}

    <section class="panel section">
      <div class="section-heading"><div><h2>Scheduler usage</h2><p class="help">Bounded workspace quotas and retained history</p></div>
        <a class="subtle-link" href="/settings">Workspace quotas <ArrowUpRight size={14}/></a></div>
      <button type="button" disabled={usagePending} onclick={loadUsage}>{usagePending ? 'Loading usage…' : usage ? 'Refresh usage' : 'Load usage'}</button>
      {#if usageError}<p class="error" role="alert">{usageError}</p>{/if}
      {#if usage}
      <dl class="details">
        <div><dt>Jobs</dt><dd>{count(usage.jobs)} of {count(usage.maxJobs)} ({count(usage.activeJobs)} active)</dd></div>
        <div><dt>Heartbeats</dt><dd>{count(usage.heartbeats)} of {count(usage.maxHeartbeats)}</dd></div>
        <div><dt>Status pages</dt><dd>{count(usage.statusPages)} of {count(usage.maxStatusPages)}</dd></div>
        <div><dt>Daily attempts</dt><dd>{count(usage.budget.attemptsToday)} of {count(usage.budget.dailyAttempts)}</dd></div>
        {#if usage.budget.reservedWrites !== undefined && usage.budget.writeLimit !== undefined}
          <div><dt>Estimated dispatch writes reserved</dt><dd>{count(usage.budget.reservedWrites)} of {count(usage.budget.writeLimit)}</dd></div>
        {/if}
        <div><dt>Retained runs</dt><dd>{count(usage.retainedRuns)} runs · {count(usage.retainedAttempts)} attempts · {count(usage.retainedDeliveries)} deliveries</dd></div>
      </dl>
      {/if}
    </section>
  </div>
</div>
