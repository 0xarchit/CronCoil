<script lang="ts">
  import { onDestroy } from 'svelte';
  import { LoaderCircle } from '@lucide/svelte';
  import { api, message } from './client';
  import type { TimingSample } from './model';
  import TimingChart from './TimingChart.svelte';

  let { job, timezone, saveWriteMode }: { job: string; timezone: string; saveWriteMode: boolean } = $props();
  let open = $state(false);
  let data = $state<TimingSample[]>();
  let issue = $state('');
  let loading = $state(false);
  let request: AbortController | undefined;
  let scheduled = $derived(data?.filter(sample => sample.source === 'scheduled' && sample.attempt === 1) ?? []);
  onDestroy(() => request?.abort());

  async function load() {
    if (loading) return;
    request = new AbortController();
    const signal = request.signal;
    loading = true;
    issue = '';
    try {
      const samples = await api<TimingSample[]>('jobs/' + encodeURIComponent(job) + '/runs?timings=1', 'GET', undefined, signal);
      if (!signal.aborted) data = samples;
    } catch (error) {
      if (!signal.aborted) issue = message(error);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }
  function toggle() {
    open = !open;
    if (open && !data) void load();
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
      {#if issue}<p class="error" role="alert">{issue}<button type="button" onclick={load}>Retry</button></p>{/if}
      {#if data}
        <div class="timing-charts">
          <TimingChart title="Recorded attempt duration" samples={data} {timezone} field="duration" empty="No completed attempts with recorded duration."/>
          <TimingChart title="Scheduled start delay" samples={scheduled} {timezone} field="drift" empty="No first scheduled attempts were retained."/>
        </div>
      {/if}
    {/if}
  </div>
</section>
