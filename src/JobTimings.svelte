<script lang="ts">
  import { onDestroy } from 'svelte';
  import { LoaderCircle, RefreshCw } from '@lucide/svelte';
  import { api, message, when } from './client';
  import type { HistoryRange, TimingSample, TimingTrend } from './model';
  import TimingChart from './TimingChart.svelte';
  import RangePicker from './RangePicker.svelte';

  let { job, timezone, saveWriteMode }: { job: string; timezone: string; saveWriteMode: boolean } = $props();
  let open = $state(false);
  let data = $state<TimingSample[]>();
  let loadedAt = $state<number>();
  let issue = $state('');
  let loading = $state(false);
  let request: AbortController | undefined;
  let scheduled = $derived(data?.filter(sample => sample.source === 'scheduled' && sample.attempt === 1) ?? []);
  let trendRange = $state<HistoryRange>();
  let trends = $state<Partial<Record<HistoryRange, TimingTrend>>>({});
  let trend = $derived(trendRange ? trends[trendRange] : undefined);
  let trendLoading = $state(false);
  let trendIssue = $state('');
  let trendRequest: AbortController | undefined;
  let sampleCount = $derived(trend?.buckets.reduce((sum, bucket) => sum + bucket.samples, 0) ?? 0);
  let maximum = $derived(Math.max(1, ...(trend?.buckets.map(bucket => bucket.average ?? 0) ?? [])));
  let runSampleCount = $derived(trend?.runs?.reduce((sum, bucket) => sum + bucket.samples, 0) ?? 0);
  let runMaximum = $derived(Math.max(1, ...(trend?.runs?.map(bucket => bucket.average ?? 0) ?? [])));
  onDestroy(() => { request?.abort(); trendRequest?.abort(); });

  async function load(force = false) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    loading = true;
    issue = '';
    try {
      const samples = await api<TimingSample[]>('jobs/' + encodeURIComponent(job) + '/runs?timings=1' + (force ? '&refresh=fresh' : ''), 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) {
        data = samples;
        loadedAt = Date.now();
      }
    } catch (error) {
      if (!controller.signal.aborted) issue = message(error);
    } finally {
      if (request === controller && !controller.signal.aborted) loading = false;
    }
  }
  function toggle() {
    open = !open;
    if (open && !data) void load();
  }
  function refreshTrend() {
    if (trendRange) void loadTrend(trendRange, true);
  }
  async function loadTrend(range: HistoryRange, force = false) {
    trendRange = range;
    trendRequest?.abort();
    trendIssue = '';
    trendLoading = false;
    if (trends[range] && !force) return;
    const controller = new AbortController();
    trendRequest = controller;
    trendLoading = true;
    try {
      const result = await api<TimingTrend>('jobs/' + encodeURIComponent(job) + '/runs?trend=' + range + (force ? '&refresh=fresh' : ''), 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) trends[range] = result;
    } catch (error) { if (!controller.signal.aborted) trendIssue = message(error); }
    finally { if (trendRequest === controller && !controller.signal.aborted) trendLoading = false; }
  }
</script>

<section class="panel section job-timings">
  <div class="section-heading">
    <h2>Timings</h2>
    <button type="button" aria-expanded={open} aria-controls="timing-charts" onclick={toggle}>
      {open ? 'Hide timing charts' : 'Show timing charts'}
    </button>
  </div>
  <div id="timing-charts" hidden={!open}>
    {#if open}
      <p class="help">Up to 30 recent attempts. {saveWriteMode ? 'Save Write Mode keeps detailed records for failed attempts.' : 'History depends on your retention settings.'}</p>
      {#if loading}<p class="inline-progress" role="status"><LoaderCircle size={15} class="spin"/> Loading timing samples…</p>{/if}
      {#if loadedAt}<p class="help">Timing samples refreshed {when(loadedAt, timezone)} <button type="button" disabled={loading} onclick={() => load(true)}><RefreshCw size={14} class={loading ? 'spin' : ''}/> Refresh timings</button></p>{/if}
      {#if issue}<p class="error" role="alert">{issue}<button type="button" onclick={() => load(true)}>Retry</button></p>{/if}
      {#if data}
        <div class="timing-charts">
          <TimingChart title="Recorded attempt duration" samples={data} {timezone} field="duration" empty="No completed attempts with recorded duration."/>
          <TimingChart title="Scheduled start delay" samples={scheduled} {timezone} field="drift" empty="No first scheduled attempts were retained."/>
        </div>
      {/if}
      <div class="trend">
        <div class="section-heading"><h3>Latency trend</h3><RangePicker value={trendRange} label="Latency trend range" select={range => loadTrend(range)}/></div>
        {#if trendLoading}<p class="help" role="status">Loading retained latency…</p>{/if}
        {#if trend?.at}<p class="help">Trend refreshed {when(trend.at, timezone)} <button type="button" disabled={trendLoading} onclick={refreshTrend}><RefreshCw size={14} class={trendLoading ? 'spin' : ''}/> Refresh trend</button></p>{/if}
        {#if trendIssue}<p class="error" role="alert">{trendIssue}<button type="button" onclick={refreshTrend}>Retry</button></p>{/if}
        {#if trend}
          <p class="help">{sampleCount} retained HTTP {sampleCount === 1 ? 'sample' : 'samples'} · window starts {when(trend.since, 'UTC')}</p>
          {#if sampleCount}
            <div class="trend-bars" role="list" aria-label="Average recorded HTTP duration by period">
              {#each trend.buckets as bucket (bucket.at)}
                {@const label = when(bucket.at, 'UTC') + (bucket.average === null ? ' · No samples' : ' · ' + Math.round(bucket.average) + ' ms · ' + bucket.samples + ' samples')}
                <div role="listitem" aria-label={label} title={label} class="trend-slot">
                  {#if bucket.average !== null}<div class="trend-bar" style:height={100 * bucket.average / maximum + '%'}></div>{/if}
                </div>
              {/each}
            </div>
            <details><summary>View latency values</summary><ul class="trend-values">
              {#each trend.buckets as bucket (bucket.at)}
                <li><span>{when(bucket.at, 'UTC')}</span><strong>{bucket.average === null ? 'No samples' : Math.round(bucket.average) + ' ms · ' + bucket.samples + ' samples'}</strong></li>
              {/each}
            </ul></details>
          {:else}<p class="help">No retained HTTP attempt latency samples in this range.</p>{/if}
        {/if}
        {#if trend?.runs}
          <h4>Run response latency</h4>
          <p class="help">{runSampleCount} retained finished {runSampleCount === 1 ? 'run' : 'runs'} with response latency · separate from attempt duration</p>
          {#if runSampleCount}
            <div class="trend-bars" role="list" aria-label="Average run response duration by period">
              {#each trend.runs as bucket (bucket.at)}
                {@const label = when(bucket.at, 'UTC') + (bucket.average === null ? ' · No runs' : ' · ' + Math.round(bucket.average) + ' ms · ' + bucket.samples + ' runs')}
                <div role="listitem" aria-label={label} title={label} class="trend-slot">
                  {#if bucket.average !== null}<div class="trend-bar" style:height={100 * bucket.average / runMaximum + '%'}></div>{/if}
                </div>
              {/each}
            </div>
            <details><summary>View run latency values</summary><ul class="trend-values">
              {#each trend.runs as bucket (bucket.at)}
                <li><span>{when(bucket.at, 'UTC')}</span><strong>{bucket.average === null ? 'No runs' : Math.round(bucket.average) + ' ms · ' + bucket.samples + ' runs'}</strong></li>
              {/each}
            </ul></details>
          {:else}<p class="help">No retained run response latency in this range.</p>{/if}
        {/if}
        {#if !trend && !trendLoading && !trendIssue}<p class="help">Choose a range to load average latency from retained attempts and runs.</p>{/if}
      </div>
    {/if}
  </div>
</section>
