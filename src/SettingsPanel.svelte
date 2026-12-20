<script lang="ts">
  import { untrack } from 'svelte';
  import { Bell, BellRing, Globe2, LoaderCircle, Pencil, Save, Shield, Trash2 } from '@lucide/svelte';
  import { api, message, when } from './client';
  import NotificationFields from './NotificationFields.svelte';
  import type { Delivery, Notification, NotificationPolicy, Settings } from './model';
  let { settings, targets, defaults, deliveries, savePreferences, saveDefaults, saveTarget, removeTarget, revoke }: {
    settings: Settings; targets: Notification[]; deliveries: Delivery[];
    defaults: NotificationPolicy;
    savePreferences: (settings: Settings) => void; saveDefaults: (policy: NotificationPolicy) => void;
    saveTarget: (target: Notification) => void; removeTarget: (id: string) => void; revoke: () => Promise<void>;
  } = $props();
  function initial() { return { draft: { ...settings }, hosts: settings.allowlist.join('\n') }; }
  let { draft, hosts } = $state(initial());
  function initialDefaults(): NotificationPolicy {
    return { ...defaults, notificationIds: [...defaults.notificationIds], events: [...defaults.events] };
  }
  let policy = $state(initialDefaults());
  function newTarget(): Notification { return { id: '', name: '', type: 'webhook', url: '', token: '', chat: '' }; }
  let target = $state(newTarget());
  let issue = $state('');
  let info = $state('');
  let deliveryTest = $state<{ id: string; text: string; failed?: boolean }>();
  type Action = 'settings' | 'defaults' | 'target' | 'test' | 'remove' | 'revoke';
  let busy = $state<Action>();
  let appliedSettings: Settings | undefined;
  let appliedDefaults: NotificationPolicy | undefined;

  $effect(() => {
    const current = settings;
    untrack(() => {
      if (appliedSettings && JSON.stringify(draft) === JSON.stringify(appliedSettings) &&
          hosts === appliedSettings.allowlist.join('\n')) {
        draft = { ...current };
        hosts = current.allowlist.join('\n');
      }
      appliedSettings = current;
    });
  });
  $effect(() => {
    const current = defaults;
    untrack(() => {
      if (appliedDefaults && JSON.stringify(policy) === JSON.stringify(appliedDefaults)) policy = initialDefaults();
      appliedDefaults = current;
    });
  });

  async function act(action: Action, operation: () => Promise<unknown>, confirmation = '') {
    if (busy) return;
    busy = action; issue = ''; info = '';
    try { await operation(); info = confirmation; }
    catch (error) { issue = message(error); }
    finally { busy = undefined; }
  }
  function save(event: SubmitEvent) {
    event.preventDefault();
    return act('settings', async () => {
      const value = await api<Settings>('settings', 'PUT', { ...draft, allowlist: hosts.split(/[\s,]+/).filter(Boolean) });
      draft = { ...value };
      hosts = value.allowlist.join('\n');
      savePreferences(value);
    }, 'Settings saved.');
  }
  function submitDefaults(event: SubmitEvent) {
    event.preventDefault();
    return act('defaults', async () => {
      policy = await api<NotificationPolicy>('notifications/defaults', 'PUT', policy);
      saveDefaults($state.snapshot(policy));
    }, 'Default notifications saved.');
  }
  function saveDestination(event: SubmitEvent) {
    event.preventDefault();
    const { id, name, type, url, token, chat, topicId } = target;
    return act('target', async () => {
      const saved = await api<Notification>(id ? 'notifications/' + id : 'notifications', id ? 'PUT' : 'POST', type === 'telegram'
        ? { name, type, token: token?.trim() || undefined, chat: chat?.trim() || undefined, topicId: topicId ?? null }
        : { name, type, url: url?.trim() || undefined });
      target = newTarget();
      saveTarget(saved);
    }, 'Destination saved.');
  }
  function editDestination(item: Notification) {
    target = { ...newTarget(), id: item.id, name: item.name, type: item.type, topicId: item.topicId };
  }
  function testDestination(item: Notification) {
    return act('test', async () => {
      deliveryTest = { id: item.id, text: 'Sending test…' };
      try {
        await api('notifications/' + item.id + '/test', 'POST');
        deliveryTest = { id: item.id, text: 'Test notification delivered.' };
      } catch (error) {
        deliveryTest = { id: item.id, text: message(error), failed: true };
      }
    });
  }
  function removeDestination(item: Notification) {
    if (!confirm('Remove ' + item.name + '?')) return;
    return act('remove', async () => {
      await api('notifications/' + item.id, 'DELETE');
      if (target.id === item.id) target = newTarget();
      policy.notificationIds = policy.notificationIds.filter(id => id !== item.id);
      removeTarget(item.id);
    }, 'Destination removed.');
  }
</script>

{#if issue}<p class="error" role="alert">{issue}</p>{/if}
{#if info}<p class="notice" role="status">{info}</p>{/if}
<div class="settings-layout">
<form class="panel section settings-resources" onsubmit={save}>
  <h2 class="icon-heading"><Globe2 size={18}/> Workspace settings</h2>
  <section class="settings-group">
    <h3>Scheduling and limits</h3>
    <div class="fields">
      <label>Default timezone<input bind:value={draft.timezone} required/></label>
      <label>Minimum interval (minutes)<input type="number" min="1" max="1440" bind:value={draft.minInterval} required/>
        <small>Applies to fixed and random intervals and to the spacing between cron occurrences.</small></label>
      <label>Maximum jobs<input type="number" min="1" max="100" bind:value={draft.maxJobs} required/></label>
      <label>Concurrent requests<input type="number" min="1" max="5" bind:value={draft.concurrency} required/></label>
      <label>Daily attempt limit<input type="number" min="1" max="5000" bind:value={draft.dailyAttempts} required/></label>
    </div>
  </section>
  <section class="settings-group">
    <h3>Storage and history</h3>
    <div class="fields">
      <label>Log retention (days)<input type="number" min="1" max="30" bind:value={draft.retention} required/></label>
      <label class="wide"><span><input type="checkbox" bind:checked={draft.saveWriteMode}/> Save Write Mode</span>
        <small>Recommended on Workers Free. Keep detailed logs for failed attempts and run counts for all outcomes. Turn this off to keep successful attempts and their timings too.</small></label>
    </div>
  </section>
  <section class="settings-group">
    <h3>Destination security</h3>
    <label>Approved destination hosts<textarea bind:value={hosts} rows="4" placeholder="api.example.com"></textarea>
      <small>One hostname per line. Approve only hosts and DNS operators you trust.</small></label>
  </section>
  <button class="primary" disabled={!!busy}>{#if busy === 'settings'}<LoaderCircle class="spin" size={16}/>{:else}<Save size={16}/>{/if} {busy === 'settings' ? 'Saving…' : 'Save settings'}</button>
</form>
<form class="panel section settings-defaults" aria-label="Default notifications" onsubmit={submitDefaults}>
  <h2 class="icon-heading"><Bell size={18}/> Default notifications</h2>
  <p class="help">Applies to jobs using the default policy. Clear all destinations to disable default delivery.</p>
  <NotificationFields bind:policy {targets} heartbeatHint/>
  <button class="primary" disabled={!!busy}>{#if busy === 'defaults'}<LoaderCircle class="spin" size={16}/>{:else}<Save size={16}/>{/if} {busy === 'defaults' ? 'Saving…' : 'Save notification defaults'}</button>
</form>
<section class="panel section settings-destinations">
  <h2 class="icon-heading"><BellRing size={18}/> Notification destinations</h2>
  <ul class="plain-list">
    {#each targets as item (item.id)}
      <li><span><strong>{item.name}</strong><small>{item.type}{item.topicId != null ? ' · Topic ' + item.topicId : ''}</small>
          {#if deliveryTest?.id === item.id}<small class:field-error={deliveryTest.failed} role="status">{deliveryTest.text}</small>{/if}</span>
        <div class="actions">
          <button type="button" disabled={!!busy} aria-label={'Send test to ' + item.name} onclick={() => testDestination(item)}>Send test</button>
          <button class="icon" type="button" disabled={!!busy} aria-label={'Edit ' + item.name} title="Edit" onclick={() => editDestination(item)}><Pencil size={16}/></button>
          <button class="icon" type="button" disabled={!!busy} aria-label={'Remove ' + item.name} title="Remove" onclick={() => removeDestination(item)}><Trash2 size={16}/></button>
        </div>
      </li>
    {:else}<li class="help">No notification destinations configured.</li>{/each}
  </ul>
  <form onsubmit={saveDestination} aria-label={target.id ? 'Edit notification destination' : 'New notification destination'}>
    <h3>{target.id ? 'Edit destination' : 'New destination'}</h3>
    <div class="fields">
      <label>Name<input bind:value={target.name} maxlength="100" required/></label>
      <label>Provider<select bind:value={target.type} disabled={!!target.id}><option value="webhook">Generic webhook</option><option value="discord">Discord</option><option value="telegram">Telegram</option></select></label>
      {#if target.type === 'telegram'}
        <label>Bot token<input type="password" bind:value={target.token} autocomplete="off" required={!target.id}
          placeholder={target.id ? 'Keep saved bot token' : ''}/></label>
        <label>Chat ID<input bind:value={target.chat} required={!target.id} placeholder={target.id ? 'Keep saved chat ID' : ''}/></label>
        <label>Topic ID (optional)<input type="number" min="1" step="1" bind:value={target.topicId}/>
          <small>Leave blank to send to the chat normally.</small></label>
      {:else}<label class="wide">Webhook URL<input type="url" bind:value={target.url} required={!target.id}
        placeholder={target.id ? 'Keep saved webhook URL' : ''}/></label>{/if}
    </div>
    <div class="actions">
      <button class="primary" disabled={!!busy}>{#if busy === 'target'}<LoaderCircle class="spin" size={16}/>{:else}<Save size={16}/>{/if} {busy === 'target' ? 'Saving…' : 'Save destination'}</button>
      {#if target.id}<button type="button" disabled={!!busy} onclick={() => target = newTarget()}>Cancel</button>{/if}
    </div>
  </form>
  {#if deliveries.length}
    <h3>Recent deliveries</h3>
    <ul class="plain-list">{#each deliveries as delivery}
      <li><span>{delivery.name ?? 'Removed destination'} · {delivery.event}<small>{delivery.finished == null ? 'Pending' : delivery.error ?? 'Delivered'}</small></span><small>{when(delivery.finished, settings.timezone)}</small></li>
    {/each}</ul>
  {/if}
</section>
<section class="panel section settings-access">
  <h2 class="icon-heading"><Shield size={18}/> Owner access</h2>
  <p class="help">To rotate your owner token, replace the CRONCOIL_OWNER_TOKEN Worker secret.</p>
  <button class="danger" disabled={!!busy} onclick={() => { if (confirm('Sign out of CronCoil on all devices?')) void act('revoke', revoke); }}>{#if busy === 'revoke'}<LoaderCircle class="spin" size={16}/> Revoking…{:else}Revoke all sessions{/if}</button>
</section>
</div>
