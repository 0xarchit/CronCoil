<script lang="ts">
  import { untrack } from 'svelte';
  import { Bell, BellRing, Globe2, LoaderCircle, Pencil, Save, Shield, Trash2 } from '@lucide/svelte';
  import { api, message, when } from './client';
  import { clearDraft, mergeTyped, readDraft, saveDraft } from './drafts';
  import NotificationFields from './NotificationFields.svelte';
  import type { Delivery, Notification, NotificationPolicy, ReadinessReport, Settings } from './model';
  let { settings, targets, defaults, deliveries, deliveryNext, deliveryIssue, deliveryLoading, refreshDeliveries, loadMoreDeliveries, savePreferences, saveDefaults, saveTarget, removeTarget, revoke }: {
    settings: Settings; targets: Notification[]; deliveries: Delivery[];
    deliveryNext: string | null; deliveryIssue: string; deliveryLoading: boolean;
    refreshDeliveries: () => void; loadMoreDeliveries: () => void;
    defaults: NotificationPolicy;
    savePreferences: (settings: Settings) => void; saveDefaults: (policy: NotificationPolicy) => void;
    saveTarget: (target: Notification) => void; removeTarget: (id: string) => void; revoke: () => Promise<void>;
  } = $props();
  // Workspace preferences are non-secret, so an unfinished edit survives a session change (Muse M9).
  const draftKey = 'settings-panel';
  type SettingsDraft = { preferences?: Record<string, unknown>; hosts?: string };
  const restored = untrack(() => {
    const saved = readDraft<SettingsDraft>(draftKey);
    const base = { draft: { ...settings }, hosts: settings.allowlist.join('\n') };
    if (!saved?.preferences) return { ...base, restored: false };
    const draft = mergeTyped(base.draft, saved.preferences);
    draft.revision = base.draft.revision;
    draft.allowlist = base.draft.allowlist;
    return { draft, hosts: typeof saved.hosts === 'string' ? saved.hosts : base.hosts, restored: true };
  });
  let { draft, hosts } = $state({ draft: restored.draft, hosts: restored.hosts });
  let draftRestored = $state(restored.restored);
  function discardDraft() {
    clearDraft(draftKey);
    draft = { ...settings };
    hosts = settings.allowlist.join('\n');
    draftRestored = false;
  }
  function initialDefaults(): NotificationPolicy {
    return { ...defaults, notificationIds: [...defaults.notificationIds], events: [...defaults.events] };
  }
  let policy = $state(initialDefaults());
  function newTarget(): Notification { return { id: '', name: '', type: 'webhook', url: '', token: '', chat: '' }; }
  let target = $state(newTarget());
  let issue = $state('');
  let info = $state('');
  let deliveryTest = $state<{ id: string; text: string; failed?: boolean }>();
  type Action = 'settings' | 'defaults' | 'target' | 'test' | 'remove' | 'revoke' | 'readiness' | 'export' | 'import';
  let busy = $state<Action>();
  let readiness = $state<ReadinessReport>();
  let importText = $state('');
  let importResult = $state<{ importedJobs: number; skippedJobs: number; importedHeartbeats: number; skippedHeartbeats: number; errors: string[] }>();
  let appliedSettings: Settings | undefined;
  let appliedDefaults: NotificationPolicy | undefined;

  // Persist unsaved preference edits without ever storing destination secrets.
  $effect(() => {
    const preferences = {
      timezone: draft.timezone, minInterval: draft.minInterval, maxJobs: draft.maxJobs,
      concurrency: draft.concurrency, dailyAttempts: draft.dailyAttempts, retention: draft.retention,
      saveWriteMode: draft.saveWriteMode,
    };
    const currentHosts = hosts;
    untrack(() => {
      if (!appliedSettings) return; // Wait for the loaded baseline so pristine values are not stored as a draft.
      if (JSON.stringify(preferences) === JSON.stringify({
        timezone: appliedSettings.timezone, minInterval: appliedSettings.minInterval, maxJobs: appliedSettings.maxJobs,
        concurrency: appliedSettings.concurrency, dailyAttempts: appliedSettings.dailyAttempts,
        retention: appliedSettings.retention, saveWriteMode: appliedSettings.saveWriteMode,
      }) && currentHosts === appliedSettings.allowlist.join('\n')) return;
      saveDraft(draftKey, { preferences, hosts: currentHosts });
    });
  });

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

  function clearSettingsDraft() { clearDraft(draftKey); draftRestored = false; }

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
      clearSettingsDraft();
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
  function checkReadiness() {
    return act('readiness', async () => {
      readiness = await api<ReadinessReport>('readiness');
    });
  }
  function exportWorkspace() {
    return act('export', async () => {
      const data = await api<unknown>('export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = href;
        link.download = 'croncoil-export.json';
        link.rel = 'noopener';
        link.style.display = 'none';
        // Some browsers only start the download for a connected anchor; revoke after it has begun (L28).
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(href), 1000);
      }
    }, 'Workspace exported.');
  }
  function importWorkspace(event: SubmitEvent) {
    event.preventDefault();
    return act('import', async () => {
      let parsed: unknown;
      try { parsed = JSON.parse(importText); } catch { throw new Error('Paste valid JSON to import'); }
      importResult = await api('import', 'POST', parsed);
      importText = '';
    }, 'Import completed.');
  }
</script>

{#if issue}<p class="error" role="alert">{issue}</p>{/if}
{#if info}<p class="notice" role="status">{info}</p>{/if}
<div class="settings-layout">
<form class="panel section settings-resources" onsubmit={save}>
  <h2 class="icon-heading"><Globe2 size={18}/> Workspace settings</h2>
  {#if draftRestored}<p class="notice" role="status">Restored unsaved changes from this tab. <button type="button" onclick={discardDraft}>Discard draft</button></p>{/if}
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
  <div class="section-heading"><h3>Recent deliveries</h3>
    <button type="button" disabled={deliveryLoading || !!busy} onclick={refreshDeliveries}>{deliveryLoading ? 'Refreshing…' : 'Refresh deliveries'}</button></div>
  {#if deliveryIssue}<p class="error" role="alert">{deliveryIssue}<button type="button" disabled={deliveryLoading} onclick={refreshDeliveries}>Retry</button></p>{/if}
  {#if deliveries.length}
    <ul class="plain-list" class:stale={!!deliveryIssue}>{#each deliveries as delivery (delivery.id)}
      <li><span>{delivery.name ?? 'Removed destination'} · {delivery.event}<small>{delivery.finished == null ? 'Pending' : delivery.error ?? 'Delivered'}</small></span><small>{when(delivery.finished, settings.timezone)}</small></li>
    {/each}</ul>
    {#if deliveryNext}<div class="actions"><button type="button" disabled={deliveryLoading} onclick={loadMoreDeliveries}>{deliveryLoading ? 'Loading…' : 'Load older deliveries'}</button></div>{/if}
  {:else if !deliveryIssue && !deliveryLoading}<p class="help">No retained deliveries.</p>{/if}
</section>
<section class="panel section settings-access">
  <h2 class="icon-heading"><Shield size={18}/> Owner access</h2>
  <p class="help">To rotate your owner token, replace the CRONCOIL_OWNER_TOKEN Worker secret.</p>
  <button class="danger" disabled={!!busy} onclick={() => { if (confirm('Sign out of CronCoil on all devices?')) void act('revoke', revoke); }}>{#if busy === 'revoke'}<LoaderCircle class="spin" size={16}/> Revoking…{:else}Revoke all sessions{/if}</button>
</section>
<section class="panel section">
  <h2>System readiness</h2>
  <p class="help">Verify SQLite storage, schema version, and encrypted credentials without exposing secrets.</p>
  <button type="button" disabled={!!busy} onclick={checkReadiness}>{busy === 'readiness' ? 'Checking…' : 'Run readiness check'}</button>
  {#if readiness}
    <dl class="details">
      <div><dt>Status</dt><dd>{readiness.ready ? 'Ready' : 'Degraded'}</dd></div>
      <div><dt>Schema version</dt><dd>{readiness.schemaVersion}</dd></div>
      <div><dt>Encryption key</dt><dd>{readiness.encryptionKeyValid ? 'Valid' : 'Invalid'}</dd></div>
      <div><dt>Checked secrets</dt><dd>{readiness.encryptedRequestsChecked} requests · {readiness.encryptedNotificationsChecked} notifications</dd></div>
      <div><dt>Active workload</dt><dd>{readiness.jobsCount} jobs · {readiness.heartbeatsCount} heartbeats ({readiness.overdueHeartbeats} overdue)</dd></div>
      <div><dt>Pending queue</dt><dd>{readiness.pendingRuns} runs · {readiness.pendingDeliveries} deliveries</dd></div>
    </dl>
  {/if}
</section>
<section class="panel section">
  <h2>Import and export</h2>
  <p class="help">Export jobs, heartbeat monitors, and non-secret workspace settings as JSON. Secrets and tokens are omitted.</p>
  <div class="actions"><button type="button" disabled={!!busy} onclick={exportWorkspace}>{busy === 'export' ? 'Exporting…' : 'Export workspace JSON'}</button></div>
  <form onsubmit={importWorkspace} class="stack">
    <label>Import JSON<textarea bind:value={importText} rows="4" placeholder={'{"jobs":[],"heartbeats":[]}'}></textarea></label>
    <button type="submit" disabled={!!busy || !importText.trim()}>{busy === 'import' ? 'Importing…' : 'Import JSON'}</button>
  </form>
  {#if importResult}
    <p class="help" role="status">Imported {importResult.importedJobs} jobs ({importResult.skippedJobs} skipped) and {importResult.importedHeartbeats} heartbeats ({importResult.skippedHeartbeats} skipped).</p>
    {#if importResult.errors.length}<ul class="plain-list">{#each importResult.errors as msg}<li class="field-error">{msg}</li>{/each}</ul>{/if}
  {/if}
</section>
</div>
