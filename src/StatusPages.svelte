<script lang="ts">
  import { onMount } from 'svelte';
  import { api, localTime, message, parseLocal, when } from './client';
  import { incidentSeverities, incidentStates, type HeartbeatMonitor, type Job, type ManagedStatusPage, type StatusComponent,
    type StatusIncident, type StatusPageSettings, type StatusPageSummary } from './model';
  import ConfirmAction from './ConfirmAction.svelte';
  import PageHeading from './PageHeading.svelte';
  import Panel from './Panel.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { route, timezone, navigate }: { route: string; timezone: string; navigate: (url: string) => void } = $props();
  const base = '/status-pages';
  let parts = $derived(route.split('/'));
  let id = $derived(parts[2] && parts[2] !== 'new' ? parts[2] : '');
  let creating = $derived(parts[2] === 'new');
  let editing = $derived(parts[3] === 'edit');
  let listing = $derived(!id && !creating);
  let pages = $state<StatusPageSummary[]>([]);
  let page = $state<ManagedStatusPage>();
  let incidentNext = $state<string | null>(null);
  let settings = $state<StatusPageSettings>({
    title: '', slug: '', description: '', logo: '', theme: 'system', layout: 'expanded', published: false, historyDays: 7, showLatency: false, timezone: ''
  });
  let jobs = $state<Job[]>([]);
  let heartbeats = $state<HeartbeatMonitor[]>([]);
  let sources = $derived([
    ...jobs.map(item => ({ id: item.id, name: item.name, type: 'job' as const })),
    ...heartbeats.map(item => ({ id: item.id, name: item.name, type: 'heartbeat' as const })),
  ]);
  let component = $state<StatusComponent>();
  let incident = $state<StatusIncident>();
  let incidentMessage = $state('');
  let incidentStart = $state('');
  let group = $state('');
  let error = $state('');
  let sourcesIssue = $state('');
  let sourcesReady = $state(false);
  let sourcesLoading = $state(false);
  let feedback = $state('');
  let pending = $state(false);
  let loading = $state(true);
  let confirmation = $state<ConfirmAction>();

  const publicHref = (slug: string) => '/status/' + encodeURIComponent(slug);
  const resource = (pageId: string) => 'status-pages/' + encodeURIComponent(pageId);
  const tone = (state: string) => state === 'Operational' ? 'success' : state.includes('Outage') ? 'failure' : 'paused';
  const sourceName = (item: StatusComponent) => sources.find(source => source.id === item.sourceId && source.type === item.sourceType)?.name ?? 'Unavailable source';
  const selectedSourceKnown = $derived(!!component && sources.some(source =>
    source.id === component?.sourceId && source.type === component?.sourceType));
  const sourceUnchanged = $derived(!!component && page?.components.some(item =>
    item.id === component?.id && item.sourceId === component?.sourceId && item.sourceType === component?.sourceType));
  function takeSettings({ title, slug, description, logo, theme, layout, published, historyDays, showLatency, timezone }: StatusPageSettings) {
    settings = { title, slug, description, logo, theme, layout, published, historyDays, showLatency, timezone };
  }
  async function loadSources(signal?: AbortSignal) {
    sourcesLoading = true;
    sourcesIssue = '';
    sourcesReady = false;
    const [jobResult, heartbeatResult] = await Promise.allSettled([
      api<Job[]>('jobs', 'GET', undefined, signal),
      api<HeartbeatMonitor[]>('heartbeats', 'GET', undefined, signal),
    ]);
    if (signal?.aborted) { sourcesLoading = false; return; }
    const failures: string[] = [];
    if (jobResult.status === 'fulfilled') jobs = jobResult.value;
    else { jobs = []; failures.push('Jobs: ' + message(jobResult.reason)); }
    if (heartbeatResult.status === 'fulfilled') heartbeats = heartbeatResult.value;
    else { heartbeats = []; failures.push('Heartbeats: ' + message(heartbeatResult.reason)); }
    sourcesReady = failures.length < 2;
    sourcesIssue = failures.join(' ');
    sourcesLoading = false;
  }
  async function load(signal?: AbortSignal) {
    loading = true;
    error = '';
    try {
      if (creating) settings.timezone = timezone;
      else if (listing) pages = await api<StatusPageSummary[]>('status-pages', 'GET', undefined, signal);
      else {
        page = await api<ManagedStatusPage>(resource(id), 'GET', undefined, signal);
        incidentNext = page.incidentNext ?? null;
        takeSettings(page);
        if (!editing) await loadSources(signal);
      }
    } catch (cause) { if (!signal?.aborted) error = message(cause); }
    finally { loading = false; }
  }
  onMount(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });

  async function change(action: () => Promise<void>, done = '') {
    if (pending) return;
    pending = true;
    error = ''; feedback = '';
    try { await action(); feedback = done; }
    catch (cause) { error = message(cause); }
    finally { pending = false; }
  }
  async function savePage(overrides: Partial<ManagedStatusPage>) {
    if (!page) return;
    const next = { ...page, ...overrides };
    page = await api<ManagedStatusPage>(resource(page.id), 'PUT', {
      title: next.title, slug: next.slug, description: next.description, logo: next.logo,
      theme: next.theme, layout: next.layout, published: next.published, historyDays: next.historyDays,
      showLatency: next.showLatency, timezone: next.timezone, groups: next.groups, components: next.components,
      revision: page.revision,
    });
    incidentNext = page.incidentNext ?? null;
  }
  function submitSettings(event: SubmitEvent) {
    event.preventDefault();
    void change(async () => {
      if (creating) {
        const created = await api<ManagedStatusPage>('status-pages', 'POST', settings);
        navigate(base + '/' + created.id);
      } else {
        await savePage(settings);
        navigate(base + '/' + id);
      }
    });
  }
  function askDelete(item: StatusPageSummary, trigger: HTMLElement) {
    confirmation?.show({
      title: 'Delete ' + item.title + '?', description: 'Its public URL and page incidents will be removed. Linked sources keep running.',
      label: 'Delete page', trigger, run: () => void change(async () => {
        await api(resource(item.id), 'DELETE');
        if (listing) pages = pages.filter(row => row.id !== item.id);
        else navigate(base);
      }, 'Status page deleted.'),
    });
  }
  function setPublication(value: boolean, trigger: HTMLElement) {
    if (!page) return;
    const run = () => void change(() => savePage({ published: value }), value ? 'Page published.' : 'Page unpublished.');
    if (value) run();
    else confirmation?.show({ title: 'Unpublish this status page?', description: 'The public link may remain cached for up to 30 seconds.',
      label: 'Unpublish', trigger, run });
  }
  async function copy(slug: string) {
    error = ''; feedback = '';
    try { await navigator.clipboard.writeText(location.origin + publicHref(slug)); feedback = 'Public URL copied.'; }
    catch { error = 'Clipboard unavailable. Copy the public URL from the field.'; }
  }
  function startComponent(item?: StatusComponent) {
    incident = undefined;
    component = item ? { ...item } : {
      id: '', sourceId: '', sourceType: 'job', label: '', description: '', group: '', visible: true,
      failureThreshold: 2, recoveryThreshold: 1, successThreshold: null, latencyThreshold: null, latencyPercentile: 95, staleMinutes: null,
    };
  }
  function setSource(event: Event) {
    if (!component) return;
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const source = sources.find(item => item.type + ':' + item.id === selected);
    if (source) component = { ...component, sourceType: source.type, sourceId: source.id };
    else component = { ...component, sourceId: '' };
  }
  function saveComponent(event: SubmitEvent) {
    event.preventDefault();
    const draft = component;
    if (!page || !draft?.sourceId || (!selectedSourceKnown && !sourceUnchanged)) return;
    if (!draft.label.trim()) { error = 'Enter a public display label'; return; }
    draft.label = draft.label.trim();
    const next = page.components.some(item => item.id === draft.id)
      ? page.components.map(item => item.id === draft.id ? draft : item) : [...page.components, draft];
    void change(async () => { await savePage({ components: next }); component = undefined; }, 'Component saved.');
  }
  function move(index: number, direction: number) {
    if (!page) return;
    const next = [...page.components];
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    void change(() => savePage({ components: next }), 'Component order saved.');
  }
  function removeComponent(item: StatusComponent, trigger: HTMLElement) {
    confirmation?.show({ title: 'Remove ' + item.label + '?', description: 'This removes the component from this page. Its source keeps running.',
      label: 'Remove component', trigger, run: () => void change(() => savePage({ components: page?.components.filter(entry => entry.id !== item.id) }), 'Component removed.') });
  }
  function addGroup(event: SubmitEvent) {
    event.preventDefault();
    if (!page || !group.trim()) return;
    const groups = [...page.groups, group.trim()];
    void change(async () => { await savePage({ groups }); group = ''; }, 'Group added.');
  }
  function removeGroup(name: string, trigger: HTMLElement) {
    confirmation?.show({ title: 'Remove ' + name + '?', description: 'Its components will appear under Services.',
      label: 'Remove group', trigger, run: () => {
        if (!page) return;
        const groups = page.groups.filter(item => item !== name);
        const components = page.components.map(item => item.group === name ? { ...item, group: '' } : item);
        void change(() => savePage({ groups, components }), 'Group removed.');
      } });
  }
  function startIncident(item?: StatusIncident) {
    component = undefined;
    incident = item ? { ...item, componentIds: [...item.componentIds], componentLabels: { ...(item.componentLabels ?? {}) } } : {
      id: '', title: '', description: '', componentIds: [], severity: 'minor', state: 'investigating',
      startedAt: Date.now(), resolvedAt: null, updates: [],
    };
    incidentMessage = '';
    incidentStart = localTime(incident.startedAt, page?.timezone ?? timezone);
  }
  let incidentComponentOptions = $derived.by(() => {
    if (!page || !incident) return [];
    const options = page.components.map(item => ({ id: item.id, label: item.label, removed: false }));
    for (const id of incident.componentIds) {
      if (options.some(item => item.id === id)) continue;
      options.push({ id, label: incident.componentLabels?.[id] ?? 'Removed component', removed: true });
    }
    return options;
  });
  function submitIncident(event: SubmitEvent) {
    event.preventDefault();
    const draft = incident;
    if (!page || !draft) return;
    const path = resource(page.id) + '/incidents';
    void change(async () => {
      page = await api<ManagedStatusPage>(path, draft.id ? 'PUT' : 'POST', {
        ...draft, startedAt: parseLocal(incidentStart, page?.timezone ?? timezone) ?? undefined, message: incidentMessage,
      });
      incidentNext = page.incidentNext ?? null;
      incident = undefined;
    }, 'Incident saved.');
  }
  async function loadMoreIncidents() {
    if (!page || !incidentNext || pending) return;
    pending = true; error = '';
    try {
      const result = await api<{ rows: StatusIncident[]; next: string | null }>(
        resource(page.id) + '/incidents?cursor=' + encodeURIComponent(incidentNext));
      page = { ...page, incidents: [...page.incidents, ...result.rows] };
      incidentNext = result.next;
    } catch (cause) { error = message(cause); }
    finally { pending = false; }
  }
</script>

<ConfirmAction bind:this={confirmation}/>
{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if feedback}<p class="help" role="status">{feedback}</p>{/if}
{#if loading}
  <p class="help" role="status">Loading status pages…</p>
{:else if listing}
  <PageHeading title="Status Pages" description="Share service health through dedicated public pages.">
    {#snippet actions()}<a class="button primary" href={base + '/new'}>Create status page</a>{/snippet}
  </PageHeading>
  {#if pages.length}
    <section class="panel table-panel"><div class="table-scroll">
      <table aria-label="Status pages"><thead><tr><th>Name</th><th>Health</th><th>Publication</th><th>Components</th><th>Updated</th><th>Actions</th></tr></thead>
        <tbody>{#each pages as item (item.id)}
          <tr><td><a class="row-link" href={base + '/' + item.id}>{item.title}</a><small><code>{publicHref(item.slug)}</code></small></td>
            <td><StatusBadge label={item.health} tone={tone(item.health)}/></td><td>{item.published ? 'Published' : 'Unpublished'}</td>
            <td>{item.componentCount}</td><td>{when(item.updatedAt, timezone)}</td>
            <td><div class="actions">
              {#if item.published}<a href={publicHref(item.slug)} target="_blank" rel="noopener noreferrer">View</a>{/if}
              <a href={base + '/' + item.id}>Manage</a><a href={base + '/' + item.id + '/edit'}>Edit</a>
              <button type="button" disabled={pending} onclick={event => askDelete(item, event.currentTarget)}>Delete</button>
            </div></td></tr>
        {/each}</tbody>
      </table>
    </div></section>
  {:else if !error}<p class="help">Create a page, then add jobs and heartbeat monitors to it.</p>{/if}
{:else if creating || editing}
  <a class="back" href={id ? base + '/' + id : base}>Back to {id ? 'page' : 'status pages'}</a>
  <PageHeading title={creating ? 'Create status page' : 'Edit status page'}/>
  {#if creating || page}
    <section class="panel section">
      <form class="stack" onsubmit={submitSettings}>
        <label>Page name<input required maxlength="100" bind:value={settings.title}/></label>
        <label>Public URL slug<input maxlength="64" placeholder="Generate automatically" bind:value={settings.slug}/></label>
        <label>Description<textarea rows="3" maxlength="1000" bind:value={settings.description}></textarea></label>
        <label>Logo URL<input type="url" maxlength="2048" placeholder="https://" bind:value={settings.logo}/></label>
        <div class="fields">
          <label>Theme<select bind:value={settings.theme}><option value="system">Visitor preference</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
          <label>Timezone<input required maxlength="64" bind:value={settings.timezone}/></label>
          <label>History<select bind:value={settings.historyDays}><option value={0}>Hidden</option><option value={7}>7 days</option><option value={30}>30 days</option></select></label>
          <label>Component layout<select bind:value={settings.layout}><option value="expanded">Expanded</option><option value="compact">Compact</option></select></label>
        </div>
        <label class="check"><input type="checkbox" bind:checked={settings.showLatency}/> Show response times when retained</label>
        <label class="check"><input type="checkbox" bind:checked={settings.published}/> Publish page</label>
        <button class="primary" disabled={pending}>{creating ? 'Create status page' : 'Save settings'}</button>
      </form>
    </section>
  {/if}
{:else if page}
  {@const current = page}
  <a class="back" href={base}>Back to status pages</a>
  <PageHeading title={page.title}>
    {#snippet actions()}<a class="button" href={base + '/' + current.id + '/edit'}>Edit settings</a>
      <button type="button" disabled={pending} onclick={event => setPublication(!current.published, event.currentTarget)}>{current.published ? 'Unpublish' : 'Publish'}</button>{/snippet}
  </PageHeading>
  <Panel title="Overview">
    <div class="actions"><StatusBadge label={page.health} tone={tone(page.health)}/><span>{page.published ? 'Published' : 'Unpublished'}</span>
      {#if page.published}<a href={publicHref(page.slug)} target="_blank" rel="noopener noreferrer">Open public page</a>{/if}
    </div>
    <label>Public URL<input readonly value={location.origin + publicHref(page.slug)}/></label>
    <button type="button" onclick={() => page && copy(page.slug)}>Copy public URL</button>
  </Panel>
  <Panel title="Status components">
    {#if sourcesIssue}<p class="error" role="alert">Source prerequisites unavailable: {sourcesIssue}<button type="button" disabled={sourcesLoading} onclick={() => loadSources()}>Retry sources</button></p>
    {:else if sourcesLoading}<p class="help" role="status">Loading jobs and heartbeats…</p>{/if}
    {#if !page.components.length}<p class="help">Attach a job or heartbeat monitor to show its health here.</p>{/if}
    <ul class="plain-list operations-list">
      {#each page.components as item, index (item.id)}
        <li><div><strong>{item.label}</strong><small>{sourceName(item)}{item.group ? ' · ' + item.group : ''}{item.visible ? '' : ' · Hidden'}</small>
          <StatusBadge label={page.componentHealth[item.id] ?? 'Unknown'} tone={tone(page.componentHealth[item.id] ?? 'Unknown')}/></div>
          <div class="actions"><button type="button" disabled={pending || index === 0} aria-label={'Move ' + item.label + ' up'} onclick={() => move(index, -1)}>↑</button>
            <button type="button" disabled={pending || index === (page?.components.length ?? 0) - 1} aria-label={'Move ' + item.label + ' down'} onclick={() => move(index, 1)}>↓</button>
            <button type="button" disabled={pending} onclick={() => startComponent(item)}>Edit</button>
            <button type="button" disabled={pending} onclick={event => removeComponent(item, event.currentTarget)}>Remove</button></div>
        </li>
      {/each}
    </ul>
    <button type="button" disabled={pending || !sourcesReady} onclick={() => startComponent()}>Add component</button>
    {#if component}
      <form class="stack" aria-label="Component settings" onsubmit={saveComponent}>
        <label>Source<select aria-label="Source" required disabled={!sourcesReady} value={component.sourceId ? component.sourceType + ':' + component.sourceId : ''} onchange={setSource}>
          <option value="">Choose a job or heartbeat</option>
          {#if component.sourceId && !selectedSourceKnown}<option value={component.sourceType + ':' + component.sourceId}>Unavailable source</option>{/if}
          {#each sources as item (item.type + ':' + item.id)}
            <option value={item.type + ':' + item.id}>{item.name} ({item.type === 'job' ? 'Job' : 'Heartbeat'})</option>
          {/each}
        </select></label>
        <label>Public display name<input required maxlength="100" pattern=".*\S.*" title="Enter a public display label" bind:value={component.label}/><small class="help">Shown publicly. Source names are never reused automatically.</small></label>
        <label>Public description<textarea rows="2" maxlength="500" bind:value={component.description}></textarea></label>
        <label>Group<select bind:value={component.group}><option value="">Ungrouped</option>{#each page.groups as item (item)}<option value={item}>{item}</option>{/each}</select></label>
        <label class="check"><input type="checkbox" bind:checked={component.visible}/> Show on public page</label>
        {#if component.sourceType === 'job'}
          <fieldset class="operation-choices"><legend>Health thresholds</legend>
            <div class="fields">
              <label>Consecutive failures<input type="number" min="1" max="20" required bind:value={component.failureThreshold}/></label>
              <label>Consecutive successes to recover<input type="number" min="1" max="20" required bind:value={component.recoveryThreshold}/></label>
              <label>Minimum success rate (%)<input type="number" min="1" max="100" bind:value={component.successThreshold}/></label>
              <label>Latency threshold (ms)<input type="number" min="1" max="30000" bind:value={component.latencyThreshold}/></label>
              <label>Latency percentile<select bind:value={component.latencyPercentile}><option value={90}>p90</option><option value={95}>p95</option></select></label>
              <label>Stale after (minutes)<input type="number" min="1" max="43200" bind:value={component.staleMinutes}/><small class="help">Bounded by the workspace retention window.</small></label>
            </div>
          </fieldset>
        {/if}
        <div class="actions"><button class="primary" disabled={pending || (!selectedSourceKnown && !sourceUnchanged)}>Save component</button><button type="button" onclick={() => component = undefined}>Cancel</button></div>
      </form>
    {/if}
  </Panel>
  <Panel title="Component groups">
    {#each page.groups as item (item)}<div class="actions"><span>{item}</span><button type="button" disabled={pending} onclick={event => removeGroup(item, event.currentTarget)}>Remove group</button></div>{/each}
    <form class="stack" aria-label="Add component group" onsubmit={addGroup}><label>Group name<input required maxlength="100" bind:value={group}/></label><button disabled={pending}>Add group</button></form>
  </Panel>
  <Panel title="Incidents" description="Publish incident updates for visitors.">
    <ul class="plain-list operations-list">{#each page.incidents as item (item.id)}
      <li><div><strong>{item.title}</strong><small>{item.severity} · {item.state} · {when(item.startedAt, page.timezone)}</small></div>
        <button type="button" disabled={pending} onclick={() => startIncident(item)}>Update incident</button></li>
    {/each}</ul>
    {#if incidentNext}<button type="button" disabled={pending} onclick={loadMoreIncidents}>Load older incidents</button>{/if}
    <button type="button" disabled={pending} onclick={() => startIncident()}>Add incident</button>
    {#if incident}
      <form class="stack" aria-label="Incident settings" onsubmit={submitIncident}>
        <label>Incident title<input required maxlength="100" bind:value={incident.title}/></label>
        <label>Public description<textarea rows="3" maxlength="2000" bind:value={incident.description}></textarea></label>
        <div class="fields">
          <label>Severity<select bind:value={incident.severity}>{#each incidentSeverities as item (item)}<option value={item}>{item}</option>{/each}</select></label>
          <label>State<select bind:value={incident.state}>{#each incidentStates as item (item)}<option value={item}>{item}</option>{/each}</select></label>
          <label>Started ({page.timezone})<input type="datetime-local" step="1" required bind:value={incidentStart}/></label>
        </div>
        <fieldset class="operation-choices"><legend>Affected components</legend>
          <p class="help">Leave empty for a page-wide incident.</p>
          {#each incidentComponentOptions as item (item.id)}<label class="check"><input type="checkbox" value={item.id} bind:group={incident.componentIds}/> {item.label}{item.removed ? ' (removed)' : ''}</label>{/each}
        </fieldset>
        <label>Public update<textarea rows="2" maxlength="1000" bind:value={incidentMessage}></textarea></label>
        <div class="actions"><button class="primary" disabled={pending}>Save incident</button><button type="button" onclick={() => incident = undefined}>Cancel</button></div>
      </form>
    {/if}
  </Panel>
{/if}

<style>
  section :global(form) { margin-top: .8rem; }
  td small { display: block; }
  td code { overflow-wrap: anywhere; }
</style>
