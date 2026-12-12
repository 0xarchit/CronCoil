<script lang="ts">
  import { onMount } from 'svelte';
  import { api, message, when } from './client';
  import type { Job, JobMonitor } from './model';
  import ActionNotice from './ActionNotice.svelte';
  import ConfirmAction from './ConfirmAction.svelte';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { jobs, timezone, single = false, refreshing = false }: {
    jobs: Job[]; timezone: string; single?: boolean; refreshing?: boolean;
  } = $props();
  let monitors = $state<JobMonitor[]>([]);
  let loading = $state(true);
  let saving = $state(false);
  let error = $state('');
  let feedback = $state('');
  let name = $state('');
  let jobId = $state('');
  let confirmation = $state<ConfirmAction>();
  let selected = $derived(single ? jobs[0]?.id : jobId);
  let byId = $derived(new Map(jobs.map(job => [job.id, job])));
  let visible = $derived(monitors.filter(monitor => byId.has(monitor.jobId)));

  async function load(signal?: AbortSignal) {
    loading = true;
    error = '';
    try { monitors = await api<JobMonitor[]>('job-monitors', 'GET', undefined, signal); }
    catch (cause) { if (!signal?.aborted) error = message(cause); }
    finally { loading = false; }
  }
  onMount(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });
  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!selected || saving) return;
    saving = true;
    error = ''; feedback = '';
    try {
      const monitor = await api<JobMonitor>('job-monitors', 'POST', { jobId: selected, name });
      monitors = [...monitors, monitor];
      name = '';
      feedback = 'Monitor added.';
    } catch (cause) { error = message(cause); }
    finally { saving = false; }
  }
  function remove(monitor: JobMonitor, trigger: HTMLElement) {
    confirmation?.show({
      title: 'Remove ' + monitor.name + '?', label: 'Remove monitor',
      description: 'The linked job keeps running. This monitor is removed from the public status page.',
      trigger,
      run: async () => {
        saving = true;
        error = ''; feedback = '';
        try {
          await api('job-monitors/' + monitor.id, 'DELETE');
          monitors = monitors.filter(item => item.id !== monitor.id);
          feedback = 'Monitor removed.';
        } catch (cause) { error = message(cause); }
        finally { saving = false; }
      },
    });
  }
</script>

<ConfirmAction bind:this={confirmation}/>
<Panel title={single ? 'Monitors for this job' : 'Job monitors'} description="Each monitor uses the linked job’s schedule and run results.">
  {#if feedback}<ActionNotice text={feedback} dismiss={() => feedback = ''}/>{/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if loading || refreshing}<p class="help" role="status">Loading monitors…</p>{/if}
  {#if !loading && !refreshing && !visible.length}<p class="help">No monitors linked yet.</p>{/if}
  {#if visible.length}
    <ul class="plain-list operations-list" aria-label="Linked job monitors">
      {#each visible as monitor (monitor.id)}
        {@const job = byId.get(monitor.jobId)!}
        <li><div><strong>{monitor.name}</strong>
          {#if !single}<small>Job <a href={'/jobs/' + job.id}>{job.name}</a></small>{/if}
          <small>Next check {when(job.next, timezone)}</small></div>
          <div class="actions">
            <StatusBadge label={job.state === 'active' ? job.last ?? 'Awaiting first run' : job.state} tone={job.state === 'active' ? job.last ?? 'active' : job.state}/>
            {#if monitor.id !== monitor.jobId}<button type="button" disabled={saving} onclick={event => remove(monitor, event.currentTarget)} aria-label={'Remove ' + monitor.name}>Remove</button>{/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
  {#if jobs.length}
    <form class="stack" aria-label="Link existing job to a monitor" onsubmit={add}>
      {#if !single}<label>Existing cron job<select bind:value={jobId} required disabled={saving}>
        <option value="">Choose a job</option>
        {#each jobs as job (job.id)}<option value={job.id}>{job.name}</option>{/each}
      </select></label>{/if}
      <label>Monitor name<input bind:value={name} required maxlength="100" disabled={saving}/></label>
      <div class="actions"><button class="primary" disabled={loading || saving || !selected || !name.trim()}>{saving ? 'Saving…' : 'Add monitor'}</button>
        <a href="/operations">Manage public status</a></div>
    </form>
  {:else if !refreshing}<a class="button" href="/jobs">Open jobs</a>{/if}
</Panel>
