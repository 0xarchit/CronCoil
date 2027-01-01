<script lang="ts">
  import { onMount } from 'svelte';
  import { RefreshCw } from '@lucide/svelte';
  import { api, message, parseLocal, when } from './client';
  import type { Incident, Job, MaintenanceWindow, MonitoringIncidentPage, MonitoringState } from './model';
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
  let openIncidents = $state<Incident[]>([]);
  let resolvedIncidents = $state<Incident[]>([]);
  let openNext = $state<string | null>(null);
  let resolvedNext = $state<string | null>(null);
  let openCount = $state(0);
  let resolvedCount = $state(0);
  let incidentView = $state<'open' | 'resolved'>('open');
  let loadingIncidents = $state(false);
  let incidentRequest = 0;
  let pending = $state('');
  let confirmation = $state<ConfirmAction>();
  let feedback = $state('');
  let failure = $state<{ section: string; text: string }>();
  let loadIssue = $state('');
  let jobsIssue = $state('');
  let incidentsIssue = $state('');
  let retryOlderIncidents = $state(false);
  let fetching = $state(true);
  let maintenanceName = $state('');
  let subjects = $state<string[]>([]);
  let starts = $state('');
  let ends = $state('');
  let clock = $state(Date.now());
  let active = true;
  let controller: AbortController | undefined;
  let choices = $derived([...jobs, ...(workspace?.heartbeats ?? [])]);
  let subjectNames = $derived(new Map(choices.map(choice => [choice.id, choice.name])));
  let rows = $derived(incidentView === 'open' ? openIncidents : resolvedIncidents);
  let nextCursor = $derived(incidentView === 'open' ? openNext : resolvedNext);
  let monitoredJobs = $derived(jobs.filter(job => job.monitor?.enabled));
  let heartbeatIds = $derived(new Set((workspace?.heartbeats ?? []).map(item => item.id)));
  // A failed jobs list must not disable a heartbeat-only maintenance window (L27).
  let maintenanceBlocked = $derived(!!pending || !subjects.length ||
    (!!jobsIssue && subjects.some(id => !heartbeatIds.has(id))));
  let deliveryGroups = $derived.by(() => {
    const recent = workspace?.deliveries?.recent ?? [];
    return [
      { key: 'pending', label: 'Pending', items: recent.filter(item => item.finished == null) },
      { key: 'failed', label: 'Failed or skipped', items: recent.filter(item => item.finished != null && item.error != null) },
      { key: 'delivered', label: 'Delivered', items: recent.filter(item => item.finished != null && item.error == null) },
    ].filter(group => group.items.length);
  });
  const monitorSources: Record<string, string> = {
    explicit: 'explicit', tag: 'monitor tag', legacy: 'legacy record', none: 'not configured',
  };
  $effect(() => {
    const boundaries = (workspace?.maintenance ?? []).flatMap(window => [window.starts, window.ends])
      .filter(boundary => boundary > clock);
    if (!boundaries.length) return;
    // Update the visible state at the next boundary without refreshing the workspace.
    const delay = Math.max(0, Math.min(...boundaries) - Date.now());
    const timer = setTimeout(() => { clock = Date.now(); }, Math.min(delay, 2_147_483_647));
    return () => clearTimeout(timer);
  });

  async function loadIncidents(state: 'open' | 'resolved', append: boolean, signal = controller?.signal) {
    if (signal?.aborted) return;
    const request = ++incidentRequest;
    loadingIncidents = true;
    incidentsIssue = '';
    try {
      const cursor = append ? (state === 'open' ? openNext : resolvedNext) : null;
      const page = await api<MonitoringIncidentPage>('incidents?state=' + state +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), 'GET', undefined, signal);
      if (signal?.aborted || request !== incidentRequest) return;
      openCount = page.counts.open;
      resolvedCount = page.counts.resolved;
      if (state === 'open') {
        openIncidents = append ? [...openIncidents, ...page.rows] : page.rows;
        openNext = page.next;
      } else {
        resolvedIncidents = append ? [...resolvedIncidents, ...page.rows] : page.rows;
        resolvedNext = page.next;
      }
    } catch (error) {
      if (!signal?.aborted && request === incidentRequest) {
        retryOlderIncidents = append;
        incidentsIssue = message(error);
      }
    }
    finally { if (request === incidentRequest) loadingIncidents = false; }
  }
  async function refresh(includeJobs = false) {
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    fetching = true;
    loadIssue = '';
    if (includeJobs) jobsIssue = '';
    try {
      // Monitoring and the job prerequisite load independently so one failure keeps the other section usable (M13).
      const [next, list] = await Promise.allSettled([
        api<MonitoringState>('monitoring', 'GET', undefined, signal),
        includeJobs ? api<Job[]>('jobs', 'GET', undefined, signal) : Promise.resolve(undefined),
      ]);
      if (signal.aborted) return;
      if (next.status === 'fulfilled') {
        workspace = next.value;
        clock = Date.now();
      } else loadIssue = message(next.reason);
      if (includeJobs) {
        if (list.status === 'fulfilled') {
          if (list.value) jobs = list.value;
          jobsIssue = '';
        } else jobsIssue = message(list.reason);
      }
      if (next.status === 'fulfilled') await loadIncidents(incidentView, false, signal);
    } catch (error) { if (!signal.aborted) loadIssue = message(error); }
    finally { if (!signal.aborted) fetching = false; }
  }
  function switchIncidents(state: 'open' | 'resolved') {
    if (incidentView === state) return;
    incidentView = state;
    void loadIncidents(state, false);
  }
  onMount(() => {
    void refresh(true);
    return () => { active = false; controller?.abort(); };
  });
  async function change(section: 'incidents' | 'maintenance', done: string, operation: () => Promise<unknown>) {
    if (pending) return;
    pending = section;
    failure = undefined;
    try {
      await operation();
      if (active) {
        feedback = done;
        if (section === 'maintenance') await refresh();
      }
    } catch (error) { if (active) failure = { section, text: message(error) }; }
    finally { pending = ''; }
  }
  function acknowledgeIncident(item: Incident) {
    return change('incidents', 'Incident acknowledged.', async () => {
      const updated = await api<Incident>('incidents/' + item.id + '/acknowledge', 'POST');
      if (updated.resolved === null) {
        openIncidents = openIncidents.map(row => row.id === item.id ? updated : row);
      } else {
        // The monitor can recover while acknowledgement is in flight.
        openIncidents = openIncidents.filter(row => row.id !== item.id);
        openCount = Math.max(0, openCount - 1);
        resolvedCount += 1;
      }
    });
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
<PageHeading title="Operations" description="Track private incidents, monitoring rules and planned downtime.">
  {#snippet actions()}<IconButton label="Refresh operations" disabled={fetching || !!pending} onclick={() => refresh(true)}><RefreshCw size={16} class={fetching ? 'spin' : ''}/></IconButton>{/snippet}
</PageHeading>
{#if feedback}<ActionNotice text={feedback} dismiss={() => feedback = ''}/>{/if}
{#if loadIssue}<p class="error" role="alert">{loadIssue}<button type="button" onclick={() => refresh(true)}>Retry</button></p>{/if}
{#if !workspace && fetching}<PageSkeleton title="Loading operations" layout="rows"/>{/if}
{#if workspace}<div class="operations-grid">
    <div class="operations-column">
    <Panel title="Incidents" description="Monitored jobs open an incident at their failure threshold and resolve at their recovery threshold. Heartbeat monitors open one when overdue and resolve on the next ping.">
      {@render issue('incidents')}
      {#if incidentsIssue}<p class="error" role="alert">{retryOlderIncidents ? 'Could not load older incidents' : 'Incident history unavailable'} · {incidentsIssue}
        <button type="button" disabled={!!pending || fetching || loadingIncidents} onclick={() => loadIncidents(incidentView, retryOlderIncidents)}>Retry history</button></p>{/if}
      <div class="actions" role="group" aria-label="Incident history">
        <button type="button" aria-pressed={incidentView === 'open'} disabled={loadingIncidents || pending === 'incidents'}
          onclick={() => switchIncidents('open')}>Open ({openCount})</button>
        <button type="button" aria-pressed={incidentView === 'resolved'} disabled={loadingIncidents || pending === 'incidents'}
          onclick={() => switchIncidents('resolved')}>Resolved ({resolvedCount})</button>
      </div>
      {#if loadingIncidents && !rows.length}<p class="help" role="status">Loading incidents…</p>
      {:else if !rows.length && incidentsIssue}{:else if !rows.length}<EmptyState text={incidentView === 'open' ? 'No open incidents.' : 'No resolved incidents recorded.'}/>
      {:else}
        <ul class="plain-list operations-list">{#each rows as item (item.id)}
          <li><div><strong>{item.name}</strong><small>Opened {when(item.opened, timezone)}</small>
            {#if item.acknowledged}<small>Acknowledged {when(item.acknowledged, timezone)}</small>{/if}
            {#if item.resolved}<small>Resolved {when(item.resolved, timezone)}</small>
              {#if item.reason}<small>{item.reason}</small>{/if}
            {/if}</div>
            <div class="actions"><StatusBadge label={item.resolved ? 'Resolved' : 'Open'} tone={item.resolved ? 'success' : 'failure'}/>
              {#if !item.resolved && !item.acknowledged}<button type="button" disabled={!!pending || fetching || loadingIncidents} onclick={() => acknowledgeIncident(item)}>Acknowledge</button>{/if}</div>
          </li>
        {/each}</ul>
        {#if nextCursor}<div class="actions"><button type="button" disabled={fetching || loadingIncidents || !!pending}
          onclick={() => loadIncidents(incidentView, true)}>Load older {incidentView} incidents</button></div>{/if}
      {/if}
    </Panel>

    <Panel title="Maintenance" description="Checks keep running during a window. CronCoil suppresses alerts for the selected monitors and reassesses failures when the window ends.">
      {@render issue('maintenance')}
      {#if workspace.maintenance.length}<ul class="plain-list operations-list">{#each workspace.maintenance as window (window.id)}
        {@const windowState = window.ends <= clock ? 'Ended' : window.starts <= clock ? 'Active' : 'Scheduled'}
        <li><div><strong>{window.name}</strong><small>{when(window.starts, timezone)} to {when(window.ends, timezone)}</small>
          <small>{window.subjects.map(id => subjectNames.get(id) ?? 'Unavailable monitor').join(' · ')}</small></div>
          <div class="actions"><StatusBadge label={windowState} tone={windowState === 'Ended' ? undefined : 'paused'}/>
            {#if windowState !== 'Ended'}
            <button type="button" disabled={!!pending} onclick={event => confirmation?.show({
              title: 'Cancel ' + window.name + '?', label: 'Cancel window',
              description: windowState === 'Active'
                ? 'Alerts suppressed by this window are discarded for monitors without another active window.'
                : 'Remove this scheduled window before it starts.',
              trigger: event.currentTarget,
              run: () => void change('maintenance', 'Maintenance cancelled.', () => api('maintenance/' + window.id, 'DELETE')),
            })}>Cancel window</button>
            {/if}
          </div></li>
      {/each}</ul>{:else}<EmptyState text="No maintenance scheduled."/>{/if}
      <details class="operation-form"><summary>Schedule maintenance</summary>
        <form onsubmit={saveMaintenance} class="stack" aria-label="Schedule maintenance">
          <FormField label="Window name"><input required maxlength="100" bind:value={maintenanceName}/></FormField>
          <div class="fields"><label>Starts ({timezone})<input required type="datetime-local" bind:value={starts}/></label>
            <label>Ends ({timezone})<input required type="datetime-local" bind:value={ends}/></label></div>
          <fieldset class="operation-choices"><legend>Jobs and heartbeats</legend>
            {#if jobsIssue}<p class="error" role="alert">Job subjects are unavailable: {jobsIssue}<button type="button" onclick={() => refresh(true)}>Retry jobs</button></p>{/if}
            {#each choices as choice (choice.id)}<label class="check"><input type="checkbox" value={choice.id} bind:group={subjects}/> {choice.name}</label>
            {:else}<p class="help">Create a monitor first.</p>{/each}
          </fieldset>
          <div class="actions"><button class="primary" disabled={maintenanceBlocked}>Save window</button></div>
        </form>
      </details>
    </Panel>
    </div>

    <div class="operations-column">
    <Panel title="Monitoring policy" description="Private incidents, alert events and public status thresholds are configured independently.">
      <h3>Jobs</h3>
      {#if jobsIssue}<p class="error" role="alert">Job policy unavailable: {jobsIssue}<button type="button" onclick={() => refresh(true)}>Retry jobs</button></p>
      {:else if monitoredJobs.length}<ul class="plain-list operations-list">{#each monitoredJobs as job (job.id)}
        <li><div><strong>{job.name}</strong><small>Incident after {job.monitor.failureThreshold} failure{job.monitor.failureThreshold === 1 ? '' : 's'} · resolves after {job.monitor.recoveryThreshold} success{job.monitor.recoveryThreshold === 1 ? '' : 'es'} · {monitorSources[job.monitor.source] ?? job.monitor.source}</small>
          <small>Alerts: {job.notificationMode === 'off' ? 'off' : job.notificationMode === 'custom' ? 'custom events: ' + job.events.join(', ') : 'workspace defaults'}</small></div></li>
      {/each}</ul>{:else}<p class="help">No jobs are monitored for private incidents.</p>{/if}
      <h3>Heartbeat monitors</h3>
      {#if workspace.heartbeats.length}<ul class="plain-list operations-list">{#each workspace.heartbeats as monitor (monitor.id)}
        <li><div><strong>{monitor.name}</strong><small>{monitor.interval} min interval · {monitor.grace} min grace · {monitor.notificationMode === 'custom' ? 'custom destinations' : monitor.notificationMode === 'off' ? 'notifications off' : 'workspace defaults'}</small>
          <small>Alert events: {monitor.effectiveEvents?.length ? monitor.effectiveEvents.join(', ') : 'none'}</small>
          {#if monitor.notificationWarning}<small class="field-error">{monitor.notificationWarning}</small>{/if}
          {#if monitor.pendingRecovery}<small>{monitor.state === 'paused' ? 'Failure alert on hold while paused' : 'Failure alert pending after maintenance'}</small>{/if}</div>
          <StatusBadge label={monitor.state} tone={monitor.state === 'healthy' ? 'success' : monitor.state === 'overdue' ? 'failure' : 'paused'}/></li>
      {/each}</ul>{:else}<p class="help">No heartbeat monitors configured.</p>{/if}
    </Panel>

    <Panel title="Alert deliveries" description="Recent notification delivery states from monitoring alerts. Pending deliveries remain until delivered, superseded, or removed.">
      {#if workspace.deliveries}
        <p class="help">Pending: {workspace.deliveries.pending} · Delivered: {workspace.deliveries.delivered} · Failed or skipped: {workspace.deliveries.failed}</p>
        {#if deliveryGroups.length}
          {#each deliveryGroups as group (group.key)}
            <h3>{group.label} ({group.items.length})</h3>
            <ul class="plain-list operations-list">{#each group.items as delivery (delivery.id)}
              <li><div><strong>{delivery.name ?? 'Removed destination'}</strong>
                <small>{delivery.event} · {delivery.tries} {delivery.tries === 1 ? 'try' : 'tries'}{#if delivery.finished != null} · {when(delivery.finished, timezone)}{/if}</small>
                {#if delivery.error}<small class="field-error">{delivery.error}</small>{/if}</div>
                <StatusBadge label={delivery.finished == null ? 'Pending' : delivery.error ? 'Undelivered' : 'Delivered'}
                  tone={delivery.finished == null ? 'paused' : delivery.error ? 'failure' : 'success'}/></li>
            {/each}</ul>
          {/each}
        {:else}<p class="help">No recent notification deliveries.</p>{/if}
      {:else}<p class="help">Delivery summary is unavailable. Refresh operations to try again.</p>{/if}
      <div class="actions"><a class="button" href="/settings">Delivery history in Settings</a></div>
    </Panel>
    </div>

    <div class="operations-wide">
    <Panel title="Transition history" description="Ordered failure and recovery transitions recorded for jobs and heartbeat monitors.">
      {#if workspace.transitions?.length}<ul class="plain-list operations-list">{#each workspace.transitions as transition (transition.id)}
        <li><div><strong>{transition.detail ?? transition.subject}</strong><small>{transition.kind} · {transition.event} · sequence {transition.sequence ?? transition.id}</small></div>
          <small>{when(transition.at, timezone)}</small></li>
      {/each}</ul>{:else}<p class="help">No monitor transitions recorded yet.</p>{/if}
    </Panel>
    </div>
  </div>
{/if}
