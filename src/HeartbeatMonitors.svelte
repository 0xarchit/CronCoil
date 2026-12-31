<script lang="ts">
  import { onMount } from 'svelte';
  import { api, message, when } from './client';
  import type { HeartbeatAlertEvent, HeartbeatEvent, HeartbeatMonitor, Notification, NotificationMode, NotificationPolicy } from './model';
  import ConfirmAction from './ConfirmAction.svelte';
  import PageHeading from './PageHeading.svelte';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { timezone, route, navigate }: { timezone: string; route: string; navigate: (url: string) => void } = $props();
  const base = '/heartbeats';
  const labels = { waiting: 'Awaiting first ping', healthy: 'Healthy', overdue: 'Overdue', disabled: 'Token revoked', paused: 'Paused' };
  let parts = $derived(route.split('/'));
  let id = $derived(parts[2] && parts[2] !== 'new' ? parts[2] : '');
  let creating = $derived(parts[2] === 'new');
  let editing = $derived(parts[3] === 'edit');
  let list = $state<HeartbeatMonitor[]>([]);
  let item = $state<HeartbeatMonitor>();
  let history = $state<HeartbeatEvent[]>([]);
  let channels = $state<Notification[]>([]);
  let defaults = $state<NotificationPolicy>();
  let form = $state({ name: '', interval: 5, grace: 2, notificationMode: 'default' as NotificationMode,
    notificationIds: [] as string[], notificationEvents: ['failure', 'recovery'] as HeartbeatAlertEvent[] });
  let issued = $state<{ id: string; token: string }>();
  let error = $state('');
  let feedback = $state('');
  let loading = $state(true);
  let pending = $state(false);
  let confirmation = $state<ConfirmAction>();
  const heartbeatUrl = (value: string) => location.origin + '/api/v1/heartbeat/' + value;
  const resource = (value: string) => 'heartbeats/' + value;
  const tone = (value: HeartbeatMonitor['state']) => value === 'healthy' ? 'success' : value === 'overdue' ? 'failure' : 'paused';
  let defaultHeartbeatEvents = $derived((defaults?.events ?? []).filter((event): event is HeartbeatAlertEvent => event === 'failure' || event === 'recovery'));
  let defaultWarning = $derived(!defaults ? '' : !defaults.notificationIds.length ? 'Workspace defaults have no notification destinations yet.'
    : !defaultHeartbeatEvents.includes('failure') ? 'Workspace defaults never send failure alerts, so this monitor stays silent when its deadline passes.' : '');

  async function load(signal?: AbortSignal) {
    loading = true;
    error = '';
    try {
      if (id) {
        const result = await api<{ monitor: HeartbeatMonitor; history: HeartbeatEvent[] }>(resource(id), 'GET', undefined, signal);
        item = result.monitor;
        history = result.history;
        const { name, interval, grace, notificationMode, notificationIds, notificationEvents } = item;
        form = { name, interval, grace, notificationMode: notificationMode ?? 'default', notificationIds: notificationIds ?? [],
          notificationEvents: notificationMode === 'custom' && notificationEvents?.length ? [...notificationEvents] : ['failure', 'recovery'] };
      } else if (!creating) list = await api<HeartbeatMonitor[]>('heartbeats', 'GET', undefined, signal);
      if (creating || editing) {
        const loaded = await api<{ defaults: NotificationPolicy; targets: Notification[] }>('notifications/targets', 'GET', undefined, signal);
        channels = loaded.targets;
        defaults = loaded.defaults;
      }
    } catch (cause) { if (!signal?.aborted) error = message(cause); }
    finally { loading = false; }
  }
  onMount(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });
  async function change(action: () => Promise<void>, text: string) {
    if (pending) return;
    pending = true;
    error = ''; feedback = '';
    try { await action(); feedback = text; }
    catch (cause) { error = message(cause); }
    finally { pending = false; }
  }
  function save(event: SubmitEvent) {
    event.preventDefault();
    void change(async () => {
      const payload = {
        name: form.name, interval: form.interval, grace: form.grace, notificationMode: form.notificationMode,
        notificationIds: form.notificationMode === 'custom' ? form.notificationIds : [],
        ...(form.notificationMode === 'custom' ? { notificationEvents: form.notificationEvents } : {}),
        ...(item && !creating ? { revision: item.revision } : {}),
      };
      if (creating) {
        const { monitor, token } = await api<{ monitor: HeartbeatMonitor; token: string }>('heartbeats', 'POST', payload);
        item = monitor;
        issued = { id: monitor.id, token };
      } else {
        item = await api<HeartbeatMonitor>(resource(id), 'PUT', payload);
        navigate(base + '/' + id);
      }
    }, creating ? 'Heartbeat monitor created.' : 'Heartbeat monitor saved.');
  }
  function act(monitor: HeartbeatMonitor, command: 'pause' | 'resume' | 'rotate' | 'revoke' | 'delete', trigger: HTMLElement) {
    const generating = command === 'rotate' && monitor.state === 'disabled';
    const run = () => void change(async () => {
      if (command === 'delete') {
        await api(resource(monitor.id), 'DELETE');
        navigate(base);
        return;
      }
      if (command === 'rotate') {
        const { token } = await api<{ token: string }>(resource(monitor.id) + '/rotate', 'POST');
        issued = { id: monitor.id, token };
      } else if (command === 'revoke') {
        await api(resource(monitor.id) + '/revoke', 'POST');
        issued = undefined;
      } else item = await api<HeartbeatMonitor>(resource(monitor.id) + '/' + command, 'POST');
      await load();
    }, command === 'revoke' ? 'Heartbeat token revoked.' : 'Heartbeat monitor updated.');
    if (command === 'resume') run();
    else confirmation?.show({
      title: (generating ? 'Generate token for' : { pause: 'Pause', rotate: 'Rotate token for', revoke: 'Revoke token for', delete: 'Delete' }[command]) + ' ' + monitor.name + '?',
      label: generating ? 'Generate token' : { pause: 'Pause monitor', rotate: 'Rotate token', revoke: 'Revoke token', delete: 'Delete monitor' }[command],
      description: generating ? 'Save the new token and update the sender to start receiving check-ins again.' :
        command === 'rotate' ? 'Update the sender with the new token. The previous token stops working immediately.' :
        command === 'revoke' ? 'The current token stops working immediately. Deadline checks stop until you generate a new token.' :
        command === 'delete' ? 'Its public components will show that this source is unavailable.' : 'Deadline checks and alerts pause until you resume the monitor.',
      trigger, run
    });
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); feedback = 'Copied to clipboard.'; }
    catch { error = 'Clipboard unavailable. Copy the text from the field.'; }
  }
</script>

<ConfirmAction bind:this={confirmation}/>
{#if error}<p role="alert" class="error">{error}</p>{/if}
{#if feedback}<p role="status" class="help">{feedback}</p>{/if}
{#if loading}<p role="status" class="help">Loading heartbeat monitors…</p>{/if}
{#if !id && !creating}
  <PageHeading title="Heartbeat Monitors" description="Track check-ins from jobs that run outside CronCoil.">
    {#snippet actions()}<a class="button primary" href={base + '/new'}>Create heartbeat monitor</a>
      <button type="button" onclick={() => load()} disabled={loading || pending}>Refresh</button>{/snippet}
  </PageHeading>
  {#if list.length}
    <section class="panel table-panel"><div class="table-scroll"><table aria-label="Heartbeat monitors">
      <thead><tr><th>Name</th><th>Health</th><th>Interval and grace</th><th>Last heartbeat</th><th>Deadline</th></tr></thead>
      <tbody>{#each list as monitor (monitor.id)}<tr>
        <td><a class="row-link" href={base + '/' + monitor.id}>{monitor.name}</a>
          {#if monitor.notificationWarning}<small class="field-error">{monitor.notificationWarning}</small>{/if}</td>
        <td><StatusBadge label={labels[monitor.state]} tone={tone(monitor.state)}/></td>
        <td>{monitor.interval} min · {monitor.grace} min grace</td><td>{when(monitor.lastPing, timezone)}</td><td>{when(monitor.deadline, timezone)}</td>
      </tr>{/each}</tbody>
    </table></div></section>
  {:else if !loading && !error}<p class="help">Create a monitor to receive check-ins from an external task.</p>{/if}
{:else}
  <a class="back" href={id && editing ? base + '/' + id : base}>Back to {id && editing ? 'monitor' : 'heartbeat monitors'}</a>
  <PageHeading title={creating ? 'Create heartbeat monitor' : editing ? 'Edit heartbeat monitor' : item?.name ?? 'Heartbeat monitor'}>
    {#snippet actions()}{#if item && !editing && !creating}<a class="button" href={base + '/' + item.id + '/edit'}>Edit</a>
      <button type="button" onclick={() => load()} disabled={loading || pending}>Refresh</button>{/if}{/snippet}
  </PageHeading>
  {#if issued}
    <section class="panel section credential-panel" aria-label="New heartbeat credentials">
      <strong>Save this token now</strong><p>Send an HTTP POST to the endpoint with this token as a Bearer credential.</p>
      <label>Heartbeat URL<input readonly value={heartbeatUrl(issued.id)}/></label>
      <label>Heartbeat token<input readonly value={issued.token}/></label>
      <div class="actions"><button type="button" onclick={() => issued && copy(issued.token)}>Copy token</button>
        <button type="button" onclick={() => { if (issued && creating) navigate(base + '/' + issued.id); else issued = undefined; }}>Done</button></div>
    </section>
  {/if}
  {#if !loading && (creating && !issued || editing && item)}
    <section class="panel section"><form class="stack" aria-label="Heartbeat monitor settings" onsubmit={save}>
      <label>Monitor name<input required maxlength="100" bind:value={form.name}/></label>
      <div class="fields">
        <label>Interval (minutes)<input required type="number" min="5" max="1440" bind:value={form.interval}/></label>
        <label>Grace period (minutes)<input required type="number" min="0" max={form.interval} bind:value={form.grace}/></label>
      </div>
      <label>Notifications<select bind:value={form.notificationMode}><option value="default">Use workspace defaults</option>
        <option value="custom">Select destinations</option><option value="off">Off</option></select></label>
      {#if form.notificationMode === 'custom'}
        <fieldset class="operation-choices"><legend>Destinations</legend>
          {#each channels as channel (channel.id)}<label class="check"><input type="checkbox" value={channel.id} bind:group={form.notificationIds}/> {channel.name}</label>
          {:else}<p class="help">Add a notification destination in Settings.</p>{/each}
        </fieldset>
        <fieldset class="operation-choices"><legend>Alert events</legend>
          <label class="check"><input type="checkbox" value="failure" bind:group={form.notificationEvents}/> Failure</label>
          <label class="check"><input type="checkbox" value="recovery" bind:group={form.notificationEvents}/> Recovery</label>
          <small class="help">Heartbeats report failure and recovery events; repeated-failure thresholds do not apply.</small>
        </fieldset>
        {#if !form.notificationEvents.includes('failure')}<p class="help" role="status">Failure alerts are not selected, so this monitor stays silent when its deadline passes.</p>{/if}
      {:else if form.notificationMode === 'default'}
        <p class="help">Workspace defaults send the {defaultHeartbeatEvents.length ? defaultHeartbeatEvents.join(' and ') : 'no supported heartbeat'} event{defaultHeartbeatEvents.length === 1 ? '' : 's'} to {defaults?.notificationIds.length ?? 0} configured destination{defaults?.notificationIds.length === 1 ? '' : 's'}. Only Failure and Recovery apply to heartbeats.</p>
        {#if defaultWarning}<p class="field-error" role="alert">{defaultWarning}</p>{/if}
      {/if}
      <button class="primary" disabled={pending}>{creating ? 'Create heartbeat' : 'Save monitor'}</button>
    </form></section>
  {:else if item && !creating && !editing}
    {@const state = item.state}
    <Panel title="Health">
      {#snippet actions()}<StatusBadge label={labels[state]} tone={tone(state)}/>{/snippet}
      <dl class="details heartbeat-details">
        <div><dt>Expected interval</dt><dd>{item.interval} minutes</dd></div>
        <div><dt>Grace period</dt><dd>{item.grace} minutes</dd></div>
        <div><dt>Last heartbeat</dt><dd>{when(item.lastPing, timezone)}</dd></div>
        {#if item.lastStart}<div><dt>Last start signal</dt><dd>{when(item.lastStart, timezone)}</dd></div>{/if}
        <div><dt>Next expected</dt><dd>{when(item.deadline === null ? null : item.deadline - item.grace * 60_000, timezone)}</dd></div>
        <div><dt>Deadline</dt><dd>{when(item.deadline, timezone)}</dd></div>
        <div><dt>Notifications</dt><dd>{item.notificationMode === 'custom' ? 'Selected destinations' : item.notificationMode === 'off' ? 'Off' : 'Workspace defaults'}</dd></div>
        <div><dt>Alert events</dt><dd>{item.effectiveEvents?.length ? item.effectiveEvents.join(', ') : 'None'}</dd></div>
      </dl>
      {#if item.notificationWarning}<p class="field-error" role="alert">{item.notificationWarning}</p>{/if}
      {#if item.pendingRecovery}<p class="help" role="status">A failure alert is waiting for the active maintenance window to end.</p>{/if}
      <label>Heartbeat URL<input readonly value={heartbeatUrl(item.id)}/></label>
      <p class="help">POST to the URL for success, or append <code>/start</code>, <code>/success</code>, or <code>/fail</code>. A start records activity and leaves the deadline unchanged.</p>
      <div class="actions"><button type="button" onclick={() => item && copy(heartbeatUrl(item.id))}>Copy URL</button>
        {#if item.state !== 'disabled'}<button type="button" disabled={pending} onclick={event => item && act(item, item.state === 'paused' ? 'resume' : 'pause', event.currentTarget)}>{item.state === 'paused' ? 'Resume' : 'Pause'}</button>{/if}
        <button type="button" disabled={pending} onclick={event => item && act(item, 'rotate', event.currentTarget)}>{item.state === 'disabled' ? 'Generate token' : 'Rotate token'}</button>
        {#if item.state !== 'disabled'}<button class="danger" type="button" disabled={pending} onclick={event => item && act(item, 'revoke', event.currentTarget)}>Revoke token</button>{/if}
        <button type="button" disabled={pending} onclick={event => item && act(item, 'delete', event.currentTarget)}>Delete</button></div>
    </Panel>
    <Panel title="Heartbeat history">
      {#if history.length}<ul class="plain-list operations-list">{#each history as entry, index (index)}
        <li><strong>{entry.event}</strong><span>{when(entry.at, timezone)}</span></li>
      {/each}</ul>{:else}<p class="help">No heartbeat events recorded yet.</p>{/if}
    </Panel>
  {/if}
{/if}
<style>
  .heartbeat-details { grid-template-columns: repeat(auto-fit, minmax(min(100%, 9rem), 1fr)); }
</style>
