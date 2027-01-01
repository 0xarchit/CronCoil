<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { Bell, BellRing, Globe2, LoaderCircle, Package, Palette, Pencil, Save, Shield, Trash2 } from '@lucide/svelte';
  import { api, ApiFailure, message, when } from './client';
  import { clearDraft, mergeTyped, readDraft, saveDraft } from './drafts';
  import NotificationFields from './NotificationFields.svelte';
  import ConfirmAction from './ConfirmAction.svelte';
  import type { Delivery, Notification, NotificationPolicy, ReadinessReport, Settings } from './model';
  type Theme = 'system' | 'light' | 'dark';
  let { settings, targets, defaults, deliveries, deliveryNext, deliveryIssue, deliveryLoading, refreshDeliveries, retryDeliveries, loadMoreDeliveries, savePreferences, saveDefaults, saveTarget, removeTarget, revoke,
    density, theme, setTheme, setDensity, release }: {
    settings: Settings; targets: Notification[]; deliveries: Delivery[];
    deliveryNext: string | null; deliveryIssue: string; deliveryLoading: boolean;
    refreshDeliveries: () => void; retryDeliveries: () => void; loadMoreDeliveries: () => void;
    defaults: NotificationPolicy;
    savePreferences: (settings: Settings) => void; saveDefaults: (policy: NotificationPolicy) => void;
    saveTarget: (target: Notification) => void; removeTarget: (id: string) => void; revoke: () => Promise<void>;
    density: 'comfortable' | 'compact'; theme: Theme;
    setTheme: (theme: Theme) => void; setDensity: (density: 'comfortable' | 'compact') => void;
    release?: string;
  } = $props();
  // Workspace preferences are non-secret, so an unfinished edit survives a session change (Muse M9).
  const draftKey = 'settings-panel';
  type SettingsDraft = { preferences?: Record<string, unknown>; hosts?: string; baseRevision?: number };
  function editablePreferences(value: Settings) {
    const { timezone, minInterval, maxJobs, concurrency, dailyAttempts, retention, saveWriteMode, notifyErrorLogs } = value;
    return { timezone, minInterval, maxJobs, concurrency, dailyAttempts, retention, saveWriteMode, notifyErrorLogs };
  }
  const restored = untrack(() => {
    const saved = readDraft<SettingsDraft>(draftKey);
    const base = { draft: { ...settings }, hosts: settings.allowlist.join('\n') };
    if (!saved?.preferences) return { ...base, restored: false };
    const draft = mergeTyped(base.draft, saved.preferences);
    draft.revision = saved.baseRevision;
    draft.allowlist = base.draft.allowlist;
    return { draft, hosts: typeof saved.hosts === 'string' ? saved.hosts : base.hosts, restored: true };
  });
  let { draft, hosts } = $state({ draft: restored.draft, hosts: restored.hosts });
  let draftRestored = $state(restored.restored);
  let settingsConflict = $state(false);
  const staleDraft = $derived(settingsConflict || draft.revision !== settings.revision);
  function initialDefaults(): NotificationPolicy {
    return { ...defaults, notificationIds: [...defaults.notificationIds], events: [...defaults.events] };
  }
  let policy = $state(initialDefaults());
  function newTarget(): Notification { return { id: '', name: '', type: 'webhook', url: '', token: '', chat: '' }; }
  let target = $state(newTarget());
  let destinationName = $state<HTMLInputElement>();
  let destinationConfirmation = $state<ConfirmAction>();
  let issue = $state('');
  let info = $state('');
  let deliveryTest = $state<{ id: string; text: string; failed?: boolean }>();
  type Action = 'settings' | 'defaults' | 'target' | 'test' | 'remove' | 'revoke' | 'readiness' | 'export' | 'import';
  let busy = $state<Action>();
  let readiness = $state<ReadinessReport>();
  let readinessIssue = $state('');
  let importText = $state('');
  let importResult = $state<{ importedJobs: number; skippedJobs: number; importedHeartbeats: number; skippedHeartbeats: number; errors: string[] }>();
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
  // Persist the edit's original revision so reopening a draft cannot bypass a concurrent save.
  $effect(() => {
    const preferences = editablePreferences(draft);
    if (!staleDraft && JSON.stringify(preferences) === JSON.stringify(editablePreferences(settings)) &&
        hosts === settings.allowlist.join('\n')) {
      clearDraft(draftKey);
      draftRestored = false;
    } else {
      saveDraft(draftKey, { preferences, hosts, baseRevision: draft.revision });
    }
  });
  $effect(() => {
    const current = defaults;
    untrack(() => {
      if (appliedDefaults && JSON.stringify(policy) === JSON.stringify(appliedDefaults)) policy = initialDefaults();
      appliedDefaults = current;
    });
  });

  function resetWorkspace(value: Settings) {
    draft = { ...value };
    hosts = value.allowlist.join('\n');
    clearDraft(draftKey);
    draftRestored = false;
    settingsConflict = false;
  }

  async function act(action: Action, operation: () => Promise<unknown>, confirmation = '') {
    if (busy) return;
    busy = action; issue = ''; info = '';
    try { await operation(); info = confirmation; }
    catch (error) {
      if (action === 'settings' && error instanceof ApiFailure && error.status === 409) settingsConflict = true;
      else issue = message(error);
    }
    finally { busy = undefined; }
  }
  function save(event: SubmitEvent) {
    event.preventDefault();
    if (staleDraft) return;
    return act('settings', async () => {
      const value = await api<Settings>('settings', 'PUT', { ...draft, allowlist: hosts.split(/[\s,]+/).filter(Boolean) });
      resetWorkspace(value);
      savePreferences(value);
    }, 'Settings saved.');
  }
  function discardDraft() {
    if (!staleDraft) {
      resetWorkspace(settings);
      return;
    }
    return act('settings', async () => {
      const value = await api<Settings>('settings');
      resetWorkspace(value);
      savePreferences(value);
    }, 'Latest settings loaded.');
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
  async function editDestination(item: Notification) {
    target = { ...newTarget(), id: item.id, name: item.name, type: item.type, topicId: item.topicId };
    await tick();
    destinationName?.focus();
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
  function confirmRemoveDestination(item: Notification, trigger: HTMLElement) {
    destinationConfirmation?.show({
      title: 'Remove ' + item.name + '?',
      label: 'Remove destination',
      description: 'This removes the destination from alert policies and stops queued deliveries to it.',
      trigger,
      run: () => void act('remove', async () => {
        await api('notifications/' + item.id, 'DELETE');
        if (target.id === item.id) target = newTarget();
        policy.notificationIds = policy.notificationIds.filter(id => id !== item.id);
        removeTarget(item.id);
      }, 'Destination removed.'),
    });
  }
  function checkReadiness() {
    return act('readiness', async () => {
      try {
        readiness = await api<ReadinessReport>('readiness');
        readinessIssue = '';
      } catch (error) {
        readinessIssue = message(error);
      }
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
<ConfirmAction bind:this={destinationConfirmation}/>
<div class="settings-layout">
  <form class="panel section settings-preferences" aria-labelledby="settings-workspace" onsubmit={save}>
    <div class="settings-head">
      <h2 class="icon-heading" id="settings-workspace"><Globe2 size={18}/> Workspace preferences</h2>
      <p class="help">Scheduling limits, retained history and destination security for this installation.</p>
    </div>
    {#if staleDraft}
      <div class="notice settings-draft-notice" role="status">
        <p>This draft is based on older workspace settings. Reload the saved values before editing again.</p>
        <button type="button" disabled={!!busy} onclick={discardDraft}>Discard draft and reload</button>
      </div>
    {:else if draftRestored}
      <div class="notice settings-draft-notice" role="status">
        <p>Restored unsaved changes from this tab.</p>
        <button type="button" disabled={!!busy} onclick={discardDraft}>Discard draft</button>
      </div>
    {/if}
    <fieldset class="settings-fields" aria-label="Workspace settings fields" disabled={busy === 'settings'}>
    <section class="settings-group" aria-labelledby="settings-scheduling">
      <h3 id="settings-scheduling">Scheduling and limits</h3>
      <div class="fields">
        <label>Default timezone<input bind:value={draft.timezone} required/>
          <small>Used for new jobs. Existing schedules keep their own timezone.</small></label>
        <label>Minimum interval (minutes)<input type="number" min="1" max="1440" bind:value={draft.minInterval} required/>
          <small>Applies to fixed and random intervals and to the spacing between cron occurrences.</small></label>
        <label>Maximum jobs<input type="number" min="1" max="100" bind:value={draft.maxJobs} required/></label>
        <label>Concurrent requests<input type="number" min="1" max="5" bind:value={draft.concurrency} required/></label>
        <label>Daily attempt limit<input type="number" min="1" max="5000" bind:value={draft.dailyAttempts} required/></label>
      </div>
    </section>
    <section class="settings-group" aria-labelledby="settings-storage">
      <h3 id="settings-storage">Storage and history</h3>
      <div class="fields">
        <label>Log retention (days)<input type="number" min="1" max="30" bind:value={draft.retention} required/></label>
        <label class="wide check"><input type="checkbox" bind:checked={draft.saveWriteMode}/> <span>Save Write Mode</span></label>
        <p class="wide help">Recommended on Workers Free. Keeps detailed logs for failed attempts and run counts for every outcome. Turn it off to also keep successful attempts and their timings.</p>
      </div>
    </section>
    <section class="settings-group" aria-labelledby="settings-notifications">
      <h3 id="settings-notifications">Notifications</h3>
      <div class="fields">
        <label class="wide check"><input type="checkbox" bind:checked={draft.notifyErrorLogs}/> <span>Include error logs in notifications</span></label>
        <p class="wide help">Appends redacted error messages and response previews (when enabled on the job) to failure alerts sent to Telegram, Discord, and webhooks.</p>
      </div>
    </section>
    <section class="settings-group" aria-labelledby="settings-security">
      <h3 id="settings-security">Destination security</h3>
      <label>Approved destination hosts<textarea bind:value={hosts} rows="4" placeholder="api.example.com"></textarea>
        <small>One hostname per line. Approve only hosts and DNS operators you trust.</small></label>
    </section>
    </fieldset>
    <div class="actions settings-save">
      <button class="primary" disabled={!!busy || staleDraft}>{#if busy === 'settings' && !staleDraft}<LoaderCircle class="spin" size={16}/>{:else}<Save size={16}/>{/if} {busy === 'settings' && !staleDraft ? 'Saving…' : 'Save settings'}</button>
      {#if !staleDraft}<button type="button" disabled={!!busy} onclick={discardDraft}>Reset changes</button>{/if}
    </div>
  </form>

  <div class="settings-side">
    <form class="panel section" aria-labelledby="settings-defaults" onsubmit={submitDefaults}>
      <div class="settings-head">
        <h2 class="icon-heading" id="settings-defaults"><Bell size={18}/> Default notifications</h2>
        <p class="help">Applies to jobs using the default policy. Clear all destinations to disable default delivery.</p>
      </div>
      <NotificationFields bind:policy {targets} heartbeatHint/>
      <button class="primary" disabled={!!busy}>{#if busy === 'defaults'}<LoaderCircle class="spin" size={16}/>{:else}<Save size={16}/>{/if} {busy === 'defaults' ? 'Saving…' : 'Save notification defaults'}</button>
    </form>

    <section class="panel section" aria-labelledby="settings-access">
      <div class="settings-head">
        <h2 class="icon-heading" id="settings-access"><Shield size={18}/> Owner access</h2>
        <p class="help">To rotate your owner token, replace the CRONCOIL_OWNER_TOKEN Worker secret.</p>
      </div>
      <button class="danger" disabled={!!busy} onclick={() => { if (confirm('Sign out of CronCoil on all devices?')) void act('revoke', revoke); }}>{#if busy === 'revoke'}<LoaderCircle class="spin" size={16}/> Revoking…{:else}Revoke all sessions{/if}</button>
    </section>

    <section class="panel section" aria-labelledby="settings-appearance">
      <div class="settings-head">
        <h2 class="icon-heading" id="settings-appearance"><Palette size={18}/> Appearance</h2>
        <p class="help">Applies to this browser only.</p>
      </div>
      <div class="fields">
        <label>Color theme<select value={theme} onchange={event => setTheme(event.currentTarget.value as Theme)}>
          <option value="system">Match this device</option><option value="light">Light</option><option value="dark">Dark</option>
        </select></label>
        <label>Table density<select value={density} onchange={event => setDensity(event.currentTarget.value === 'compact' ? 'compact' : 'comfortable')}>
          <option value="comfortable">Comfortable</option><option value="compact">Compact</option>
        </select></label>
      </div>
    </section>

    <section class="panel section" aria-labelledby="settings-installation">
      <div class="section-heading">
        <h2 class="icon-heading" id="settings-installation"><Package size={18}/> Installation</h2>
        {#if release}<a class="subtle-link" href={'https://github.com/0xarchit/CronCoil/releases/tag/v' + release}>Release notes</a>{/if}
      </div>
      <dl class="details"><div><dt>Installed Worker version</dt><dd class="mono">{release ? 'v' + release : 'Unavailable'}</dd></div></dl>
    </section>
  </div>

  <section class="panel section settings-destinations" aria-labelledby="settings-destinations">
    <div class="settings-head">
      <h2 class="icon-heading" id="settings-destinations"><BellRing size={18}/> Notification destinations</h2>
      <p class="help">Webhook, Discord and Telegram targets used by jobs and heartbeat monitors.</p>
    </div>
    <div class="destination-grid">
      <div class="destination-list">
        <h3>Saved destinations</h3>
        <ul class="plain-list">
          {#each targets as item (item.id)}
            <li><span><strong>{item.name}</strong><small>{item.type}{item.topicId != null ? ' · Topic ' + item.topicId : ''}</small>
                {#if deliveryTest?.id === item.id}<small class:field-error={deliveryTest.failed} role="status">{deliveryTest.text}</small>{/if}</span>
              <div class="actions">
                <button type="button" disabled={!!busy} aria-label={'Send test to ' + item.name} onclick={() => testDestination(item)}>Send test</button>
                <button class="icon" type="button" disabled={!!busy} aria-label={'Edit ' + item.name} title="Edit" onclick={() => editDestination(item)}><Pencil size={16}/></button>
                <button class="icon" type="button" disabled={!!busy} aria-label={'Remove ' + item.name} title="Remove" onclick={event => confirmRemoveDestination(item, event.currentTarget)}><Trash2 size={16}/></button>
              </div>
            </li>
          {:else}<li class="help">No notification destinations configured.</li>{/each}
        </ul>
      </div>
      <form class="destination-editor" onsubmit={saveDestination} aria-label={target.id ? 'Edit notification destination' : 'New notification destination'}>
        <h3>{target.id ? 'Edit destination' : 'New destination'}</h3>
        <div class="fields">
          <label>Name<input bind:this={destinationName} bind:value={target.name} maxlength="100" required/></label>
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
    </div>
    <div class="section-heading">
      <h3>Recent deliveries</h3>
      <button type="button" disabled={deliveryLoading || !!busy} onclick={refreshDeliveries}>{deliveryLoading ? 'Refreshing…' : 'Refresh deliveries'}</button>
    </div>
    {#if deliveryIssue}<p class="error" role="alert">{deliveryIssue}<button type="button" disabled={deliveryLoading} onclick={retryDeliveries}>Retry</button></p>{/if}
    {#if deliveries.length}
      <ul class="plain-list" class:stale={!!deliveryIssue}>{#each deliveries as delivery (delivery.id)}
        <li><span>{delivery.name ?? 'Removed destination'} · {delivery.event}<small>{delivery.finished == null ? 'Pending' : delivery.error ?? 'Delivered'}</small></span><small>{when(delivery.finished, settings.timezone)}</small></li>
      {/each}</ul>
      {#if deliveryNext}<div class="actions"><button type="button" disabled={deliveryLoading} onclick={loadMoreDeliveries}>{deliveryLoading ? 'Loading…' : 'Load older deliveries'}</button></div>{/if}
    {:else if !deliveryIssue && !deliveryLoading}<p class="help">No retained deliveries.</p>{/if}
  </section>

  <div class="settings-lower">
    <section class="panel section" aria-labelledby="settings-readiness">
      <div class="settings-head">
        <h2 class="icon-heading" id="settings-readiness"><Shield size={18}/> System readiness</h2>
        <p class="help">Check scheduler storage and a sample of saved credentials.</p>
      </div>
      <div class="actions">
        <button type="button" disabled={!!busy} onclick={checkReadiness}>
          {#if busy === 'readiness'}<LoaderCircle class="spin" size={16}/> Checking…
          {:else}{readinessIssue ? 'Retry readiness check' : 'Run readiness check'}{/if}
        </button>
      </div>
      {#if readinessIssue}<p class="error" role="alert">{readinessIssue}</p>{/if}
      {#if readiness}
        {@const previous = !!readinessIssue || busy === 'readiness'}
        <p class="help" role="status">{previous ? 'Showing the last completed check' : 'Checked'} ·
          <time datetime={new Date(readiness.checkedAt).toISOString()}>{when(readiness.checkedAt, settings.timezone)}</time>
        </p>
        <dl class="details">
          <div><dt>Status</dt><dd><span class="badge" class:active={!previous && readiness.ready} class:failure={!previous && !readiness.ready}>
            {previous ? (readiness.ready ? 'Previously ready' : 'Previously degraded') : (readiness.ready ? 'Ready' : 'Degraded')}
          </span></dd></div>
          <div><dt>Scheduler storage</dt><dd>{readiness.storageOk ? 'Available' : 'Unavailable'}
            {#if readiness.storageOk}<small>Schema version {readiness.schemaVersion}</small>{/if}
          </dd></div>
          <div><dt>Configured encryption key</dt><dd>{readiness.encryptionKeyValid ? 'Valid' : 'Invalid'}</dd></div>
          {#if readiness.storageOk}
            <div><dt>Saved credentials</dt><dd>
              {#if readiness.storedCredentialsReadable === false}Could not decrypt a saved record
              {:else if readiness.storedCredentialsReadable === true}Sample readable
              {:else if readiness.ready && readiness.encryptedRequestsChecked + readiness.encryptedNotificationsChecked === 0}No saved credentials sampled
              {:else}No sample result{/if}
              <small>Read {readiness.encryptedRequestsChecked} request and {readiness.encryptedNotificationsChecked} notification records</small>
            </dd></div>
            <div><dt>Workspace</dt><dd>{readiness.jobsCount} jobs · {readiness.heartbeatsCount} heartbeats ({readiness.overdueHeartbeats} overdue)</dd></div>
            <div><dt>Pending queue</dt><dd>{readiness.pendingRuns} runs · {readiness.pendingDeliveries} deliveries</dd></div>
          {/if}
        </dl>
      {/if}
    </section>

    <section class="panel section" aria-labelledby="settings-transfer">
      <div class="settings-head">
        <h2 class="icon-heading" id="settings-transfer"><Package size={18}/> Import and export</h2>
        <p class="help">Export jobs, heartbeat monitors and non-secret workspace settings as JSON. Secrets and tokens are omitted.</p>
      </div>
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
</div>
