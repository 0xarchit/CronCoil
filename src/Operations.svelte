<script lang="ts">
  import { onMount } from 'svelte';
  import { RefreshCw } from '@lucide/svelte';
  import { api, message, parseLocal, when } from './client';
  import type { Job, MaintenanceWindow, MonitoringState } from './model';
  import ActionNotice from './ActionNotice.svelte';
  import ConfirmAction from './ConfirmAction.svelte';
  import EmptyState from './EmptyState.svelte';
  import FormField from './FormField.svelte';
  import IconButton from './IconButton.svelte';
  import PageHeading from './PageHeading.svelte';
  import PageSkeleton from './PageSkeleton.svelte';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { timezone }: { timezone: string } = $props();
  let workspace = $state<MonitoringState>();
  let jobs = $state<Job[]>([]);
  let pending = $state('');
  let confirmation = $state<ConfirmAction>();
  let feedback = $state('');
  let failure = $state<{ section: string; text: string }>();
  let loadIssue = $state('');
  let fetching = $state(true);
  let maintenanceName = $state('');
  let subjects = $state<string[]>([]);
  let starts = $state('');
  let ends = $state('');
  let clock = $state(Date.now());
  let active = true;
  let controller: AbortController | undefined;
  let choices = $derived([...jobs, ...(workspace?.heartbeats ?? [])]);

  async function refresh(includeJobs = false) {
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    fetching = true;
    loadIssue = '';
    try {
      const [next, list] = await Promise.all([
        api<MonitoringState>('monitoring', 'GET', undefined, signal),
        includeJobs ? api<Job[]>('jobs', 'GET', undefined, signal) : undefined,
      ]);
      if (signal.aborted) return;
      workspace = next;
      if (list) jobs = list;
      clock = Date.now();
    } catch (error) { if (!signal.aborted) loadIssue = message(error); }
    finally { if (!signal.aborted) fetching = false; }
  }
  onMount(() => {
    void refresh(true);
    const timer = setInterval(() => {
      if (!document.hidden && !pending && !fetching) void refresh();
    }, 30_000);
    return () => { active = false; clearInterval(timer); controller?.abort(); };
  });
  async function change(section: string, done: string, operation: () => Promise<unknown>) {
    if (pending) return;
    pending = section;
    failure = undefined;
    try {
      await operation();
      if (active) { feedback = done; await refresh(); }
    } catch (error) { if (active) failure = { section, text: message(error) }; }
    finally { pending = ''; }
  }
  function saveMaintenance(event: SubmitEvent) {
    event.preventDefault();
    void change('maintenance', 'Maintenance scheduled.', async () => {
      await api<MaintenanceWindow>('maintenance', 'POST', { name: maintenanceName, subjects, starts: parseLocal(starts, timezone), ends: parseLocal(ends, timezone) });
      maintenanceName = starts = ends = '';
      subjects = [];
    });
  }
</script>

{#snippet issue(section: string)}
  {#if failure?.section === section}<p class="error" role="alert">{failure.text}</p>{/if}
{/snippet}

<ConfirmAction bind:this={confirmation}/>
<PageHeading title="Operations" description="Track private incidents and planned downtime.">
  {#snippet actions()}<IconButton label="Refresh operations" disabled={fetching || !!pending} onclick={() => refresh(true)}><RefreshCw size={16} class={fetching ? 'spin' : ''}/></IconButton>{/snippet}
</PageHeading>
{#if feedback}<ActionNotice text={feedback} dismiss={() => feedback = ''}/>{/if}
{#if loadIssue}<p class="error" role="alert">{loadIssue}<button type="button" onclick={() => refresh(true)}>Retry</button></p>{/if}
{#if !workspace && fetching}<PageSkeleton title="Loading operations" layout="rows"/>{/if}
{#if workspace}<div class="operations-grid">
    <Panel title="Incidents" description="Two consecutive failed runs open an incident. The next successful run resolves it.">
      {@render issue('incidents')}
      {#if !workspace.incidents.length}<EmptyState text="No incidents recorded."/>{:else}
        <ul class="plain-list operations-list">{#each workspace.incidents as item (item.id)}
          <li><div><strong>{item.name}</strong><small>Opened {when(item.opened, timezone)}</small>
            {#if item.acknowledged}<small>Acknowledged {when(item.acknowledged, timezone)}</small>{/if}
            {#if item.resolved}<small>Resolved {when(item.resolved, timezone)}</small>{/if}</div>
            <div class="actions"><StatusBadge label={item.resolved ? 'Resolved' : 'Open'} tone={item.resolved ? 'success' : 'failure'}/>
              {#if !item.acknowledged && !item.resolved}<button type="button" disabled={!!pending} onclick={() => change('incidents', 'Incident acknowledged.', () => api('incidents/' + item.id + '/acknowledge', 'POST'))}>Acknowledge</button>{/if}</div>
          </li>
        {/each}</ul>
      {/if}
    </Panel>

    <Panel title="Maintenance" description="Checks keep running during a window. CronCoil suppresses alerts for the selected monitors.">
      {@render issue('maintenance')}
      {#if workspace.maintenance.length}<ul class="plain-list operations-list">{#each workspace.maintenance as window (window.id)}
        <li><div><strong>{window.name}</strong><small>{when(window.starts, timezone)} to {when(window.ends, timezone)} · {window.subjects.length} selected</small></div>
          <div class="actions"><StatusBadge label={window.starts <= clock && window.ends > clock ? 'Active' : 'Scheduled'} tone="paused"/>
            <button type="button" disabled={!!pending} onclick={event => confirmation?.show({
              title: 'Cancel ' + window.name + '?', label: 'Cancel window',
              description: 'This window will stop suppressing alerts for its selected monitors.',
              trigger: event.currentTarget,
              run: () => void change('maintenance', 'Maintenance cancelled.', () => api('maintenance/' + window.id, 'DELETE')),
            })}>Cancel window</button></div></li>
      {/each}</ul>{:else}<EmptyState text="No maintenance scheduled."/>{/if}
      <details class="operation-form"><summary>Schedule maintenance</summary>
        <form onsubmit={saveMaintenance} class="stack" aria-label="Schedule maintenance">
          <FormField label="Window name"><input required maxlength="100" bind:value={maintenanceName}/></FormField>
          <div class="fields"><label>Starts ({timezone})<input required type="datetime-local" bind:value={starts}/></label>
            <label>Ends ({timezone})<input required type="datetime-local" bind:value={ends}/></label></div>
          <fieldset class="operation-choices"><legend>Jobs and heartbeats</legend>
            {#each choices as choice (choice.id)}<label class="check"><input type="checkbox" value={choice.id} bind:group={subjects}/> {choice.name}</label>
            {:else}<p class="help">Create a monitor first.</p>{/each}
          </fieldset>
          <div class="actions"><button class="primary" disabled={!!pending || !subjects.length}>Save window</button></div>
        </form>
      </details>
    </Panel>

  </div>
{/if}
