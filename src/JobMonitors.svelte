<script lang="ts">
  import { when } from './client';
  import type { Job } from './model';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { jobs, timezone, refreshing = false }: { jobs: Job[]; timezone: string; refreshing?: boolean } = $props();
</script>

<Panel title="Job monitors" description="Each job has its own schedule and health. Choose which jobs to share on your public status page.">
  {#if refreshing && !jobs.length}
    <p class="help" role="status">Loading monitors…</p>
  {:else if !jobs.length}
    <p class="help">Create a job to start monitoring.</p>
    <a class="button" href="/jobs">Open jobs</a>
  {:else}
    <ul class="plain-list operations-list" aria-label="Job monitors">
      {#each jobs as job (job.id)}
        <li><div><a class="row-link" href={'/jobs/' + job.id}>{job.name}</a><small>Next check {when(job.next, timezone)}</small></div>
          <div class="actions">
            <StatusBadge label={job.state === 'active' ? job.last ?? 'Awaiting first run' : job.state}
              tone={job.state === 'active' ? job.last ?? 'active' : job.state}/>
            <a class="button" href={'/monitors?publish=' + job.id}>Public status<span class="sr-only"> for {job.name}</span></a>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</Panel>
