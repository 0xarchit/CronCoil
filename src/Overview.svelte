<script lang="ts">
  import { Activity, ArrowUpRight, CalendarClock, CheckCircle2, Clock3, Timer, TriangleAlert } from '@lucide/svelte';
  import { when } from './client';
  import type { Analytics } from './model';
  let { data, timezone, saveWriteMode, now, retention, compact = false }: {
    data: Analytics; timezone: string; saveWriteMode: boolean; now?: number; retention: number; compact?: boolean;
  } = $props();

  const count = new Intl.NumberFormat('en-IN').format;
  const shortCount = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 }).format;
  const weekday = new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' });
  const dateLabel = new Intl.DateTimeFormat('en-IN', { month: 'short', day: 'numeric', timeZone: 'UTC' });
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
  let selected = $derived(data.activity.find(day => day.day === selectedDate) ?? data.activity.at(-1));
  let total = $derived(data.success + data.failures);
  let scale = $derived(Math.max(4, Math.ceil(Math.max(0, ...data.activity.map(day => day.success + day.failures)) / 4) * 4));
  let ticks = $derived([scale, scale * .75, scale / 2, scale * .25, 0]);
</script>

<div class="stats" class:compact>
  {#if !compact}
    <section class="panel stat"><h2><span class="metric-icon"><CalendarClock size={17}/></span> <a href="/jobs">Scheduled jobs</a></h2>
      <strong>{count(data.total)}</strong><p>{count(data.active)} active <span aria-hidden="true">·</span> {count(data.paused)} paused</p>
    </section>
  {/if}
  <section class="panel stat"><h2><span class="metric-icon"><Activity size={17}/></span> Executions</h2>
    <strong>{count(total)}</strong><p>{count(data.success)} succeeded <span aria-hidden="true">·</span> {count(data.failures)} unsuccessful</p>
  </section>
  <section class="panel stat"><h2><span class="metric-icon"><CheckCircle2 size={17}/></span> Run success rate</h2>
    <strong>{total ? (100 * data.success / total).toFixed(1) + '%' : '—'}</strong><p>{total ? count(data.success) + ' of ' + count(total) + ' runs · 7 UTC days' : 'No runs yet in this period'}</p>
  </section>
  <section class="panel stat"><h2><span class="metric-icon"><Timer size={17}/></span> Recorded latency</h2>
    <strong>{data.latency == null ? '—' : count(Math.round(data.latency))}{#if data.latency != null}<span class="stat-unit">ms</span>{/if}</strong>
    <p>{data.latency == null ? 'No timed HTTP attempts' : saveWriteMode ? 'Average · retained attempts only' : 'Average · completed HTTP attempts'}</p>
  </section>
</div>

<div class:overview-grid={!compact}>
  {#if !compact}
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
  {/if}
  <section class="panel section activity-panel">
    <div class="section-heading activity-head">
      <div><h2>Execution activity</h2><p class="help">Last 7 UTC days{#if retention < 7} · {retention}-day retention{/if}</p>
        {#if data.historyAt}<p class="help">History refreshed {when(data.historyAt, timezone)}</p>{/if}</div>
      {#if total}<div class="legend"><span><i class="good-bar"></i>Success</span><span><i class="fail-bar"></i>Unsuccessful</span></div>{/if}
    </div>
    {#if total}
      <div class="chart" role="group" aria-label="Daily successful and unsuccessful runs">
        <div class="chart-axis" aria-hidden="true">{#each ticks as value}<span>{shortCount(value)}</span>{/each}</div>
        <div class="chart-plot">
          <div class="chart-grid" aria-hidden="true">{#each ticks as _}<i></i>{/each}</div>
          {#each data.activity as day (day.day)}
            <button type="button" class="chart-day" aria-pressed={day.day === selected?.day}
              aria-label={dateLabel.format(new Date(day.day)) + ', ' + count(day.success) + ' successful, ' + count(day.failures) + ' unsuccessful'}
              onclick={() => selectedDate = day.day}>
              <span class="bar-track" aria-hidden="true">
                {#if day.failures}<span class="bar fail-bar" style:height={day.failures / scale * 100 + '%'}></span>{/if}
                {#if day.success}<span class="bar good-bar" style:height={day.success / scale * 100 + '%'}></span>{/if}
              </span>
              <span aria-hidden="true">{weekday.format(new Date(day.day))}</span>
            </button>
          {/each}
        </div>
      </div>
      {#if selected}
        <div class="chart-summary" aria-live="polite">
          <strong>{dateLabel.format(new Date(selected.day))}</strong>
          <span>{count(selected.success)} successful</span><span>{count(selected.failures)} unsuccessful</span>
        </div>
      {/if}
    {:else}
      <div class="empty chart-empty"><span class="empty-icon"><Activity size={22}/></span><p>Execution activity appears after your first run.</p></div>
    {/if}
  </section>
{#if !compact}
  <section class="panel section upcoming-panel">
    <div class="section-heading"><div><h2>Upcoming runs</h2><p class="help">{timezone}</p></div><a href="/jobs" class="subtle-link">View jobs <ArrowUpRight size={14}/></a></div>
    {#if !data.upcoming.length}<p class="help compact-empty">No upcoming runs.</p>{/if}
    <ul class="plain-list run-list">{#each data.upcoming as job (job.id)}
      <li><div class="run-summary"><a class="run-title" href={'/jobs/' + job.id}><Clock3 size={15}/><span>{job.name}</span></a>
        {#if job.kind}<small class="run-kind">{runKinds[job.kind]}</small>{/if}</div>
        <div class="run-time"><time datetime={new Date(job.next).toISOString()}>{when(job.next, timezone)}</time>
          {#if now}<small>{startsIn(job.next, now)}</small>{/if}</div></li>
    {/each}</ul>
  </section>
{/if}
</div>
