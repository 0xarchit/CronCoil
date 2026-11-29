<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ArrowRight, CalendarClock, CheckCircle2, ChevronLeft, CircleHelp, Clock3, Copy, Eye, EyeOff, Gauge, List, LoaderCircle, LogOut, Menu, Moon, Pause, Pencil, Play, Plus, RefreshCw, Search, Settings as SettingsIcon, Shield, Sun, Trash2, X, Zap } from '@lucide/svelte';
  import { api, ApiFailure, message, onSessionExpired, setCsrf, when } from './client';
  import { defaultSettings, emptyNotificationDefaults, type Analytics, type Delivery, type Job, type Notification, type NotificationPolicy, type Settings } from './model';
  import JobEditor from './JobEditor.svelte';
  import Logs from './Logs.svelte';
  import Overview from './Overview.svelte';
  import SettingsPanel from './SettingsPanel.svelte';
  import PageSkeleton from './PageSkeleton.svelte';

  let { initialCsrf }: { initialCsrf?: string } = $props();
  type JobCommand = 'duplicate' | 'pause' | 'resume' | 'run' | 'delete';
  const FRESH_MS = 30_000;
  const path = () => location.pathname.replace(/\/+$/, '') || '/';

  const nav = [
    { label: 'Overview', path: '/', icon: Gauge }, { label: 'Jobs', path: '/jobs', icon: CalendarClock },
    { label: 'Logs', path: '/logs', icon: List }, { label: 'Settings', path: '/settings', icon: SettingsIcon },
  ];
  const routes = /^\/jobs\/([^/]+)(\/edit)?\/?$/;
  let route = $state(path());
  let routeSearch = $state(location.search);
  let authenticated = $state(false);
  let booting = $state(true);
  let loadingPath = $state<string>();
  let loadedAt = $state<Record<string, number>>({});
  let busy = $state(false);
  let issue = $state('');
  let info = $state('');
  let ownerToken = $state('');
  let showToken = $state(false);
  let jobs = $state<Job[]>([]);
  let jobDetails = $state<Record<string, Job>>({});
  let analyticsByPage = $state<Record<string, Analytics>>({});
  let jobActions = $state<Partial<Record<string, JobCommand>>>({});
  let settings = $state<Settings>(defaultSettings);
  let notifications = $state<Delivery[]>([]);
  let notificationDefaults = $state<NotificationPolicy>(emptyNotificationDefaults);
  let targets = $state<Notification[]>([]);
  let search = $state('');
  let filter = $state('');
  let sort = $state('next');
  let logsVersion = $state(0);
  let logsRefresh = $state(0);
  let mobileOpen = $state(false);
  let mobileToggle = $state<HTMLButtonElement>();
  let dark = $state(document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches));
  let main = $state<HTMLElement>();
  let activeLoad: AbortController | undefined;
  let sessionGeneration = 0;
  let settingsLoaded = false;
  let currentJob = $derived(routes.exec(route));
  let details = $derived(currentJob ? jobDetails[currentJob[1]] : undefined);
  let analytics = $derived(analyticsByPage[route]);
  let editor = $derived(route === '/jobs/new' || !!currentJob?.[2]);
  let refreshing = $derived(loadingPath === route);
  let pageLoading = $derived(refreshing && !(route in loadedAt) && route !== '/logs');
  let pageLabel = $derived(editor ? (route === '/jobs/new' ? 'New job' : 'Edit job') :
    details?.name ?? nav.find(section => route === section.path)?.label ?? 'Page unavailable');
  let timezone = $derived(settings.timezone);
  let query = $derived(search.trim().toLowerCase());
  let shown = $derived(jobs.filter(job => (!filter || filter === job.state) && (!query ||
    [job.name, job.description, ...job.tags, job.request.origin].some(part => part.toLowerCase().includes(query))))
    .sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : (a.next ?? Infinity) - (b.next ?? Infinity)));

  $effect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  });
  $effect(() => {
    document.title = authenticated ? pageLabel + ' · CronCoil' : 'Sign in · CronCoil';
  });
  function toggleTheme() {
    dark = !dark;
    try { localStorage.setItem('croncoil-theme', dark ? 'dark' : 'light'); } catch { /* Storage can be unavailable. */ }
  }
  function changeRoute(path: string, replace = false) {
    if (path === location.pathname + location.search) { mobileOpen = false; return; }
    if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
    syncRoute(true);
  }
  function syncRoute(scrollToTop = false) {
    route = path();
    routeSearch = location.search;
    mobileOpen = false;
    issue = '';
    info = '';
    void load();
    void tick().then(() => {
      if (scrollToTop) window.scrollTo(0, 0);
      main?.focus({ preventScroll: true });
    });
  }
  function intercept(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element)?.closest?.('a');
    if (!link || link.target || link.origin !== location.origin || link.hash || link.hasAttribute('download')) return;
    event.preventDefault();
    changeRoute(link.pathname + link.search);
  }
  function signOut() {
    sessionGeneration++;
    activeLoad?.abort();
    activeLoad = undefined;
    authenticated = false;
    setCsrf('');
    settings = defaultSettings;
    settingsLoaded = false;
    loadingPath = undefined;
    loadedAt = {};
    jobs = [];
    jobDetails = {};
    analyticsByPage = {};
    jobActions = {};
    targets = [];
    notifications = [];
    notificationDefaults = emptyNotificationDefaults;
    changeRoute('/login', true);
  }
  async function start() {
    if (route === '/login' && !initialCsrf) { booting = false; return; }
    try {
      setCsrf(initialCsrf ?? (await api<{ csrf: string }>('session')).csrf);
      authenticated = true;
      void load();
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) signOut();
      else issue = message(error);
    } finally { booting = false; }
  }
  onMount(() => {
    onSessionExpired(signOut);
    void start();
    const poll = setInterval(refreshMonitoring, FRESH_MS);
    return () => { clearInterval(poll); onSessionExpired(); activeLoad?.abort(); };
  });
  async function login(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    issue = '';
    try {
      const session = await api<{ csrf: string }>('login', 'POST', { token: ownerToken });
      ownerToken = '';
      showToken = false;
      setCsrf(session.csrf);
      authenticated = true;
      changeRoute('/', true);
    } catch (error) { issue = message(error); }
    finally { busy = false; }
  }
  async function load(force = false, quiet = false) {
    if (!authenticated) return;
    const page = route;
    if (loadingPath === page) return;
    activeLoad?.abort();
    loadingPath = undefined;
    if (!force && Date.now() - (loadedAt[page] ?? 0) < FRESH_MS) return;
    const controller = new AbortController();
    activeLoad = controller;
    loadingPath = page;
    const get = <T,>(resource: string) => api<T>(resource, 'GET', undefined, controller.signal);
    const match = routes.exec(page);
    const id = match && page !== '/jobs/new' ? match[1] : undefined;
    const isEditor = page === '/jobs/new' || !!match?.[2];
    try {
      const [preferences, list, stats, job, channels] = await Promise.all([
        page === '/settings' || !settingsLoaded ? get<Settings>('settings') : undefined,
        page === '/jobs' ? get<Job[]>('jobs') : undefined,
        (page === '/' || (id && !isEditor)) ? get<Analytics>('analytics' + (id ? '?job=' + id : '')) : undefined,
        id ? get<Job>('jobs/' + id) : undefined,
        page === '/settings' || isEditor ? get<{ targets: Notification[]; deliveries: Delivery[]; defaults: NotificationPolicy }>('notifications') : undefined,
      ]);
      if (controller.signal.aborted) return;
      if (preferences) { settings = preferences; settingsLoaded = true; }
      if (list) jobs = list;
      if (stats) analyticsByPage[page] = stats;
      if (job) jobDetails[job.id] = job;
      if (channels) {
        targets = channels.targets;
        notifications = channels.deliveries;
        notificationDefaults = channels.defaults;
      }
      loadedAt[page] = Date.now();
      if (quiet) logsRefresh++;
      else if (force) logsVersion++;
    } catch (error) {
      if (!controller.signal.aborted && !quiet) issue = message(error);
    } finally {
      if (activeLoad === controller) { activeLoad = undefined; loadingPath = undefined; }
    }
  }
  async function refresh() {
    if (refreshing) return;
    issue = '';
    await load(true);
  }
  function refreshMonitoring() {
    if (!document.hidden && authenticated && !editor && !busy && !refreshing &&
        (route === '/' || route === '/jobs' || route === '/logs' || currentJob)) void load(true, true);
  }
  function refreshOnVisibility() {
    if (Date.now() - (loadedAt[route] ?? 0) >= FRESH_MS) refreshMonitoring();
  }
  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !mobileOpen) return;
    mobileOpen = false;
    mobileToggle?.focus();
  }
  async function sessionAction(all = false) {
    issue = '';
    try { await api(all ? 'sessions' : 'session', 'DELETE'); signOut(); }
    catch (error) { if (error instanceof ApiFailure && error.status === 401) signOut(); else issue = message(error); }
  }
  function updateJob(job: Job) {
    const index = jobs.findIndex(item => item.id === job.id);
    if (index !== -1) jobs[index] = job;
    else if ('/jobs' in loadedAt) jobs.push(job);
  }
  function invalidateJob(job: Job) {
    const page = '/jobs/' + job.id;
    for (const affected of ['/', '/jobs', page]) {
      if (affected in loadedAt) loadedAt[affected] = 0;
      if (loadingPath === affected) {
        activeLoad?.abort();
        activeLoad = undefined;
        loadingPath = undefined;
        void load();
      }
    }
    delete loadedAt[page + '/edit'];
  }
  function savePreferences(value: Settings) {
    const minimumChanged = settings.minInterval !== value.minInterval;
    settings = value;
    for (const page of Object.keys(loadedAt)) {
      if (page === '/jobs/new' || page.endsWith('/edit') ||
          (minimumChanged && (page === '/' || page === '/jobs' || routes.test(page)))) loadedAt[page] = 0;
    }
  }
  function saveDefaults(value: NotificationPolicy) { notificationDefaults = value; }
  function saveTarget(value: Notification) {
    targets = [...targets.filter(item => item.id !== value.id), value].sort((a, b) => a.name.localeCompare(b.name));
  }
  function removeTarget(id: string) {
    targets = targets.filter(item => item.id !== id);
    notificationDefaults = { ...notificationDefaults, notificationIds: notificationDefaults.notificationIds.filter(item => item !== id) };
    for (const page of Object.keys(loadedAt)) {
      if (page.endsWith('/edit')) delete loadedAt[page];
    }
  }
  function savedJob(job: Job) {
    updateJob(job);
    invalidateJob(job);
    jobDetails[job.id] = job;
    loadedAt['/jobs/' + job.id] = 0;
    changeRoute('/jobs/' + job.id);
    info = 'Job saved.';
  }
  async function action(job: Job, command: JobCommand) {
    if (jobActions[job.id]) return;
    if (command === 'delete' && !confirm('Delete ' + job.name + '? Its execution history will be retained.')) return;
    const page = route;
    const generation = sessionGeneration;
    jobActions[job.id] = command;
    issue = ''; info = '';
    try {
      const result = await api<Job>('jobs/' + job.id + (command === 'delete' ? '' : '/' + command), command === 'delete' ? 'DELETE' : 'POST');
      if (generation !== sessionGeneration) return;
      if (command === 'duplicate') {
        updateJob(result);
        invalidateJob(result);
        if (page === route) changeRoute('/jobs/' + result.id + '/edit');
      } else if (command === 'delete') {
        jobs = jobs.filter(item => item.id !== job.id);
        delete jobDetails[job.id];
        invalidateJob(job);
        if (page === route) changeRoute('/jobs');
      } else {
        invalidateJob(job);
        if (command === 'run') {
          if (page === route) { info = 'Run queued.'; logsVersion++; }
        } else {
          updateJob(result);
          const previous = jobDetails[job.id];
          if (previous) jobDetails[job.id] = { ...result, request: { ...previous.request, ...result.request } };
          if (page === route) info = command === 'pause' ? 'Job paused.' : 'Job resumed.';
        }
      }
    } catch (error) { if (generation === sessionGeneration && page === route) issue = message(error); }
    finally { if (generation === sessionGeneration) delete jobActions[job.id]; }
  }
</script>

<svelte:window onclick={intercept} onkeydown={handleKeydown} onpopstate={() => syncRoute()} />
<svelte:document onvisibilitychange={refreshOnVisibility}/>

{#if booting}
  <div class="center-screen"><div class="boot-card" role="status"><img src="/assets/croncoil.svg" width="42" height="42" alt=""/><strong>CronCoil</strong><span><LoaderCircle class="spin" size={16}/> Opening workspace…</span></div></div>
{:else if !authenticated}
  <main class="center-screen">
    <section class="login">
      <a class="brand" href="/login"><img class="brand-mark" src="/assets/croncoil.svg" width="34" height="34" alt=""/>CronCoil</a>
      <h1>Sign in to CronCoil</h1>
      <p>Enter the owner token for this installation.</p>
      {#if issue}<p class="error" role="alert">{issue}</p>{/if}
      <form onsubmit={login} aria-busy={busy}>
        <div class="token-field">
          <label>Owner token<input type={showToken ? 'text' : 'password'} autocomplete="current-password" spellcheck="false" bind:value={ownerToken} required/></label>
          <button type="button" class="icon token-toggle" aria-label={showToken ? 'Hide owner token' : 'Show owner token'} onclick={() => showToken = !showToken}>{#if showToken}<EyeOff size={17}/>{:else}<Eye size={17}/>{/if}</button>
        </div>
        <button class="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} {#if busy}<LoaderCircle class="spin" size={17}/>{:else}<ArrowRight size={17}/>{/if}</button>
      </form>
      <div class="login-footer"><Shield size={14}/> Private workspace</div>
    </section>
  </main>
{:else}
  <a href="#main-content" class="skip-link">Skip to content</a>
  <div class="shell">
    <aside class:open={mobileOpen} class="sidebar">
      <div class="side-top"><a class="brand" href="/"><img class="brand-mark" src="/assets/croncoil.svg" width="34" height="34" alt=""/>CronCoil</a>
        <button bind:this={mobileToggle} type="button" class="icon menu" aria-expanded={mobileOpen} aria-controls="primary-nav" aria-label="Toggle navigation" onclick={() => mobileOpen = !mobileOpen}>{#if mobileOpen}<X size={21}/>{:else}<Menu size={21}/>{/if}</button>
      </div>
      <div class="side-content" id="primary-nav">
        <nav aria-label="Main navigation">
          {#each nav as section}
            {@const active = route === section.path || route.startsWith(section.path + '/')}
            <a href={section.path} class:active aria-current={active ? 'page' : undefined}><section.icon size={18}/>{section.label}</a>
          {/each}
        </nav>
        <div class="side-foot">
          <span class="zone"><Clock3 size={16}/><span><small>Schedule timezone</small>{timezone}</span></span>
          <button class="quiet" onclick={toggleTheme}>{#if dark}<Sun size={17}/>{:else}<Moon size={17}/>{/if}{dark ? 'Light mode' : 'Dark mode'}</button>
          <button class="quiet" onclick={() => sessionAction()}><LogOut size={17}/> Sign out</button>
        </div>
      </div>
    </aside>

    <main class="main" id="main-content" tabindex="-1" bind:this={main}>
      {#if issue}<p class="error" role="alert">{issue}<button onclick={refresh}>Retry</button></p>{/if}
      {#if info}<p class="notice status-notice" role="status"><CheckCircle2 size={17}/>{info}<button class="icon" aria-label="Dismiss message" onclick={() => info = ''}><X size={16}/></button></p>{/if}
      {#if pageLoading}
        <PageSkeleton title={pageLabel} layout={route === '/' ? 'overview' : route === '/jobs' ? 'table' : 'detail'}/>
      {:else if issue && !(route in loadedAt) && route !== '/logs'}
        <header class="page-head"><h1>{pageLabel}</h1></header>
      {:else if editor}
        {#if route === '/jobs/new' || details}
          {#key route}
            <JobEditor job={route === '/jobs/new' ? undefined : details} {settings} {targets} defaults={notificationDefaults}
              saved={savedJob} back={details ? '/jobs/' + details.id : '/jobs'}/>
          {/key}
        {/if}
      {:else if route === '/'}
        <header class="page-head"><h1>Overview</h1>
          <div class="actions"><button class="refresh" aria-label="Refresh overview" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/><span>Refresh</span></button>
            <a class="button primary" href="/jobs/new"><Plus size={17}/> New job</a></div></header>
        {#if analytics}<Overview data={analytics} {timezone}/>{/if}
      {:else if route === '/jobs'}
        <header class="page-head"><h1>Jobs</h1>
          <div class="actions"><button class="icon refresh" aria-label="Refresh jobs" title="Refresh jobs" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/></button>
            <a class="button primary" href="/jobs/new"><Plus size={17}/> New job</a></div></header>
        <section class="panel table-panel">
          <div class="toolbar"><label class="search"><Search size={16}/><input aria-label="Search jobs" type="search" bind:value={search} placeholder="Search jobs"/></label>
            <select aria-label="Filter by status" bind:value={filter}><option value="">All statuses</option><option value="active">Active</option><option value="paused">Paused</option><option value="completed">Completed</option><option value="expired">Expired</option><option value="blocked">Blocked by minimum interval</option></select>
            <select aria-label="Sort jobs" bind:value={sort}><option value="next">Next run</option><option value="name">Name</option></select>
            <span class="toolbar-count" aria-live="polite">{shown.length === jobs.length ? jobs.length : shown.length + ' of ' + jobs.length} {jobs.length === 1 ? 'job' : 'jobs'}</span>
          </div>
          {#if !shown.length}
            <div class="empty"><span class="empty-icon"><CalendarClock size={23}/></span><h2>{jobs.length ? 'No matching jobs' : 'No jobs yet'}</h2>
              {#if jobs.length}<button onclick={() => { search = ''; filter = ''; }}>Clear filters</button>
              {:else}<a class="button" href="/jobs/new"><Plus size={16}/> Create your first job</a>{/if}
            </div>
          {:else}
            <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics when mobile rows use CSS grid.) -->
            <div class="table-scroll"><table class="jobs-table" role="table" aria-label="Scheduled jobs">
              <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Job</th><th role="columnheader" scope="col">Status</th>
                <th role="columnheader" scope="col">Next run</th><th role="columnheader" scope="col">Last result</th><th role="columnheader" scope="col">Actions</th>
              </tr></thead>
              <tbody role="rowgroup">{#each shown as job (job.id)}
                <tr role="row">
                  <td class="job-identity" role="cell"><a class="row-link" href={'/jobs/' + job.id}>{job.name}</a>
                    <small class="job-summary"><span class="method">{job.request.method}</span><span>{job.scheduleDescription}</span></small>
                  </td>
                  <td class="job-state" role="cell"><span class={'badge ' + job.state}>{job.state === 'blocked' ? 'Blocked by minimum interval' : job.state}</span></td>
                  <td class="job-next" role="cell"><span class="mobile-label" aria-hidden="true">Next run</span>{when(job.next, job.schedule.timezone)}</td>
                  <td class="job-result" role="cell"><span class="mobile-label" aria-hidden="true">Last result</span>
                    {#if job.last}<span class={'badge ' + job.last}>{job.last}</span>{:else}—{/if}
                  </td>
                  <td class="job-actions" role="cell"><div class="actions">
                    <button disabled={!!jobActions[job.id]} class="icon" aria-label={'Run ' + job.name + ' now'} title="Run now" onclick={() => action(job, 'run')}>{#if jobActions[job.id] === 'run'}<LoaderCircle class="spin" size={15}/>{:else}<Zap size={15}/>{/if}</button>
                    {#if job.state === 'active' || job.state === 'paused' || job.state === 'blocked'}
                      <button disabled={!!jobActions[job.id]} class="icon" title={job.enabled ? 'Pause' : 'Resume'} aria-label={(job.enabled ? 'Pause ' : 'Resume ') + job.name} onclick={() => action(job, job.enabled ? 'pause' : 'resume')}>
                        {#if jobActions[job.id] === 'pause' || jobActions[job.id] === 'resume'}<LoaderCircle class="spin" size={15}/>{:else if job.enabled}<Pause size={15}/>{:else}<Play size={15}/>{/if}</button>
                    {/if}</div></td></tr>
              {/each}</tbody></table></div>
          {/if}
        </section>
      {:else if currentJob && details}
        <a class="back" href="/jobs"><ChevronLeft size={16}/> Jobs</a>
        <header class="page-head"><div><h1>{details.name}</h1><p>{details.description || details.scheduleDescription}</p></div>
          <div class="actions"><button disabled={!!jobActions[details.id]} onclick={() => action(details!, 'run')}>{#if jobActions[details.id] === 'run'}<LoaderCircle class="spin" size={16}/>{:else}<Zap size={16}/>{/if} Run now</button>
            <a class="button primary" href={'/jobs/' + details.id + '/edit'}><Pencil size={16}/> Edit</a></div></header>
        <section class="panel section">
          <div class="section-heading"><h2>Configuration</h2><span class={'badge ' + details.state}>{details.state === 'blocked' ? 'Blocked by minimum interval' : details.state}</span></div>
          <dl class="details"><div><dt>Request</dt><dd class="mono">{details.request.method} · {details.request.origin}</dd></div>
            {#if details.request.wakeCheck}<div><dt>Readiness</dt><dd>{details.request.wakeCheck === 'text' ? 'Response contains saved text' : 'Health endpoint returns 2xx'}</dd></div>{/if}
            <div><dt>Notifications</dt><dd>{details.notificationMode === 'custom' ? 'Custom policy' : details.notificationMode === 'off' ? 'Off' : 'Uses defaults'}</dd></div>
            <div><dt>Schedule</dt><dd>{details.scheduleDescription}</dd></div><div><dt>Next run</dt><dd>{when(details.next, details.schedule.timezone)}</dd></div>
            <div><dt>Consecutive failures</dt><dd>{details.failures}</dd></div>
            {#if details.tags.length}<div><dt>Tags</dt><dd>{details.tags.join(', ')}</dd></div>{/if}</dl>
          <div class="actions">
            {#if details.state === 'active' || details.state === 'paused' || details.state === 'blocked'}
              <button disabled={!!jobActions[details.id]} onclick={() => action(details!, details!.enabled ? 'pause' : 'resume')}>{#if jobActions[details.id] === 'pause' || jobActions[details.id] === 'resume'}<LoaderCircle class="spin" size={16}/>{:else if details.enabled}<Pause size={16}/>{:else}<Play size={16}/>{/if} {details.enabled ? 'Pause' : 'Resume'}</button>
            {/if}
            <button disabled={!!jobActions[details.id]} onclick={() => action(details!, 'duplicate')}>{#if jobActions[details.id] === 'duplicate'}<LoaderCircle class="spin" size={16}/>{:else}<Copy size={16}/>{/if} Duplicate</button>
            <button disabled={!!jobActions[details.id]} class="danger" onclick={() => action(details!, 'delete')}>{#if jobActions[details.id] === 'delete'}<LoaderCircle class="spin" size={16}/>{:else}<Trash2 size={16}/>{/if} Delete</button>
          </div>
        </section>
        {#if analytics}<Overview data={analytics} {timezone} compact/>{/if}
        <div class="section-heading"><h2>Execution history</h2><button class="icon refresh" aria-label="Refresh job history" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={17}/></button></div>
        <Logs job={details.id} timezone={details.schedule.timezone} revision={logsVersion} refresh={logsRefresh}/>
      {:else if route === '/logs'}
        <header class="page-head"><h1>Logs</h1><button class="refresh" aria-label="Refresh logs" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/><span>Refresh</span></button></header>
        {#key routeSearch}<Logs {timezone} revision={logsVersion} refresh={logsRefresh}/>{/key}
      {:else if route === '/settings'}
        <header class="page-head"><h1>Settings</h1><button class="refresh icon" aria-label="Refresh settings" title="Refresh settings" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/></button></header>
        {#if '/settings' in loadedAt}
          <SettingsPanel {settings} {targets} defaults={notificationDefaults} deliveries={notifications}
            {savePreferences} {saveDefaults} {saveTarget} {removeTarget} revoke={() => sessionAction(true)}/>
        {/if}
      {:else if !issue}
        <div class="panel empty"><CircleHelp size={24}/><h1>Page unavailable</h1><a href="/">Return to overview</a></div>
      {/if}
    </main>
  </div>
{/if}
