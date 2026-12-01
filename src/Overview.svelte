<script lang="ts">
  import { Activity, ArrowUpRight, CalendarClock, Clock3, Timer, TriangleAlert } from '@lucide/svelte';
  import { when } from './client';
  import type { Analytics } from './model';
  let { data, timezone, compact = false }: { data: Analytics; timezone: string; compact?: boolean } = $props();
  const count = new Intl.NumberFormat('en-IN').format;
  const shortCount = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 }).format;
  const dayLabel = new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' });
  let total = $derived(data.success + data.failures);
  let scale = $derived(Math.max(4, Math.ceil(Math.max(0, ...data.activity.map(day => day.success + day.failures)) / 4) * 4));
  let ticks = $derived([scale, scale * .75, scale / 2, scale * .25, 0]);
</script>

<div class="panel stats" class:compact>
  {#if !compact}
    <section class="stat"><h2><CalendarClock size={16}/> Jobs</h2>
      <strong>{count(data.total)}</strong><p>{count(data.active)} active <span aria-hidden="true">·</span> {count(data.paused)} paused</p>
    </section>
  {/if}
  <section class="stat"><h2><Activity size={16}/> Executions</h2>
    <strong>{count(total)}</strong><p>{count(data.success)} succeeded <span aria-hidden="true">·</span> {count(data.failures)} failed</p>
  </section>
  <section class="stat"><h2><ArrowUpRight size={16}/> Success rate</h2>
    <strong>{total ? (100 * data.success / total).toFixed(1) + '%' : '—'}</strong><p>Last 7 UTC days</p>
  </section>
  <section class="stat"><h2><Timer size={16}/> Average logged latency</h2>
    <strong>{data.latency == null ? '—' : count(Math.round(data.latency))}{#if data.latency != null}<span class="stat-unit">ms</span>{/if}</strong>
    <p>Completed HTTP attempts</p>
  </section>
</div>

<div class:overview-grid={!compact}>
  <section class="panel section activity-panel">
    <div class="section-heading activity-head">
      <div><h2>Execution activity</h2><p class="help">Last 7 UTC days</p></div>
      {#if total}<div class="legend"><span><i class="good-bar"></i>Success</span><span><i class="fail-bar"></i>Failure</span></div>{/if}
    </div>
    {#if total}
      <div class="chart" role="group" aria-label="Daily successful and failed runs">
        <div class="chart-axis" aria-hidden="true">
          {#each ticks as value}<span>{shortCount(value)}</span>{/each}
        </div>
        <div class="chart-plot">
          <div class="chart-grid" aria-hidden="true">{#each ticks as _}<i></i>{/each}</div>
          {#each data.activity as day (day.day)}
            <div class="chart-day" title={day.day + ' · ' + count(day.success) + ' successful · ' + count(day.failures) + ' failed'}>
              <div class="bar-track" role="img" aria-label={day.day + ': ' + day.success + ' successful and ' + day.failures + ' failed'}>
                {#if day.failures}<span class="bar fail-bar" style:height={day.failures / scale * 100 + '%'}></span>{/if}
                {#if day.success}<span class="bar good-bar" style:height={day.success / scale * 100 + '%'}></span>{/if}
              </div>
              <span>{dayLabel.format(new Date(day.day))}</span>
            </div>
          {/each}
        </div>
      </div>
    {:else}<div class="empty chart-empty"><span class="empty-icon"><Activity size={22}/></span><p>Execution activity appears after your first run.</p></div>{/if}
  </section>
  {#if !compact}
    <section class="panel section">
      <div class="section-heading"><h2>Upcoming runs</h2><a href="/jobs" class="subtle-link">View jobs <ArrowUpRight size={14}/></a></div>
      {#if !data.upcoming.length}<p class="help compact-empty">No upcoming runs.</p>{/if}
      <ul class="plain-list run-list">{#each data.upcoming as job (job.id)}
        <li><a class="run-title" href={'/jobs/' + job.id}><Clock3 size={15}/><span>{job.name}</span></a>
          <time class="run-time" datetime={new Date(job.next).toISOString()}>{when(job.next, timezone)}</time></li>
      {/each}</ul>
    </section>
  {/if}
</div>
{#if !compact}
  <section class="panel section">
    <div class="section-heading"><h2>Recent failures</h2><a class="subtle-link" href="/logs?outcome=failure">View logs <ArrowUpRight size={14}/></a></div>
    {#if !data.recent.length}<p class="help compact-empty">No failed attempts recorded.</p>{/if}
    <ul class="plain-list failure-list">{#each data.recent as attempt (attempt.id)}
      <li><div class="failure-item"><span class="failure-icon"><TriangleAlert size={16}/></span>
        <span><strong>{attempt.job_name}</strong><small>{attempt.error ?? attempt.outcome}</small></span></div>
        <time class="run-time" datetime={new Date(attempt.started).toISOString()}>{when(attempt.started, timezone)}</time>
      </li>
    {/each}</ul>
  </section>
{/if}
