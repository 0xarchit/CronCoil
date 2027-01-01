<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { ArrowRight, CalendarClock, ChevronLeft, ChevronRight, CircleHelp, Copy, Eye, EyeOff, LoaderCircle, PanelLeftClose, PanelLeftOpen, Pause, Pencil, Play, Plus, RefreshCw, Search, Shield, Trash2, Zap } from '@lucide/svelte';
  import { api, ApiFailure, message, onSessionExpired, setCsrf, when } from './client';
  import { completedWithFailedRun, defaultSettings, emptyNotificationDefaults, type Analytics, type Delivery, type DeliveryPage, type Job, type Notification, type NotificationPolicy, type QueueStatus, type Settings } from './model';
  import HeartbeatMonitors from './HeartbeatMonitors.svelte';
  import StatusPages from './StatusPages.svelte';
  import JobEditor from './JobEditor.svelte';
  import JobTimings from './JobTimings.svelte';
  import UpcomingRuns from './UpcomingRuns.svelte';
  import Logs from './Logs.svelte';
  import Overview from './Overview.svelte';
  import SettingsPanel from './SettingsPanel.svelte';
  import PageSkeleton from './PageSkeleton.svelte';
  import DashboardSidebar from './DashboardSidebar.svelte';
  import RunHistory from './RunHistory.svelte';
  import Operations from './Operations.svelte';
  import ActionNotice from './ActionNotice.svelte';
  import ConfirmAction from './ConfirmAction.svelte';
  import JobActions from './JobActions.svelte';
  import StatusBadge from './StatusBadge.svelte';

  let { initialCsrf, release }: { initialCsrf?: string; release?: string } = $props();
  type JobCommand = 'duplicate' | 'pause' | 'resume' | 'run' | 'delete';
  const FRESH_MS = 30_000;
  const path = () => location.pathname.replace(/\/+$/, '') || '/';

  const pageLabels: Record<string, string> = { '/': 'Overview', '/heartbeats': 'Heartbeat Monitors', '/status-pages': 'Status Pages', '/operations': 'Operations', '/jobs': 'Jobs', '/logs': 'Logs', '/settings': 'Settings' };
  const scheduleStates: Record<Job['state'] | 'missed', string> = {
    active: 'Active', paused: 'Paused', completed: 'Completed', missed: 'Missed', expired: 'Expired', blocked: 'Blocked',
  };
  const queueBudgetLabels = { daily_attempts: 'daily attempt limit', daily_retries: 'daily retry limit', daily_writes: 'daily write budget' } as const;
  const isMonitor = (job: Job) => job.monitor?.enabled ?? job.tags.some(tag => tag.toLowerCase() === 'monitor');
  const monitorSources: Record<string, string> = {
    explicit: 'Configured explicitly', tag: 'Inherited from the monitor tag', legacy: 'Inherited from a legacy monitor record', none: 'Not configured',
  };
  function savedSidebar() {
    try { return localStorage.getItem('croncoil-sidebar') === 'collapsed'; } catch { return false; }
  }
  type Theme = 'system' | 'light' | 'dark';
  const systemTheme = matchMedia('(prefers-color-scheme: dark)');
  function savedTheme(): Theme {
    try {
      const value = localStorage.getItem('croncoil-theme');
      return value === 'dark' || value === 'light' ? value : 'system';
    } catch { return 'system'; }
  }
  function savedDensity(): 'comfortable' | 'compact' {
    try { return localStorage.getItem('croncoil-density') === 'compact' ? 'compact' : 'comfortable'; }
    catch { return 'comfortable'; }
  }
  const routes = /^\/jobs\/([^/]+)(\/edit|\/history)?\/?$/;
  let route = $state(path());
  let routeSearch = $state(location.search);
  let authenticated = $state(false);
  let booting = $state(true);
  let retryBoot = $state(false);
  let loginNotice = $state('');
  let returnRoute: string | undefined;
  let loadingPath = $state<string>();
  let loadedAt = $state<Record<string, number>>({});
  let refreshIssues = $state<Record<string, string>>({});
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
  let notificationDefaults = $state<NotificationPolicy>(emptyNotificationDefaults);
  let targets = $state<Notification[]>([]);
  let deliveries = $state<Delivery[]>([]);
  let deliveryNext = $state<string | null>(null);
  let deliveryIssue = $state('');
  let deliveryLoading = $state(false);
  let deliveryRequest = 0;
  let deliveryAppended = false;
  let deliveryRetryCursor: string | undefined;
  let selectedJobIds = $state<string[]>([]);
  let bulkBusy = $state(false);
  let triggerBusy = $state(false);
  let issuedTrigger = $state<{ jobId: string; token: string; url: string }>();
  let triggerOverrides = $state<Record<string, { value: boolean; at: number }>>({});
  let triggerClock = 0;
  let search = $state('');
  let filter = $state('');
  let resultFilter = $state('');
  let sort = $state('next');
  let logsVersion = $state(0);
  let mobileOpen = $state(false);
  let sidebarCollapsed = $state(savedSidebar());
  let theme = $state(savedTheme());
  let density = $state<'comfortable' | 'compact'>(savedDensity());
  let systemDark = $state(systemTheme.matches);
  let dark = $derived(theme === 'dark' || (theme === 'system' && systemDark));
  let main = $state<HTMLElement>();
  let confirmation = $state<ConfirmAction>();
  let activeLoad: AbortController | undefined;
  let sessionGeneration = 0;
  let settingsLoaded = false;
  let currentJob = $derived(routes.exec(route));
  let retainedHistory = $derived(currentJob?.[2] === '/history');
  let details = $derived(currentJob && !retainedHistory ? jobDetails[currentJob[1]] : undefined);
  let analytics = $derived(analyticsByPage[route]);
  let editor = $derived(route === '/jobs/new' || currentJob?.[2] === '/edit');
  let refreshing = $derived(loadingPath === route);
  let pageReady = $derived(route in loadedAt);
  let staleIssue = $derived(refreshIssues[route]);
  let pageLoading = $derived(refreshing && !pageReady && route !== '/logs');
  let pageLabel = $derived(editor ? (route === '/jobs/new' ? 'New job' : 'Edit job') :
    retainedHistory ? 'Retained history' :
    details?.name ?? pageLabels[route] ?? pageLabels['/' + route.split('/')[1]] ?? 'Page unavailable');
  let timezone = $derived(settings.timezone);
  let query = $derived(search.trim().toLowerCase());
  let listed = $derived(jobs);
  let shown = $derived(listed.filter(job => (!filter || filter === (job.scheduleOutcome ?? job.state)) &&
    (!resultFilter || resultFilter === (job.last ?? 'unrecorded')) && (!query ||
    [job.name, job.description, ...job.tags, job.request.origin].some(part => part.toLowerCase().includes(query))))
    .sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : (a.next ?? Infinity) - (b.next ?? Infinity)));

  $effect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  });
  $effect(() => {
    document.title = authenticated ? pageLabel + ' · CronCoil' : 'Sign in · CronCoil';
  });
  function setTheme(value: Theme) {
    theme = value;
    try {
      if (value === 'system') localStorage.removeItem('croncoil-theme');
      else localStorage.setItem('croncoil-theme', value);
    } catch { /* Storage can be unavailable. */ }
  }
  function setDensity(value: 'comfortable' | 'compact') {
    density = value;
    try { localStorage.setItem('croncoil-density', value); } catch { /* Storage can be unavailable. */ }
  }
  function toggleSidebar() {
    sidebarCollapsed = !sidebarCollapsed;
    try { localStorage.setItem('croncoil-sidebar', sidebarCollapsed ? 'collapsed' : 'pinned'); } catch { /* Storage can be unavailable. */ }
  }
  function changeRoute(path: string, replace = false) {
    if (path === location.pathname + location.search) {
      mobileOpen = false;
      return;
    }
    if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
    syncRoute(true);
  }
  function syncRoute(scrollToTop = false) {
    confirmation?.close();
    route = path();
    if (issuedTrigger && route !== '/jobs/' + issuedTrigger.jobId) issuedTrigger = undefined;
    routeSearch = location.search;
    if (route === '/jobs') {
      search = filter = resultFilter = '';
    }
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
  function signOut(reason = '', returnTo?: string) {
    sessionGeneration++;
    activeLoad?.abort();
    activeLoad = undefined;
    authenticated = false;
    setCsrf('');
    settings = defaultSettings;
    settingsLoaded = false;
    loadingPath = undefined;
    loadedAt = {};
    refreshIssues = {};
    jobs = [];
    jobDetails = {};
    analyticsByPage = {};
    jobActions = {};
    targets = [];
    deliveries = [];
    deliveryNext = null;
    deliveryIssue = '';
    deliveryLoading = false;
    deliveryRequest++;
    deliveryAppended = false;
    deliveryRetryCursor = undefined;
    selectedJobIds = [];
    bulkBusy = false;
    triggerBusy = false;
    issuedTrigger = undefined;
    triggerOverrides = {};
    triggerClock = 0;
    notificationDefaults = emptyNotificationDefaults;
    loginNotice = reason;
    returnRoute = reason && returnTo && returnTo !== '/login' ? returnTo : undefined;
    changeRoute('/login', true);
  }
  async function start() {
    retryBoot = false;
    if (route === '/login' && !initialCsrf) { booting = false; return; }
    try {
      setCsrf(initialCsrf ?? (await api<{ csrf: string }>('session')).csrf);
      authenticated = true;
      void load();
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 401) signOut('Your session expired. Sign in again to continue.', route);
      else { issue = message(error); retryBoot = true; }
    } finally { booting = false; }
  }
  function retryBootStart() {
    if (booting) return;
    booting = true;
    issue = '';
    void start();
  }
  onMount(() => {
    try { if (localStorage.getItem('croncoil-density') === 'compact') density = 'compact'; } catch { /* Browser storage is optional. */ }
    onSessionExpired(reason => {
      if (authenticated) signOut(reason ?? 'Your session expired. Sign in again to continue.', route);
    });
    void start();
    function changeSystemTheme(event: MediaQueryListEvent) { systemDark = event.matches; }
    systemTheme.addEventListener('change', changeSystemTheme);
    return () => {
      systemTheme.removeEventListener('change', changeSystemTheme);
      onSessionExpired();
      activeLoad?.abort();
    };
  });
  async function login(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    retryBoot = false;
    issue = '';
    try {
      const session = await api<{ csrf: string }>('login', 'POST', { token: ownerToken });
      ownerToken = '';
      showToken = false;
      setCsrf(session.csrf);
      authenticated = true;
      const destination = returnRoute ?? '/';
      returnRoute = undefined;
      loginNotice = '';
      changeRoute(destination, true);
    } catch (error) { issue = message(error); }
    finally { busy = false; }
  }
  type Resource<T> = { state: 'ok'; value: T } | { state: 'skipped' } | { state: 'failed'; error: string };
  async function resource<T>(request: Promise<T> | undefined): Promise<Resource<T>> {
    if (!request) return { state: 'skipped' };
    try { return { state: 'ok', value: await request }; }
    catch (error) { return { state: 'failed', error: message(error) }; }
  }
  async function load(force = false) {
    if (!authenticated) return;
    const page = route;
    const cacheKey = page;
    const triggerSince = triggerClock;
    const deliveryAtStart = deliveryRequest;
    if (loadingPath === page) return;
    activeLoad?.abort();
    loadingPath = undefined;
    if (!force && Date.now() - (loadedAt[cacheKey] ?? 0) < FRESH_MS) return;
    const controller = new AbortController();
    activeLoad = controller;
    loadingPath = page;
    const get = <T,>(resource: string) => api<T>(resource, 'GET', undefined, controller.signal);
    const match = routes.exec(page);
    const id = match && page !== '/jobs/new' ? match[1] : undefined;
    const historyPage = match?.[2] === '/history';
    const isEditor = page === '/jobs/new' || match?.[2] === '/edit';
    const analyticsQuery = new URLSearchParams({ dashboard: '1', activity: '1', usage: '0' });
    if (page === '/' && !settingsLoaded) analyticsQuery.set('settings', '1');
    if (force) analyticsQuery.set('refresh', 'fresh');
    const fetchSettings = page === '/settings' || (page !== '/' && !settingsLoaded);
    try {
      // Load prerequisites separately so a failed list never masquerades as an empty panel (M13/R04).
      const [prefResult, listResult, statsResult, jobResult, targetsResult, deliveriesResult] = await Promise.all([
        resource(fetchSettings ? get<Settings>('settings') : undefined),
        resource(page === '/jobs' ? get<Job[]>('jobs') : undefined),
        resource(page === '/' ? get<Analytics & { settings?: Settings }>('analytics?' + analyticsQuery) : undefined),
        resource(id && !historyPage ? get<Job>('jobs/' + id) : undefined),
        resource(page === '/settings' || isEditor ? get<{ targets: Notification[]; defaults: NotificationPolicy }>('notifications/targets') : undefined),
        resource(page === '/settings' ? get<DeliveryPage>('notifications/deliveries?limit=15') : undefined),
      ]);
      if (controller.signal.aborted) return;
      const failures: string[] = [];
      const required = <T,>(result: Resource<T>, label: string) => {
        if (result.state === 'ok') return result.value;
        if (result.state === 'failed') failures.push(label + ': ' + result.error);
        return undefined;
      };
      const preferences = fetchSettings ? required(prefResult, 'Settings') : undefined;
      const list = page === '/jobs' ? required(listResult, 'Jobs') : undefined;
      const stats = page === '/' ? required(statsResult, 'Overview') : undefined;
      const job = id && !historyPage ? required(jobResult, 'Job') : undefined;
      const channels = page === '/settings' || isEditor ? required(targetsResult, 'Notification destinations') : undefined;
      let loadedSettings = preferences ?? stats?.settings;
      if (!loadedSettings && page === '/' && analyticsQuery.has('settings') && !failures.length) {
        try { loadedSettings = await get<Settings>('settings'); }
        catch (error) { if (!controller.signal.aborted) failures.push('Settings: ' + message(error)); }
        if (controller.signal.aborted) return;
      }
      if (failures.length) {
        const text = failures.join(' ');
        if (cacheKey in loadedAt) refreshIssues[cacheKey] = text;
        else issue = text;
        return;
      }
      if (loadedSettings) { settings = loadedSettings; settingsLoaded = true; }
      if (list) {
        jobs = list.map(job => ({ ...job, hasTriggerToken: triggerState(job, triggerSince) }));
        const live = new Set(jobs.map(job => job.id));
        const pruned = selectedJobIds.filter(id => live.has(id));
        if (pruned.length !== selectedJobIds.length) selectedJobIds = pruned;
      }
      if (stats) analyticsByPage[page] = stats;
      if (job) jobDetails[job.id] = { ...job, hasTriggerToken: triggerState(job, triggerSince) };
      if (channels) {
        targets = channels.targets;
        notificationDefaults = channels.defaults;
      }
      if (page === '/settings') {
        // One owner for the delivery list: never replace an appended page from a slower load (L23).
        if (deliveriesResult.state === 'ok') {
          if (deliveryRequest === deliveryAtStart && !deliveryAppended && !deliveryLoading) {
            deliveries = deliveriesResult.value.deliveries;
            deliveryNext = deliveriesResult.value.next;
            deliveryIssue = '';
            deliveryRetryCursor = undefined;
          }
        } else if (deliveriesResult.state === 'failed' && deliveryRequest === deliveryAtStart && !deliveryAppended && !deliveryLoading) {
          deliveryIssue = deliveriesResult.error;
          deliveryRetryCursor = undefined;
        }
      }
      if (!(cacheKey in loadedAt)) issue = '';
      loadedAt[cacheKey] = Date.now();
      delete refreshIssues[cacheKey];
      if (force) logsVersion++;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (cacheKey in loadedAt) refreshIssues[cacheKey] = message(error);
      else issue = message(error);
    } finally {
      if (activeLoad === controller) { activeLoad = undefined; loadingPath = undefined; }
    }
  }
  async function fetchDeliveries(cursor?: string) {
    const request = ++deliveryRequest;
    deliveryLoading = true;
    deliveryIssue = '';
    deliveryRetryCursor = undefined;
    try {
      const page = await api<DeliveryPage>('notifications/deliveries?limit=15' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      if (request !== deliveryRequest) return;
      deliveries = cursor ? [...deliveries, ...page.deliveries] : page.deliveries;
      deliveryNext = page.next;
      deliveryAppended = !!cursor;
    } catch (error) {
      if (request === deliveryRequest) {
        deliveryIssue = message(error);
        deliveryRetryCursor = cursor;
      }
    }
    finally { if (request === deliveryRequest) deliveryLoading = false; }
  }
  function refreshDeliveries() { void fetchDeliveries(); }
  function retryDeliveries() { void fetchDeliveries(deliveryRetryCursor); }
  function loadMoreDeliveries() { if (deliveryNext) void fetchDeliveries(deliveryNext); }
  async function refresh() {
    if (refreshing) return;
    issue = '';
    await load(true);
  }
  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (!mobileOpen && sidebarCollapsed && document.activeElement?.closest('#dashboard-sidebar')) main?.focus({ preventScroll: true });
  }
  async function sessionAction(all = false) {
    issue = '';
    try { await api(all ? 'sessions' : 'session', 'DELETE'); signOut(); }
    catch (error) { if (error instanceof ApiFailure && error.status === 401) signOut(); else issue = message(error); }
  }
  function updateJob(job: Job) {
    const override = triggerOverrides[job.id];
    if (override) job = { ...job, hasTriggerToken: override.value };
    const index = jobs.findIndex(item => item.id === job.id);
    if (index !== -1) jobs[index] = job;
    else if ('/jobs' in loadedAt) jobs.push(job);
  }
  function applyTriggerState(jobId: string, value: boolean) {
    triggerOverrides[jobId] = { value, at: ++triggerClock };
    jobs = jobs.map(item => item.id === jobId ? { ...item, hasTriggerToken: value } : item);
    if (jobDetails[jobId]) jobDetails[jobId] = { ...jobDetails[jobId], hasTriggerToken: value };
  }
  /** Keep the local trigger result when a detail request that started earlier finishes later. */
  function triggerState(job: Job, since: number): boolean {
    const override = triggerOverrides[job.id];
    if (!override) return job.hasTriggerToken ?? false;
    if (override.at > since) return override.value;
    delete triggerOverrides[job.id];
    return job.hasTriggerToken ?? false;
  }
  function invalidateJob(job: Job) {
    const page = '/jobs/' + job.id;
    for (const affected of ['/', '/jobs', page]) {
      if (affected in loadedAt) loadedAt[affected] = 0;
      if (loadingPath && loadingPath === affected) {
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
  async function approveHost(host: string) {
    const generation = sessionGeneration;
    const preferences = await api<Settings>('settings/approved-hosts', 'POST', { host });
    if (generation === sessionGeneration) savePreferences(preferences);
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
  function confirmDelete(job: Job, trigger?: HTMLElement) {
    confirmation?.show({
      title: 'Delete ' + job.name + '?',
      description: 'The job will stop running. Existing run history is kept until your retention period ends.',
      label: 'Delete job',
      trigger,
      run: () => void action(job, 'delete'),
    });
  }
  async function action(job: Job, command: JobCommand) {
    if (jobActions[job.id]) return;
    const page = route;
    const generation = sessionGeneration;
    jobActions[job.id] = command;
    issue = ''; info = '';
    try {
      if (command === 'run') {
        const result = await api<{ id: string; queue?: QueueStatus }>('jobs/' + job.id + '/run', 'POST');
        if (generation !== sessionGeneration) return;
        if (result.queue) {
          jobs = jobs.map(item => item.id === job.id ? { ...item, queue: result.queue } : item);
          if (jobDetails[job.id]) jobDetails[job.id] = { ...jobDetails[job.id], queue: result.queue };
        }
        invalidateJob(job);
        if (page === route) {
          const queue = result.queue;
          info = queue?.deferReason && queue.deferReason !== 'retry_backoff'
            ? 'Run queued until the ' + queueBudgetLabels[queue.deferReason] + ' resets (' + when(queue.nextEligibleAt, timezone) + ').'
            : queue?.deferReason === 'retry_backoff'
              ? 'Run queued for retry (' + when(queue.nextEligibleAt, timezone) + ').'
              : 'Run queued.';
          logsVersion++;
        }
        return;
      }
      const result = await api<Job>('jobs/' + job.id + (command === 'delete' ? '' : '/' + command), command === 'delete' ? 'DELETE' : 'POST');
      if (generation !== sessionGeneration) return;
      if (command === 'duplicate') {
        updateJob(result);
        invalidateJob(result);
        if (page === route) changeRoute('/jobs/' + result.id + '/edit');
      } else if (command === 'delete') {
        jobs = jobs.filter(item => item.id !== job.id);
        delete jobDetails[job.id];
        selectedJobIds = selectedJobIds.filter(id => id !== job.id);
        if (issuedTrigger?.jobId === job.id) issuedTrigger = undefined;
        invalidateJob(job);
        if (page === route && currentJob && currentJob[1] === job.id) {
          // Keep retained evidence discoverable after a delete (D04); the list stays put for row deletions.
          changeRoute('/jobs/' + job.id + '/history');
          info = 'Job deleted. Retained history stays available until retention expires.';
        } else if (page === route) {
          info = 'Job deleted. Its retained history stays available until retention expires.';
        }
      } else {
        invalidateJob(job);
        updateJob(result);
        const previous = jobDetails[job.id];
        if (previous) jobDetails[job.id] = { ...result, request: { ...previous.request, ...result.request } };
        if (page === route) info = command === 'pause' ? 'Job paused.' : 'Job resumed.';
      }
    } catch (error) { if (generation === sessionGeneration && page === route) issue = message(error); }
    finally { if (generation === sessionGeneration) delete jobActions[job.id]; }
  }
  function toggleSelectAll() {
    if (shown.length && shown.every(j => selectedJobIds.includes(j.id))) {
      selectedJobIds = selectedJobIds.filter(id => !shown.some(j => j.id === id));
    } else {
      selectedJobIds = [...new Set([...selectedJobIds, ...shown.map(j => j.id)])];
    }
  }
  function toggleJobSelection(id: string) {
    selectedJobIds = selectedJobIds.includes(id)
      ? selectedJobIds.filter(item => item !== id)
      : [...selectedJobIds, id];
  }
  function confirmBulkDelete(trigger: HTMLElement) {
    if (bulkBusy || !selectedJobIds.length) return;
    const ids = [...selectedJobIds];
    confirmation?.show({
      title: `Delete ${ids.length} selected ${ids.length === 1 ? 'job' : 'jobs'}?`,
      description: 'The selected jobs will stop running. Existing run history is kept until your retention period ends.',
      label: ids.length === 1 ? 'Delete job' : 'Delete jobs',
      trigger,
      run: () => void runBulk('delete', ids),
    });
  }
  async function runBulk(command: 'pause' | 'resume' | 'run' | 'delete', ids = selectedJobIds) {
    if (bulkBusy || !ids.length) return;
    const page = route;
    const generation = sessionGeneration;
    bulkBusy = true;
    issue = '';
    info = '';
    try {
      const res = await api<{ updated: number; skipped: number }>('jobs/bulk', 'POST', { ids, action: command });
      if (generation !== sessionGeneration) return;
      selectedJobIds = selectedJobIds.filter(id => !ids.includes(id));
      await refresh();
      if (generation === sessionGeneration && page === route) {
        info = `Bulk ${command}: ${res.updated} updated${res.skipped ? `, ${res.skipped} skipped` : ''}.`;
      }
    } catch (error) {
      if (generation === sessionGeneration && page === route) issue = message(error);
    } finally {
      if (generation === sessionGeneration) bulkBusy = false;
    }
  }
  async function generateTrigger(job: Job) {
    if (triggerBusy) return;
    const generation = sessionGeneration;
    triggerBusy = true;
    issue = '';
    try {
      const res = await api<{ token: string; url: string }>(`jobs/${job.id}/trigger-token`, 'POST');
      if (generation !== sessionGeneration) return;
      if (route === '/jobs/' + job.id) issuedTrigger = { jobId: job.id, ...res };
      applyTriggerState(job.id, true);
    } catch (error) { if (generation === sessionGeneration) issue = message(error); }
    finally { if (generation === sessionGeneration) triggerBusy = false; }
  }
  async function revokeTrigger(job: Job) {
    if (triggerBusy) return;
    const generation = sessionGeneration;
    triggerBusy = true;
    issue = '';
    try {
      await api(`jobs/${job.id}/trigger-token`, 'DELETE');
      if (generation !== sessionGeneration) return;
      if (issuedTrigger?.jobId === job.id) issuedTrigger = undefined;
      applyTriggerState(job.id, false);
      info = 'Webhook trigger revoked.';
    } catch (error) { if (generation === sessionGeneration) issue = message(error); }
    finally { if (generation === sessionGeneration) triggerBusy = false; }
  }
  function confirmTriggerChange(job: Job, command: 'rotate' | 'revoke', trigger: HTMLElement) {
    const rotate = command === 'rotate';
    confirmation?.show({
      title: rotate ? 'Rotate trigger token?' : 'Revoke trigger token?',
      description: rotate ? 'The current token stops working immediately. Update any clients that call this trigger.'
        : 'The current token stops working immediately. Generate a new token to enable webhook triggers again.',
      label: rotate ? 'Rotate token' : 'Revoke token',
      trigger,
      run: () => void (rotate ? generateTrigger(job) : revokeTrigger(job)),
    });
  }
  async function copyTrigger(field: 'url' | 'token') {
    const credential = issuedTrigger;
    if (!credential) return;
    const label = field === 'url' ? 'Trigger URL' : 'Trigger token';
    try {
      await navigator.clipboard.writeText(credential[field]);
      if (issuedTrigger === credential) info = label + ' copied.';
    } catch {
      if (issuedTrigger === credential) issue = 'Clipboard unavailable. Select the ' + label.toLowerCase() + ' to copy it manually.';
    }
  }
  async function dismissTrigger() {
    issuedTrigger = undefined;
    await tick();
    document.getElementById('trigger-token-action')?.focus({ preventScroll: true });
  }
</script>

<svelte:window onclick={intercept} onkeydown={handleKeydown} onpopstate={() => syncRoute()}
  onresize={() => { if (mobileOpen && window.innerWidth > 760) mobileOpen = false; }} />

{#if booting}
  <div class="center-screen"><div class="boot-card" role="status"><img src="/assets/croncoil-mark.svg" width="42" height="42" alt=""/><strong>CronCoil</strong><span><LoaderCircle class="spin" size={16}/> Opening workspace…</span></div></div>
{:else if !authenticated}
  <main class="center-screen">
    <section class="login">
      <a class="brand" href="/login"><img class="brand-mark" src="/assets/croncoil-mark.svg" width="34" height="34" alt=""/>CronCoil</a>
      <h1>Sign in to CronCoil</h1>
      <p>Enter the owner token for this installation.</p>
      {#if loginNotice}<p class="notice" role="status">{loginNotice}</p>{/if}
      {#if issue}<p class="error" role="alert">{issue}{#if retryBoot}<button type="button" onclick={retryBootStart}>Retry</button>{/if}</p>{/if}
      <form onsubmit={login} aria-busy={busy}>
        <div class="token-field">
          <label>Owner token<input type={showToken ? 'text' : 'password'} autocomplete="current-password" spellcheck="false" bind:value={ownerToken} required/></label>
          <button type="button" class="icon token-toggle" aria-label={showToken ? 'Hide owner token' : 'Show owner token'} onclick={() => showToken = !showToken}>{#if showToken}<EyeOff size={17}/>{:else}<Eye size={17}/>{/if}</button>
        </div>
        <button class="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} {#if busy}<LoaderCircle class="spin" size={17}/>{:else}<ArrowRight size={17}/>{/if}</button>
      </form>
      <details class="login-help">
        <summary>Where is my owner token?</summary>
        <p>Open the credentials backup from <code>croncoil deploy</code> and copy <code>CRONCOIL_OWNER_TOKEN</code>.</p>
      </details>
      <div class="login-footer"><Shield size={14}/> Private workspace</div>
    </section>
  </main>
{:else}
  <ConfirmAction bind:this={confirmation}/>
  <a href="#main-content" class="skip-link">Skip to content</a>
  <div class="shell" class:rail={sidebarCollapsed} class:compact-tables={density === 'compact'}>
    <DashboardSidebar {route} {timezone} {release} {dark} bind:mobileOpen toggleTheme={() => setTheme(dark ? 'light' : 'dark')} signOut={() => sessionAction()}/>
    <div class="workspace">
      <header class="workspace-bar">
        <button type="button" class="icon sidebar-toggle" aria-label={sidebarCollapsed ? 'Pin sidebar open' : 'Collapse sidebar'}
          title={sidebarCollapsed ? 'Pin sidebar open' : 'Collapse sidebar'} aria-controls="dashboard-sidebar" onclick={toggleSidebar}>
          {#if sidebarCollapsed}<PanelLeftOpen size={18}/>{:else}<PanelLeftClose size={18}/>{/if}
        </button>
        <span class="workspace-label">Workspace</span><ChevronRight size={13} aria-hidden="true"/>
        <span class="workspace-location">{currentJob ? 'Jobs' : pageLabel}</span>
      </header>
    <main class="main" id="main-content" tabindex="-1" bind:this={main}>
      {#if issue}<p class="error" role="alert">{issue}<button onclick={refresh}>Retry</button></p>{/if}
      {#if staleIssue}<p class="notice stale-notice" role="status">Couldn’t refresh. Showing the last loaded data. {staleIssue}<button disabled={refreshing} onclick={refresh}>Retry</button></p>{/if}
      {#if info}<ActionNotice text={info} dismiss={() => info = ''}/>{/if}
      {#if pageLoading}
        <PageSkeleton title={pageLabel} layout={route === '/' ? 'overview' : route === '/jobs' ? 'table' : 'detail'}/>
      {:else if issue && !pageReady && route !== '/logs'}
        <header class="page-head"><h1>{pageLabel}</h1></header>
      {:else if editor}
        {#if route === '/jobs/new' || details}
          {#key route + routeSearch}
            <JobEditor job={route === '/jobs/new' ? undefined : details} {settings} {targets} {approveHost} defaults={notificationDefaults}
              saved={savedJob} back={details ? '/jobs/' + details.id : '/jobs'}/>
          {/key}
        {/if}
      {:else if route === '/'}
        <header class="page-head dashboard-head"><div><h1>Overview</h1>{#if loadedAt['/']}<p>Last refreshed {when(loadedAt['/'], timezone)}</p>{/if}</div>
          <div class="actions"><button class="icon refresh" aria-label="Refresh overview" title="Refresh overview" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/></button>
            <a class="button primary" href="/jobs/new"><Plus size={17}/> New job</a></div></header>
        {#if analytics}<Overview data={analytics} {timezone} now={loadedAt['/'] || Date.now()} retention={settings.retention}/>{/if}
      {:else if route === '/operations'}
        <Operations {timezone}/>
      {:else if route === '/status-pages' || route.startsWith('/status-pages/')}
        {#key route}<StatusPages {route} {timezone} navigate={changeRoute}/>{/key}
      {:else if route === '/heartbeats' || route.startsWith('/heartbeats/')}
        {#key route}<HeartbeatMonitors {route} {timezone} navigate={changeRoute}/>{/key}
      {:else if route === '/jobs'}
        <header class="page-head dashboard-head"><h1>{pageLabel}</h1>
          <div class="actions"><button class="icon refresh" aria-label="Refresh jobs" title="Refresh" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/></button>
            <a class="button primary" href="/jobs/new"><Plus size={17}/> New job</a></div></header>
        <section class="panel table-panel">
          <div class="toolbar"><label class="search"><Search size={16}/><input aria-label="Search jobs" type="search" bind:value={search} placeholder="Search jobs"/></label>
            <select aria-label="Filter by schedule state" bind:value={filter}><option value="">All schedules</option>{#each Object.entries(scheduleStates) as [state, label] (state)}<option value={state}>{label}</option>{/each}</select>
            <select aria-label="Filter by last result" bind:value={resultFilter}><option value="">All results</option><option value="success">Success</option>
              <option value="failure">Failure</option><option value="interrupted">Interrupted</option><option value="unrecorded">No result</option></select>
            <select aria-label="Sort jobs" bind:value={sort}><option value="next">Next run</option><option value="name">Name</option></select>
            {#if shown.length}
              <label class="check toolbar-select-all"><input type="checkbox" aria-label="Select all visible jobs" checked={shown.every(j => selectedJobIds.includes(j.id))} onchange={toggleSelectAll}/> Select all</label>
            {/if}
            <span class="toolbar-count" aria-live="polite">{shown.length === listed.length ? listed.length : shown.length + ' of ' + listed.length} {listed.length === 1 ? 'job' : 'jobs'}</span>
          </div>
          {#if selectedJobIds.length}
            <div class="actions bulk-job-actions" role="region" aria-label="Bulk job actions">
              <span>{selectedJobIds.length} selected</span>
              <button type="button" disabled={bulkBusy} onclick={() => runBulk('resume')}>Resume</button>
              <button type="button" disabled={bulkBusy} onclick={() => runBulk('pause')}>Pause</button>
              <button type="button" disabled={bulkBusy} onclick={() => runBulk('run')}>Run now</button>
              <button type="button" class="danger" disabled={bulkBusy} onclick={(event) => confirmBulkDelete(event.currentTarget)}>Delete</button>
              <button type="button" disabled={bulkBusy} onclick={() => selectedJobIds = []}>Clear</button>
            </div>
          {/if}
          {#if !shown.length}
            <div class="empty"><span class="empty-icon"><CalendarClock size={23}/></span>
              <h2>{listed.length ? 'No matching jobs' : 'No jobs yet'}</h2>
              {#if listed.length}<button onclick={() => { search = filter = resultFilter = ''; }}>Clear filters</button>
              {:else}<a class="button" href="/jobs/new"><Plus size={16}/> Create your first job</a>{/if}
            </div>
          {:else}
            <!-- svelte-ignore a11y_no_redundant_roles (Preserve table semantics when mobile rows use CSS grid.) -->
            <div class="table-scroll"><table class="jobs-table" role="table" aria-label="Scheduled jobs">
              <thead role="rowgroup"><tr role="row">
                <th role="columnheader" scope="col"><input class="header-select" type="checkbox" aria-label="Select all visible jobs" checked={shown.length > 0 && shown.every(j => selectedJobIds.includes(j.id))} onchange={toggleSelectAll}/></th>
                <th role="columnheader" scope="col">Job</th><th role="columnheader" scope="col">Schedule state</th>
                <th role="columnheader" scope="col">Next run</th><th role="columnheader" scope="col">Last result</th><th role="columnheader" scope="col">Actions</th>
              </tr></thead>
              <tbody role="rowgroup">{#each shown as job (job.id)}
                <tr role="row">
                  <td class="job-selection" role="cell"><input type="checkbox" aria-label={'Select ' + job.name} checked={selectedJobIds.includes(job.id)} onchange={() => toggleJobSelection(job.id)}/></td>
                  <td class="job-identity" role="cell"><a class="row-link" href={'/jobs/' + job.id}>{job.name}</a>
                    <small class="job-summary"><span class="method">{job.request.method}</span><span title={job.scheduleDescription}>{job.scheduleDescription}</span></small>
                  </td>
                  <td class="job-state" role="cell"><StatusBadge tone={job.scheduleOutcome ?? job.state} title={job.state === 'blocked' ? 'Blocked by the minimum interval setting' : undefined} label={scheduleStates[job.scheduleOutcome ?? job.state]}/>
                    {#if completedWithFailedRun(job)}<StatusBadge tone={job.last === 'interrupted' ? 'interrupted' : 'failure'} label={job.last === 'failure' ? 'Failed' : job.last === 'interrupted' ? 'Interrupted' : job.last ?? ''} title="The one-time schedule is complete, but its last execution did not succeed. It will not run again automatically."/>{/if}
                    {#if job.queue && job.queue.deferReason}
                      <small class="queue-note">{job.queue.deferReason === 'retry_backoff' ? 'Waiting to retry' : 'Deferred by ' + queueBudgetLabels[job.queue.deferReason]}
                        · eligible {when(job.queue.nextEligibleAt, timezone)}</small>
                    {:else if job.queue?.state === 'running'}<small class="queue-note">Running now</small>{/if}
                  </td>
                  <td class="job-next" role="cell"><span class="mobile-label" aria-hidden="true">Next run</span>{when(job.next, timezone)}</td>
                  <td class="job-result" role="cell"><span class="mobile-label" aria-hidden="true">Last result</span>
                    {#if job.last}<span class={'badge ' + job.last}>{job.last}</span>{:else}<small>Awaiting first run</small>{/if}

                  </td>
                  <td class="job-actions" role="cell"><div class="actions">
                    <a class="button icon" href={'/jobs/' + job.id + '/edit'} aria-label={'Edit ' + job.name} title="Edit"><Pencil size={15}/></a>
                    <button disabled={!!jobActions[job.id]} class="icon" aria-label={'Run ' + job.name + ' now'} title="Run now" onclick={() => action(job, 'run')}>{#if jobActions[job.id] === 'run'}<LoaderCircle class="spin" size={15}/>{:else}<Zap size={15}/>{/if}</button>
                    <JobActions {job} pending={!!jobActions[job.id]} action={command => action(job, command)} remove={trigger => confirmDelete(job, trigger)}/></div></td></tr>
              {/each}</tbody></table></div>
          {/if}
        </section>
      {:else if currentJob && retainedHistory}
        <a class="back" href="/jobs"><ChevronLeft size={16}/> Jobs</a>
        <header class="page-head"><div><h1>Retained history</h1><p>Deleted job history stays readable until your retention period removes it.</p></div></header>
        {#key currentJob[1]}
          <RunHistory job={currentJob[1]} {timezone} monitor={false}/>
          <JobTimings job={currentJob[1]} {timezone} saveWriteMode={settings.saveWriteMode}/>
        {/key}
        <div class="section-heading"><h2>Attempt logs</h2><button class="icon refresh" aria-label="Refresh retained attempt logs" title="Refresh attempt logs" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={17}/></button></div>
        <Logs job={currentJob[1]} {timezone} revision={logsVersion}/>
      {:else if currentJob && details}
        {@const monitor = isMonitor(details)}
        <a class="back" href="/jobs"><ChevronLeft size={16}/> Jobs</a>
        <header class="page-head"><div><h1>{details.name}</h1><p>{details.description || details.scheduleDescription}</p></div>
          <div class="actions"><button disabled={!!jobActions[details.id]} onclick={() => action(details!, 'run')}>{#if jobActions[details.id] === 'run'}<LoaderCircle class="spin" size={16}/>{:else}<Zap size={16}/>{/if} Run now</button>
            <a class="button primary" href={'/jobs/' + details.id + '/edit'}><Pencil size={16}/> Edit</a></div></header>
        <section class="panel section job-schedule">
          <div class="section-heading"><h2>Schedule and request</h2><span class={'badge ' + details.state}>{details.state === 'blocked' ? 'Blocked by minimum interval' : details.state}</span></div>
          <dl class="details">
            <div><dt>Schedule</dt><dd>{details.scheduleDescription}<small>{details.schedule.timezone}</small></dd></div>
            <div><dt>Next run</dt><dd>{when(details.next, timezone)}</dd></div>
            <div><dt>Request origin</dt><dd class="mono">{details.request.method} · {details.request.origin}</dd></div>
            {#if details.request.wakeCheck}<div><dt>Readiness</dt><dd>{details.request.wakeCheck === 'text' ? 'Response contains saved text' : 'Health endpoint returns 2xx'}</dd></div>{/if}
            <div><dt>Notifications</dt><dd>{details.notificationMode === 'custom' ? 'Custom policy' : details.notificationMode === 'off' ? 'Off' : 'Uses defaults'}</dd></div>
            <div><dt>Monitoring</dt><dd>{#if details.monitor.enabled}Enabled · {details.monitor.failureThreshold} failure{details.monitor.failureThreshold === 1 ? '' : 's'} · {details.monitor.recoveryThreshold} recovery success{details.monitor.recoveryThreshold === 1 ? '' : 'es'}{:else}Off{/if}
              <small>{monitorSources[details.monitor.source]}</small></dd></div>
            {#if details.tags.length}<div><dt>Tags</dt><dd>{details.tags.join(', ')}</dd></div>{/if}
          </dl>
        </section>
        <section class="panel section job-execution">
          <div class="section-heading"><h2>Execution</h2><span class={'badge ' + details.state}>{details.state === 'blocked' ? 'Blocked by minimum interval' : details.state}</span>
            {#if completedWithFailedRun(details)}<span class="badge failure" title="The one-time schedule is complete, but its last execution did not succeed">Failed</span>{/if}</div>
          {#if completedWithFailedRun(details)}<p class="help">The one-time schedule is complete and will not run again automatically. The last execution did not succeed.</p>{/if}
          <dl class="details">
            <div><dt>Last result</dt><dd>{#if details.last}<span class={'badge ' + details.last}>{details.last}</span>{:else}Awaiting first run{/if}</dd></div>
            <div><dt>Consecutive failures</dt><dd>{details.failures}</dd></div>
            {#if details.queue}
              <div><dt>Queue</dt><dd>
                {#if details.queue.state === 'running'}Running now
                {:else if details.queue.deferReason === 'retry_backoff'}Waiting to retry · eligible {when(details.queue.nextEligibleAt, timezone)}
                {:else if details.queue.deferReason}Deferred by {queueBudgetLabels[details.queue.deferReason]} · eligible {when(details.queue.nextEligibleAt, timezone)}
                {:else if details.queue.state === 'queued'}Queued · eligible {when(details.queue.nextEligibleAt, timezone)}
                {:else}Idle{/if}
                <small>Daily attempts used: {details.queue.budget.attemptsToday} of {details.queue.budget.dailyAttempts}</small></dd></div>
            {/if}
            {#if details.usage}
              {@const usage = details.usage}
              <div><dt>Usage ({settings.retention}d)</dt><dd>
                {usage.runsInRetention} {usage.runsInRetention === 1 ? 'run' : 'runs'} ({usage.successesInRetention} succeeded · {usage.failuresInRetention} failed)
                {#if usage.avgDurationMs !== null} · avg {usage.avgDurationMs} ms{/if}
                <small>{#if usage.dispatchedAttemptsInRetention != null}{usage.dispatchedAttemptsInRetention} dispatched {usage.dispatchedAttemptsInRetention === 1 ? 'attempt' : 'attempts'}{' · '}{/if}{usage.attemptsInRetention} retained attempt {usage.attemptsInRetention === 1 ? 'record' : 'records'}</small>
              </dd></div>
            {/if}
          </dl>
          <div class="trigger-settings">
            <strong>Webhook trigger</strong>
            <p class="help">Trigger this job externally via <code>POST /api/v1/trigger/{details.id}</code> with a Bearer token.</p>
            {#if issuedTrigger?.jobId === details.id}
              <div class="notice trigger-credentials" role="region" aria-label="New webhook trigger credentials">
                <p>Save this trigger token now. Closing this panel hides it for good.</p>
                <label>Trigger URL<input readonly value={issuedTrigger.url}/></label>
                <label>Trigger token<input readonly value={issuedTrigger.token}/></label>
                <div class="actions">
                  <button type="button" onclick={() => copyTrigger('url')}>Copy trigger URL</button>
                  <button type="button" onclick={() => copyTrigger('token')}>Copy trigger token</button>
                  <button type="button" onclick={dismissTrigger}>Done</button>
                </div>
              </div>
            {/if}
            <div class="actions">
              <button id="trigger-token-action" type="button" disabled={triggerBusy} onclick={event => details!.hasTriggerToken
                ? confirmTriggerChange(details!, 'rotate', event.currentTarget) : generateTrigger(details!)}>{details.hasTriggerToken ? 'Rotate trigger token' : 'Generate trigger token'}</button>
              {#if details.hasTriggerToken}<button type="button" class="danger" disabled={triggerBusy}
                onclick={event => confirmTriggerChange(details!, 'revoke', event.currentTarget)}>Revoke trigger token</button>{/if}
            </div>
          </div>
          {#key details.id}<UpcomingRuns job={details}/>{/key}
          <div class="actions">
            {#if details.state === 'active' || details.state === 'paused' || details.state === 'blocked'}
              <button disabled={!!jobActions[details.id]} onclick={() => action(details!, details!.enabled ? 'pause' : 'resume')}>{#if jobActions[details.id] === 'pause' || jobActions[details.id] === 'resume'}<LoaderCircle class="spin" size={16}/>{:else if details.enabled}<Pause size={16}/>{:else}<Play size={16}/>{/if} {details.enabled ? 'Pause' : 'Resume'}</button>
            {/if}
            <button disabled={!!jobActions[details.id]} onclick={() => action(details!, 'duplicate')}>{#if jobActions[details.id] === 'duplicate'}<LoaderCircle class="spin" size={16}/>{:else}<Copy size={16}/>{/if} Duplicate</button>
            <button disabled={!!jobActions[details.id]} class="danger" onclick={event => confirmDelete(details!, event.currentTarget)}>{#if jobActions[details.id] === 'delete'}<LoaderCircle class="spin" size={16}/>{:else}<Trash2 size={16}/>{/if} Delete</button>
          </div>
        </section>
        <section class="job-history" aria-label="Job history">
          <div class="section-heading"><h2>History</h2><p class="help">Run outcomes, alert deliveries, timings, and retained execution logs. Deleted job history stays available in its own retained view until retention expires.</p></div>
          {#key details.id}
            <RunHistory job={details.id} {timezone} {monitor}/>
            <JobTimings job={details.id} {timezone} saveWriteMode={settings.saveWriteMode}/>
          {/key}
          <div class="section-heading"><h2>Attempt logs</h2><button class="icon refresh" aria-label="Refresh job history" title="Refresh attempt logs" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={17}/></button></div>
          <Logs job={details.id} {timezone} revision={logsVersion}/>
        </section>
      {:else if route === '/logs'}
        <header class="page-head"><h1>Logs</h1><button class="refresh" aria-label="Refresh logs" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/><span>Refresh</span></button></header>
        {#key routeSearch}
          {@const params = new URLSearchParams(routeSearch)}
          <Logs {timezone} job={params.get('job') || undefined} initialOutcome={params.get('outcome') ?? ''}
            initialAttempt={params.get('attempt') || undefined} standalone revision={logsVersion}/>
        {/key}
      {:else if route === '/settings'}
        <header class="page-head"><h1>Settings</h1><button class="refresh icon" aria-label="Refresh settings" title="Refresh settings" disabled={refreshing} onclick={refresh}><RefreshCw class={refreshing ? 'spin' : ''} size={16}/></button></header>
        {#if '/settings' in loadedAt}
          <SettingsPanel {settings} {targets} defaults={notificationDefaults} {deliveries} {deliveryNext} {deliveryIssue} {deliveryLoading}
            {refreshDeliveries} {retryDeliveries} {loadMoreDeliveries}
            {savePreferences} {saveDefaults} {saveTarget} {removeTarget} revoke={() => sessionAction(true)}
            {density} {theme} {setTheme} {setDensity} {release}/>
        {/if}
      {:else if !issue}
        <div class="panel empty"><CircleHelp size={24}/><h1>Page unavailable</h1><a href="/">Return to overview</a></div>
      {/if}
    </main>
    </div>
  </div>
{/if}
