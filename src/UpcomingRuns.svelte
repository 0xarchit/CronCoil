<script lang="ts">
  import { onDestroy } from 'svelte';
  import { api, message, when } from './client';
  import type { Job } from './model';

  let { job }: { job: Job } = $props();
  let open = $state(false);
  let loading = $state(false);
  let issue = $state('');
  let preview = $state<{ next: number[]; randomWindowClosed?: boolean; revision: number; nextAt: number | null }>();
  let request: AbortController | undefined;
  let hasPreview = $derived(preview?.revision === job.revision && preview.nextAt === job.next);
  onDestroy(() => request?.abort());

  async function load() {
    request?.abort();
    request = new AbortController();
    const signal = request.signal;
    const { id, revision, next: nextAt, schedule } = job;
    loading = true;
    issue = '';
    try {
      const { next, randomWindowClosed } = await api<{ next: number[]; randomWindowClosed?: boolean }>('preview', 'POST', { ...schedule, job: id }, signal);
      if (!signal.aborted) preview = { next, randomWindowClosed, revision, nextAt };
    } catch (error) {
      if (!signal.aborted) issue = message(error);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }
  function toggle() {
    open = !open;
    if (open && !hasPreview && !loading) void load();
  }
</script>

{#if job.state === 'active'}
  <div class="schedule-forecast">
    <button type="button" aria-expanded={open} aria-controls="forecast-details" onclick={toggle}>
      {open ? 'Hide upcoming runs' : 'Preview upcoming runs'}
    </button>
    <div id="forecast-details" class="preview" hidden={!open}>
      <h3>Upcoming runs</h3>
      <p class="help">Schedule timezone · {job.schedule.timezone}</p>
      {#if loading}<p class="help" role="status">Calculating upcoming runs…</p>
      {:else if issue}<p class="error" role="alert">{issue}<button type="button" onclick={load}>Retry</button></p>
      {:else if !hasPreview}<button type="button" onclick={load}>Refresh upcoming runs</button>
      {:else if preview?.next.length}
        <ol>{#each preview.next as time (time)}<li><time datetime={new Date(time).toISOString()}>{when(time, job.schedule.timezone)}</time></li>{/each}</ol>
      {:else if preview?.randomWindowClosed}<p class="help">No random run fits before expiry.</p>
      {:else}<p class="help">No upcoming occurrences in this schedule.</p>{/if}
      {#if job.schedule.kind.type === 'random' && !(hasPreview && preview?.randomWindowClosed)}<p class="help">CronCoil chooses the following run after the current check completes.</p>{/if}
    </div>
  </div>
{/if}
