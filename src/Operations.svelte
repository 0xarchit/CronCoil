<script lang="ts">
  import { onMount } from 'svelte';
  import { RefreshCw } from '@lucide/svelte';
  import { api, message, parseLocal, when } from './client';
  import type { HeartbeatMonitor, Job, JobMonitor, MaintenanceWindow, MonitoringState, StatusPage } from './model';
  import ActionNotice from './ActionNotice.svelte';
  import ConfirmAction from './ConfirmAction.svelte';
  import EmptyState from './EmptyState.svelte';
  import FormField from './FormField.svelte';
  import IconButton from './IconButton.svelte';
  import PageHeading from './PageHeading.svelte';
  import PageSkeleton from './PageSkeleton.svelte';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { timezone, monitorSettings = false, publishJobId = null }: {
    timezone: string; monitorSettings?: boolean; publishJobId?: string | null;
  } = $props();
  const heartbeatLabels = { waiting: 'Awaiting first ping', healthy: 'Receiving pings', overdue: 'Deadline missed', disabled: 'Token revoked' };
  let workspace = $state<MonitoringState>();
  let jobs = $state<Job[]>([]);
  let jobMonitors = $state<JobMonitor[]>([]);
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
  let heartbeatName = $state('');
  let interval = $state(5);
  let grace = $state(2);
  let credential = $state<{ id: string; token: string }>();
  let clipboard = $state('');
  let pageTitle = $state('Service status');
  let publicNames = $state<Record<string, string>>({});
  let clock = $state(Date.now());
  let active = true;
  let controller: AbortController | undefined;
  let monitoredJobIds = $derived(new Set(jobMonitors.map(monitor => monitor.jobId)));
  let choices = $derived([
    ...jobs.filter(job => monitoredJobIds.has(job.id)).map(job => ({ id: job.id, name: job.name })),
    ...(workspace?.heartbeats ?? []).map(({ id, name }) => ({ id, name })),
  ]);
  let publicChoices = $derived([
    ...jobs,
    ...jobMonitors.filter(monitor => monitor.id !== monitor.jobId && workspace?.statusPage?.entries.some(entry => entry.id === monitor.id)),
    ...(workspace?.heartbeats ?? []),
  ]);

  function updateStatusForm(page: StatusPage | null) {
    pageTitle = page?.title ?? 'Service status';
    publicNames = Object.fromEntries(page?.entries.map(({ id, label }) => [id, label]) ?? []);
  }
  async function refresh(includeJobs = false) {
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    fetching = true;
    loadIssue = '';
    try {
      const [next, list, monitors] = await Promise.all([
        api<MonitoringState>('monitoring', 'GET', undefined, signal),
        includeJobs ? api<Job[]>('jobs', 'GET', undefined, signal) : undefined,
        includeJobs ? api<JobMonitor[]>('job-monitors', 'GET', undefined, signal) : undefined,
      ]);
      if (signal.aborted) return;
      if (!workspace) {
        updateStatusForm(next.statusPage);
        if (publishJobId && list?.some(job => job.id === publishJobId) && !(publishJobId in publicNames)) publicNames[publishJobId] = '';
      }
      workspace = next;
      if (list) jobs = list;
      if (monitors) jobMonitors = monitors;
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
  async function change(section: string, done: string, operation: () => Promise<void>) {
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
  function createHeartbeat(event: SubmitEvent) {
    event.preventDefault();
    void change('heartbeat', 'Heartbeat monitor created.', async () => {
      const { monitor, token } = await api<{ monitor: HeartbeatMonitor; token: string }>('heartbeats', 'POST', { name: heartbeatName, interval, grace });
      credential = { id: monitor.id, token };
      clipboard = '';
      heartbeatName = '';
    });
  }
  function heartbeatAction(heartbeat: HeartbeatMonitor, action: 'rotate' | 'revoke' | 'delete', trigger: HTMLElement) {
    const { id, name, state } = heartbeat;
    const details = {
      rotate: { title: 'Generate a token for ' + name + '?', label: 'Generate token', done: 'Heartbeat token generated.',
        description: state === 'disabled' ? 'Deadline tracking resumes. Update the sender with the new token.' :
          'The old token stops working immediately. Update the sender with the new token.' },
      revoke: { title: 'Revoke the token for ' + name + '?', label: 'Revoke token', done: 'Heartbeat token revoked.',
        description: 'The token stops working and deadline tracking pauses.' },
      delete: { title: 'Delete ' + name + '?', label: 'Delete heartbeat', done: 'Heartbeat monitor deleted.',
        description: 'Deadline tracking ends and the heartbeat URL stops accepting pings.' },
    }[action];
    confirmation?.show({
      ...details, trigger,
      run: () => void change('heartbeat', details.done, async () => {
        const result = await api<{ token?: string }>('heartbeats/' + id + (action === 'delete' ? '' : '/' + action),
          action === 'delete' ? 'DELETE' : 'POST');
        if (result.token) { credential = { id, token: result.token }; clipboard = ''; }
        else if (credential?.id === id) credential = undefined;
      }),
    });
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); clipboard = 'Copied to clipboard.'; }
    catch { clipboard = 'Clipboard unavailable. Select and copy the text.'; }
  }
  function saveStatus(rotate = false, enabled = true) {
    void change('status', enabled ? 'Status page saved.' : 'Status page disabled.', async () => {
      const entries = publicChoices.filter(choice => choice.id in publicNames).map(({ id }) => ({ id, label: publicNames[id] }));
      const page = await api<StatusPage | null>('status-page', 'PUT', { enabled, rotate, title: pageTitle, entries });
      updateStatusForm(page);
    });
  }
  function confirmStatusChange(rotate: boolean, trigger: HTMLElement) {
    confirmation?.show({
      title: rotate ? 'Rotate the public status link?' : 'Disable the public status page?',
      description: rotate ? 'CronCoil will create a new link. The previous link can remain cached for up to 30 seconds.' :
        'Visitors will lose access to the page. The current link can remain cached for up to 30 seconds.',
      label: rotate ? 'Rotate link' : 'Disable page',
      trigger, run: () => saveStatus(rotate, rotate),
    });
  }
</script>

{#snippet issue(section: string)}
  {#if failure?.section === section}<p class="error" role="alert">{failure.text}</p>{/if}
{/snippet}

<ConfirmAction bind:this={confirmation}/>
{#snippet refreshButton(label: string)}
  <IconButton {label} disabled={fetching || !!pending} onclick={() => refresh(true)}><RefreshCw size={16} class={fetching ? 'spin' : ''}/></IconButton>
{/snippet}
{#if monitorSettings}
  <div class="actions">{@render refreshButton('Refresh monitor settings')}</div>
{:else}
  <PageHeading title="Operations" description="Track outages and planned downtime.">
    {#snippet actions()}{@render refreshButton('Refresh operations')}{/snippet}
  </PageHeading>
{/if}

{#if feedback}<ActionNotice text={feedback} dismiss={() => feedback = ''}/>{/if}
{#if loadIssue}<p class="error" role="alert">{loadIssue}<button type="button" onclick={() => refresh(true)}>Retry</button></p>{/if}
{#if !workspace && fetching}<PageSkeleton title="Loading operations" layout="rows"/>{/if}
{#if workspace}
  <div class="operations-grid">
    {#if !monitorSettings}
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

    {:else}
    <Panel title="Heartbeat monitors" description="Watch scheduled tasks that run outside CronCoil. Missed deadlines use your default notification settings.">
      {@render issue('heartbeat')}
      {#if credential}
        <section class="credential-panel" aria-label="New heartbeat credentials">
          <strong>Save this token now</strong><p class="help">It is shown once. Send it as an Authorization Bearer header with an HTTP POST.</p>
          <label>Heartbeat URL<input readonly value={location.origin + '/api/v1/heartbeat/' + credential.id}/></label>
          <label>Heartbeat token<input readonly value={credential.token}/></label>
          <div class="actions"><button type="button" onclick={() => credential && copy(credential.token)}>Copy token</button><button type="button" onclick={() => { credential = undefined; clipboard = ''; }}>Done</button>
            {#if clipboard}<span role="status">{clipboard}</span>{/if}</div>
        </section>
      {/if}
      {#if !workspace.heartbeats.length}<EmptyState text="No heartbeat monitors."/>{:else}
        <ul class="plain-list operations-list">{#each workspace.heartbeats as heartbeat (heartbeat.id)}
          <li><div><strong>{heartbeat.name}</strong><small>Every {heartbeat.interval} min · {heartbeat.grace} min grace</small>
            <small>Last ping {when(heartbeat.lastPing, timezone)} · Deadline {when(heartbeat.deadline, timezone)}</small>
            {#if heartbeat.lastMissed}<small>Last missed {when(heartbeat.lastMissed, timezone)}{#if heartbeat.lastRecovered} · Recovered {when(heartbeat.lastRecovered, timezone)}{/if}</small>{/if}</div>
            <div class="operations-actions"><StatusBadge label={heartbeatLabels[heartbeat.state]} tone={heartbeat.state === 'healthy' ? 'success' : heartbeat.state === 'overdue' ? 'failure' : 'paused'}/>
              <div class="actions"><button type="button" disabled={!!pending} onclick={event => heartbeatAction(heartbeat, 'rotate', event.currentTarget)}>{heartbeat.state === 'disabled' ? 'Generate token' : 'Rotate token'}</button>
                {#if heartbeat.state !== 'disabled'}<button type="button" disabled={!!pending} onclick={event => heartbeatAction(heartbeat, 'revoke', event.currentTarget)}>Revoke</button>{/if}
                <button class="danger" type="button" disabled={!!pending} onclick={event => heartbeatAction(heartbeat, 'delete', event.currentTarget)}>Delete</button></div></div>
          </li>
        {/each}</ul>
      {/if}
      <details class="operation-form"><summary>New heartbeat monitor</summary>
        <form class="stack" onsubmit={createHeartbeat} aria-label="New heartbeat monitor">
          <FormField label="Monitor name"><input required maxlength="100" bind:value={heartbeatName}/></FormField>
          <div class="fields"><label>Interval (minutes)<input required type="number" min="5" max="1440" bind:value={interval}/></label>
            <label>Grace period (minutes)<input required type="number" min="0" max={interval} bind:value={grace}/></label></div>
          <div class="actions"><button class="primary" disabled={!!pending}>Create heartbeat</button></div>
        </form>
      </details>
    </Panel>

    <Panel title="Public status page" description="Select the jobs and heartbeats this page should show, then give each a public display name.">
      {@render issue('status')}
      {#if workspace.statusPage}
        <div class="actions"><a class="button" href={'/status/' + workspace.statusPage.slug} target="_blank" rel="noopener noreferrer">Open public status</a>
          <button type="button" disabled={!!pending} onclick={event => confirmStatusChange(true, event.currentTarget)}>Rotate link</button>
          <button class="danger" type="button" disabled={!!pending} onclick={event => confirmStatusChange(false, event.currentTarget)}>Disable page</button></div>
        <p class="help">Link rotation or disabling can take up to 30 seconds to reach visitors.</p>
      {:else}<EmptyState text="Your status page is off."/>{/if}
      <form class="stack" onsubmit={event => { event.preventDefault(); saveStatus(); }} aria-label="Public status page settings">
        <FormField label="Page title"><input required maxlength="100" bind:value={pageTitle}/></FormField>
        <fieldset class="operation-choices"><legend>Public monitors</legend>
          {#each publicChoices as choice (choice.id)}
            <div class="public-choice"><label class="check"><input type="checkbox" checked={choice.id in publicNames}
              onchange={event => { if (event.currentTarget.checked) publicNames[choice.id] = ''; else delete publicNames[choice.id]; }}/> {choice.name}</label>
              {#if choice.id in publicNames}<label>Public display name<input required maxlength="100" bind:value={publicNames[choice.id]}/></label>{/if}</div>
          {:else}<p class="help">Create a job or heartbeat first.</p>{/each}
        </fieldset>
        <div class="actions"><button class="primary" disabled={!!pending || !publicChoices.some(choice => choice.id in publicNames)}>{workspace.statusPage ? 'Save page' : 'Enable status page'}</button></div>
      </form>
    </Panel>
    {/if}
  </div>
{/if}
