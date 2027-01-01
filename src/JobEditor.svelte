<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { CalendarClock, ChevronLeft, LoaderCircle, Save } from '@lucide/svelte';
  import { api, localTime, message, parseLocal, when } from './client';
  import { parseCurl } from './curl';
  import { clearDraft, mergeTyped, readDraft, saveDraft } from './drafts';
  import { intervalInputFloor, restoredIntervalUnit } from './editor';
  import DestinationApproval from './DestinationApproval.svelte';
  import NotificationFields from './NotificationFields.svelte';
  import RequestBodyEditor from './RequestBodyEditor.svelte';
  import { acceptsBody, defaultRequest, maxScheduleIntervalMinutes, methods, requestBodyLimit, requestRetryCountBounds, requestRetryDelayBounds, requestTimeoutBounds, requestTimingInRange, wakeDefaults, writeRequestMethod, type Assertion, type Job, type JobInput, type Notification, type NotificationPolicy, type RequestConfig, type Schedule, type Settings } from './model';

  let { job, settings, targets, defaults, saved, approveHost, back }: {
    job?: Job; settings: Settings; targets: Notification[]; saved: (job: Job) => void; back: string;
    defaults: NotificationPolicy; approveHost: (host: string) => Promise<void>;
  } = $props();

  function initialMonitorState(source: Job | undefined) {
    return { enabled: source?.monitor?.enabled ?? false, failureThreshold: source?.monitor?.failureThreshold ?? 2,
      recoveryThreshold: source?.monitor?.recoveryThreshold ?? 1 };
  }
  function initialFor(source: Job | undefined) {
    const zone = source?.schedule.timezone ?? settings.timezone;
    const kind = source?.schedule.kind;
    const minimum = Math.max(7, settings.minInterval);
    const monitor = initialMonitorState(source);
    const policy: NotificationPolicy = {
      notificationIds: [...source?.notificationIds ?? []],
      events: source && (source.notificationMode === 'custom' || source.events.length) ? [...source.events] : ['failure'],
      threshold: source?.threshold ?? 3,
    };
    return { zone, kind: kind?.type ?? 'interval', name: source?.name ?? '', description: source?.description ?? '',
      tags: source?.tags.join(', ') ?? '',
      interval: kind?.type === 'interval' ? kind.minutes : Math.max(5, settings.minInterval),
      minMinutes: kind?.type === 'random' ? kind.minMinutes : minimum,
      maxMinutes: kind?.type === 'random' ? kind.maxMinutes : Math.max(10, minimum),
      cron: kind?.type === 'cron' ? kind.expression : '0 9 * * *', start: localTime(source?.schedule.start ?? null, zone),
      end: localTime(source?.schedule.end ?? null, zone), once: localTime(kind?.type === 'once' ? kind.at : null, zone),
      enabled: source?.enabled ?? true, missed: source?.missed ?? 'skip',
      monitorEnabled: monitor.enabled, monitorFailure: monitor.failureThreshold, monitorRecovery: monitor.recoveryThreshold,
      notificationMode: source?.notificationMode ?? 'default', policy };
  }
  let draftJob = $state<Job | undefined>(untrack(() => job));
  const draftKey = untrack(() => 'job-editor:' + (job?.id ?? 'new'));
  let initialMonitor = $state(untrack(() => initialMonitorState(job)));
  let monitorSourceLabel = $derived(
    draftJob?.monitor?.source === 'explicit' ? 'Configured explicitly for this job.' :
    draftJob?.monitor?.source === 'tag' ? 'Inherited from the monitor tag. Saving changed thresholds stores an explicit setting.' :
    draftJob?.monitor?.source === 'legacy' ? 'Inherited from a legacy monitor record. Saving changed thresholds stores an explicit setting.' :
    'Not configured for this job yet.');
  function restoreForm(source: Job | undefined): { form: ReturnType<typeof initialFor>; unit: ReturnType<typeof restoredIntervalUnit>; restored: boolean } {
    const base = initialFor(source);
    const saved = readDraft<Record<string, unknown>>(draftKey);
    if (!saved) return { form: base, unit: 1, restored: false };
    if (source && typeof saved.revision === 'number' && saved.revision !== source.revision) return { form: base, unit: 1, restored: false };
    const merged = mergeTyped(base, saved);
    // Draft values are user input, so only known safe choices survive the restore.
    if (!['interval', 'random', 'cron', 'once'].includes(merged.kind)) merged.kind = base.kind;
    if (!['skip', 'latest'].includes(merged.missed)) merged.missed = base.missed;
    if (!['default', 'custom', 'off'].includes(merged.notificationMode)) merged.notificationMode = base.notificationMode;
    const rawPolicy = saved.policy;
    if (rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy)) {
      const policy = rawPolicy as Record<string, unknown>;
      const ids = Array.isArray(policy.notificationIds)
        ? policy.notificationIds.filter((id): id is string => typeof id === 'string') : base.policy.notificationIds;
      const events = Array.isArray(policy.events)
        ? policy.events.filter((event): event is NotificationPolicy['events'][number] =>
          event === 'failure' || event === 'repeated' || event === 'recovery') : base.policy.events;
      const threshold = typeof policy.threshold === 'number' && Number.isFinite(policy.threshold)
        ? policy.threshold : base.policy.threshold;
      merged.policy = { notificationIds: ids, events: events.length ? events : base.policy.events, threshold };
    }
    return { form: merged, unit: restoredIntervalUnit(saved.unit), restored: true };
  }
  const restoredDraft = untrack(() => restoreForm(job));
  let form = $state(untrack(() => restoredDraft.form));
  let draftRestored = $state(untrack(() => restoredDraft.restored));
  function safeDraft() {
    return {
      name: form.name, description: form.description, tags: form.tags, zone: form.zone, kind: form.kind,
      interval: form.interval, unit, minMinutes: form.minMinutes, maxMinutes: form.maxMinutes, cron: form.cron,
      start: form.start, end: form.end, once: form.once, enabled: form.enabled, missed: form.missed,
      monitorEnabled: form.monitorEnabled, monitorFailure: form.monitorFailure,
      monitorRecovery: form.monitorRecovery, notificationMode: form.notificationMode,
      policy: { notificationIds: [...form.policy.notificationIds], events: [...form.policy.events], threshold: form.policy.threshold },
    };
  }
  function discardDraft() {
    clearDraft(draftKey);
    resetFrom(job);
    draftRestored = false;
  }
  function initialRequestFor(source: Job | undefined): RequestConfig {
    if (!source) return structuredClone(defaultRequest);
    const { method, timeout, follow, waitForBody, expected, retries, delay, exponential, idempotency, preview, retryWrites } = source.request;
    return { ...structuredClone(defaultRequest), method, timeout: timeout ?? 10000, follow: follow ?? false, waitForBody: waitForBody ?? false,
      expected: expected ?? defaultRequest.expected, retries: retries ?? 0, delay: delay ?? 30000,
      exponential: exponential ?? true, idempotency: idempotency ?? false, preview: preview ?? false,
      retryWrites: retryWrites ?? false };
  }
  let request = $state(untrack(() => initialRequestFor(job)));
  function savedProxy() { return draftJob?.request.proxy ?? ''; }
  let proxy = $state(untrack(() => job?.request.proxy ?? ''));
  function savedCheck() { return draftJob?.request.wakeCheck ?? ''; }
  let wakeCheck = $state<'' | 'text' | 'status'>(untrack(() => job?.request.wakeCheck ?? ''));
  type TimingFields = Pick<RequestConfig, 'timeout' | 'retries' | 'delay' | 'exponential'>;
  function timingFields(source: TimingFields): TimingFields {
    return { timeout: source.timeout, retries: source.retries, delay: source.delay, exponential: source.exponential };
  }
  function initialTimings(source: Job | undefined) {
    if (source && source.request.wakeCheck) {
      return { ordinary: timingFields(defaultRequest), wake: timingFields(initialRequestFor(source)) };
    }
    return { ordinary: timingFields(initialRequestFor(source)), wake: timingFields(wakeDefaults) };
  }
  const startTimings = untrack(() => initialTimings(job));
  let ordinaryTimings = $state<TimingFields>(startTimings.ordinary);
  let wakeTimings = $state<TimingFields>(startTimings.wake);
  let readyText = $state('');
  let savedReadyText = $state<string | null>(null);
  let loadingReadyText = $state(false);
  let url = $state('');
  let headers = $state('');
  let params = $state('');
  let rules = $state('');
  let unit = $state(untrack(() => restoredDraft.unit));
  let replaceHeaders = $state(false);
  let replaceQuery = $state(false);
  let replaceBody = $state(false);
  let bodySubmitted = $state(false);
  let replaceAuth = $state(false);
  let replaceRules = $state(false);
  let editingRequest = $state(false);
  let approvingHost = $state(false);
  let confirmedOrigin = $state('');
  let issue = $state('');
  let previewIssue = $state('');
  let authDetails = $state<HTMLDetailsElement>();
  let timingDetails = $state<HTMLDetailsElement>();
  type SchedulePreview = { next: number[]; description: string; anchor?: number; randomWindowClosed?: boolean };
  let preview = $state<(SchedulePreview & { zone: string; random: boolean })>();
  let minDelayFloor = $derived(draftJob?.schedule.kind.type === 'random' && form.minMinutes === draftJob.schedule.kind.minMinutes
    ? 1 : settings.minInterval);
  let intervalFloor = $derived(intervalInputFloor(settings.minInterval, unit,
    draftJob?.schedule.kind.type === 'interval' && form.interval * unit === draftJob.schedule.kind.minutes));
  let draftAnchor = $state<{ key: string; value: number }>();
  let waiting = $state(false);
  let previewing = $state(false);
  let formReady = $state(false);
  let replacementOrigin = $derived.by(() => {
    if (!draftJob || !editingRequest) return '';
    const value = url.trim();
    if (!value) return '';
    try {
      const origin = new URL(value).origin;
      return origin === draftJob.request.origin ? '' : origin;
    } catch { return ''; }
  });
  let carryDestination = $derived(!!replacementOrigin && confirmedOrigin === replacementOrigin);
  $effect(() => {
    if (confirmedOrigin && confirmedOrigin !== replacementOrigin) confirmedOrigin = '';
  });
  function stateSnapshot() {
    return JSON.stringify({ form, request, url, headers, params, rules, unit, proxy, wakeCheck, readyText,
      replaceHeaders, replaceQuery, replaceBody, replaceAuth, replaceRules, editingRequest, carryDestination,
      ordinaryTimings, wakeTimings });
  }
  let baseRevision = $state(untrack(() => job?.revision));
  let baseline = stateSnapshot();
  let bodyAllowed = $derived(!wakeCheck && acceptsBody(request.method));
  let bodyIssue = $derived.by(() => {
    if (!bodyAllowed || (draftJob && !replaceBody) || request.body.type === 'none') return '';
    if (request.body.value.length > requestBodyLimit) return 'Shorten the request body to fit the limit.';
    if (request.body.type === 'json') {
      try { JSON.parse(request.body.value); }
      catch { return 'Enter valid JSON.'; }
    }
    return '';
  });
  const timingFieldsConfig = {
    timeout: { id: 'request-timeout', label: 'Timeout (ms)', bounds: requestTimeoutBounds },
    retries: { id: 'request-retries', label: 'Retry count', bounds: requestRetryCountBounds },
    delay: { id: 'request-delay', label: 'Retry delay (ms)', bounds: requestRetryDelayBounds },
  };
  const wholeNumber = new Intl.NumberFormat('en-US');
  function openTimingDetails() { if (timingDetails) timingDetails.open = true; }
  async function focusInvalid(details: HTMLDetailsElement | undefined, id: string) {
    if (details) details.open = true;
    await tick();
    document.getElementById(id)?.focus();
    return false;
  }
  // Native `required` cannot explain a field inside a closed <details>, so validate these in JS (L11).
  async function validateRequestFields() {
    if (draftJob && !editingRequest) return true;
    if (!wakeCheck && !request.expected.trim()) return focusInvalid(timingDetails, 'request-expected');
    for (const key of ['timeout', 'retries', 'delay'] as const) {
      const { bounds, id } = timingFieldsConfig[key];
      if (!requestTimingInRange(request[key], bounds)) return focusInvalid(timingDetails, id);
    }
    if (!draftJob || replaceAuth) {
      if (request.auth.type === 'bearer' && !request.auth.token.trim()) return focusInvalid(authDetails, 'auth-bearer-token');
      if (request.auth.type === 'basic' && !request.auth.username.trim()) return focusInvalid(authDetails, 'auth-username');
    }
    return true;
  }

  function readSchedule(): Schedule {
    const zone = form.zone.trim();
    function date(value: string, old: number | null | undefined) {
      const parsed = parseLocal(value, zone);
      if (parsed != null && old != null && draftJob?.schedule.timezone === zone &&
          localTime(parsed, zone) === localTime(old, zone)) return old;
      return parsed;
    }
    const schedule: Schedule = { timezone: zone, start: date(form.start, draftJob?.schedule.start), end: date(form.end, draftJob?.schedule.end),
      kind: form.kind === 'interval' ? { type: 'interval', minutes: form.interval * unit, anchor: 0 } :
        form.kind === 'random' ? { type: 'random', minMinutes: form.minMinutes, maxMinutes: form.maxMinutes } :
        form.kind === 'cron' ? { type: 'cron', expression: form.cron } :
        { type: 'once', at: date(form.once, draftJob?.schedule.kind.type === 'once' ? draftJob.schedule.kind.at : null)
          ?? (() => { throw new Error('Set the one-time execution date'); })() } };
    if (schedule.kind.type === 'interval' && schedule.kind.anchor === 0 && draftAnchor?.key === anchorKey(schedule)) {
      const unchanged = draftJob?.schedule.kind.type === 'interval' && draftJob.schedule.kind.minutes === schedule.kind.minutes &&
        draftJob.schedule.timezone === schedule.timezone && draftJob.schedule.start === schedule.start;
      if (!unchanged) schedule.kind.anchor = draftAnchor.value;
    }
    return schedule;
  }
  function anchorKey(schedule: Schedule) {
    return [schedule.timezone, schedule.start ?? '', schedule.kind.type === 'interval' ? schedule.kind.minutes : ''].join('|');
  }
  let previewKey = $derived([form.zone, form.start, form.end, form.kind, form.interval, unit,
    form.minMinutes, form.maxMinutes, form.cron, form.once].join('|'));
  let mounted = false;
  onMount(() => {
    formReady = true;
    mounted = true;
    return () => { mounted = false; };
  });
  $effect(() => {
    const value = safeDraft();
    const current = draftJob;
    if (!formReady || !mounted) return;
    const snapshot = stateSnapshot();
    if (snapshot === baseline) return;
    saveDraft(draftKey, { ...value, revision: current?.revision });
  });
  function resetFrom(source: Job | undefined) {
    draftJob = source;
    baseRevision = source?.revision;
    initialMonitor = initialMonitorState(source);
    form = initialFor(source);
    draftRestored = false;
    request = initialRequestFor(source);
    const timings = initialTimings(source);
    ordinaryTimings = timings.ordinary;
    wakeTimings = timings.wake;
    proxy = savedProxy();
    wakeCheck = savedCheck();
    readyText = '';
    savedReadyText = null;
    loadingReadyText = false;
    url = '';
    headers = '';
    params = '';
    rules = '';
    unit = 1;
    replaceHeaders = false;
    replaceQuery = false;
    replaceBody = false;
    bodySubmitted = false;
    replaceAuth = false;
    replaceRules = false;
    editingRequest = false;
    confirmedOrigin = '';
    preview = undefined;
    previewIssue = '';
    draftAnchor = undefined;
    issue = '';
    baseline = stateSnapshot();
  }
  let trackedJob = untrack(() => job);
  $effect(() => {
    const current = job;
    untrack(() => {
      if (current === trackedJob) return;
      const previous = trackedJob;
      trackedJob = current;
      if (!current || !previous || current.id !== previous.id) {
        resetFrom(current);
        return;
      }
      if (stateSnapshot() === baseline) resetFrom(current);
    });
  });
  $effect(() => {
    if (!formReady || !previewKey) return;
    const request = new AbortController();
    previewing = true;
    previewIssue = '';
    const timer = setTimeout(() => void showPreview(request.signal), 350);
    return () => { clearTimeout(timer); request.abort(); };
  });
  async function showPreview(signal: AbortSignal) {
    try {
      const schedule = readSchedule();
      const data = await api<SchedulePreview>('preview', 'POST', { ...schedule, job: draftJob?.id }, signal);
      if (!signal.aborted) {
        preview = { ...data, zone: schedule.timezone, random: schedule.kind.type === 'random' };
        if (schedule.kind.type === 'interval' && typeof data.anchor === 'number') {
          draftAnchor = { key: anchorKey(schedule), value: data.anchor };
        }
      }
    } catch (error) {
      if (!signal.aborted) { previewIssue = message(error); preview = undefined; }
    } finally { if (!signal.aborted) previewing = false; }
  }
  function pairs(text: string, separator: string, label: string): [string, string][] {
    return text.split('\n').filter(line => line.trim()).map(line => {
      const index = line.indexOf(separator);
      if (index < 1) throw new Error(label + ' needs a name and value on each line');
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    });
  }
  function selectCheck(event: Event) {
    const selected = (event.currentTarget as HTMLSelectElement).value as typeof wakeCheck;
    if (selected === wakeCheck) return;
    if (wakeCheck) wakeTimings = timingFields(request);
    else ordinaryTimings = timingFields(request);
    Object.assign(request, selected ? wakeTimings : ordinaryTimings);
    wakeCheck = selected;
  }
  function goToSection(id: string) {
    const section = document.getElementById(id);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: 'start' });
  }
  async function toggleSavedText() {
    if (savedReadyText !== null) {
      savedReadyText = null;
      return;
    }
    if (!draftJob) return;
    loadingReadyText = true;
    issue = '';
    try {
      savedReadyText = (await api<{ readyText: string }>('jobs/' + draftJob.id + '/ready-text', 'POST')).readyText;
    } catch (error) { issue = message(error); }
    finally { loadingReadyText = false; }
  }
  function buildRequestPayload(): Partial<RequestConfig> {
    const { method, timeout, follow, waitForBody, expected, retries, delay, exponential, idempotency, preview, retryWrites } = request;
    const req: Partial<RequestConfig> = {
      method, timeout, follow, waitForBody: waitForBody ?? false, expected, retries, delay, exponential, idempotency, preview,
      retryWrites: retryWrites ?? false,
    };
    const proxyName = proxy.trim();
    if (!replacementOrigin || carryDestination || proxyName !== savedProxy()) req.proxy = proxyName || null;
    if (carryDestination) req.confirmDestinationChange = true;
    if (wakeCheck) {
      req.method = 'GET';
      req.body = { type: 'none', value: '' };
      if (wakeCheck === 'status') req.wake = { readyText: null };
      else if (readyText.trim()) req.wake = { readyText: readyText.trim() };
      else if (savedCheck() !== 'text') throw new Error('Enter the text that signals readiness');
    } else {
      req.wake = null;
      if (!draftJob || replaceBody) {
        req.body = bodyAllowed && request.body.type !== 'none' ? $state.snapshot(request.body) : { type: 'none', value: '' };
      }
      if (!draftJob || replaceRules) req.assertions = rules.trim() ? JSON.parse(rules) as Assertion[] : [];
    }
    if (!draftJob || url.trim()) req.url = url.trim();
    if (!draftJob || replaceHeaders) req.headers = pairs(headers, ':', 'Header');
    if (!draftJob || replaceQuery) req.query = pairs(params, '=', 'Query parameter');
    if (!draftJob || replaceAuth) req.auth = $state.snapshot(request.auth);
    return req;
  }
  let curlOpen = $state(false);
  let curlInput = $state('');
  let curlError = $state('');
  let curlWarnings = $state<string[]>([]);
  function applyCurl() {
    curlError = '';
    curlWarnings = [];
    try {
      const parsed = parseCurl(curlInput);
      editingRequest = true;
      wakeCheck = '';
      request.method = parsed.method;
      url = parsed.url;
      headers = parsed.headers.map(([k, v]) => `${k}: ${v}`).join('\n');
      replaceHeaders = true;
      // The imported URL already contains its query. Moving it into the line editor would re-encode it.
      params = '';
      replaceQuery = true;
      request.body = parsed.body;
      replaceBody = true;
      request.auth = parsed.auth;
      replaceAuth = true;
      if (parsed.idempotency) request.idempotency = true;
      if (parsed.follow !== undefined) request.follow = parsed.follow;
      if (parsed.timeout !== undefined) request.timeout = parsed.timeout;
      curlWarnings = parsed.warnings;
      if (!curlWarnings.length) {
        curlOpen = false;
        curlInput = '';
      }
    } catch (err) {
      curlError = message(err);
    }
  }
  let testingRequest = $state(false);
  type RequestTestResult = { ok: boolean; status: number | null; duration: number; outcome: string; error: string | null; preview: string | null };
  let testResult = $state<RequestTestResult>();
  let testedSnapshot = '';
  // A test result only describes the request it was run against (L10).
  $effect(() => {
    const current = stateSnapshot();
    untrack(() => {
      if (testResult && testedSnapshot && current !== testedSnapshot) testResult = undefined;
    });
  });
  async function runTestRequest() {
    if (testingRequest || approvingHost) return;
    testingRequest = true;
    testResult = undefined;
    issue = '';
    let snapshot: string | undefined;
    try {
      if (!(await validateRequestFields())) return;
      snapshot = stateSnapshot();
      const payload = !draftJob || editingRequest ? buildRequestPayload() : {};
      const endpoint = draftJob ? `jobs/${draftJob.id}/test` : 'jobs/test';
      const result = await api<RequestTestResult>(endpoint, 'POST', { request: payload });
      if (stateSnapshot() === snapshot) {
        testedSnapshot = snapshot;
        testResult = result;
      }
    } catch (err) {
      if (snapshot === undefined || stateSnapshot() === snapshot) issue = message(err);
    } finally {
      testingRequest = false;
    }
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (waiting || approvingHost) return;
    if ((!draftJob || editingRequest) && bodyIssue) {
      bodySubmitted = true;
      document.getElementById('request-body')?.focus();
      return;
    }
    if (!(await validateRequestFields())) return;
    waiting = true;
    issue = '';
    try {
      const draft: JobInput = { name: form.name, description: form.description, tags: form.tags.split(',').map(tag => tag.trim()).filter(Boolean),
        enabled: form.enabled, schedule: readSchedule(), missed: form.missed, revision: draftJob ? baseRevision : undefined,
        notificationMode: form.notificationMode, ...$state.snapshot(form.policy) };
      const monitorChanged = form.monitorEnabled !== initialMonitor.enabled || form.monitorFailure !== initialMonitor.failureThreshold ||
        form.monitorRecovery !== initialMonitor.recoveryThreshold;
      if (draftJob?.monitor?.source === 'explicit' || monitorChanged || (!draftJob && form.monitorEnabled)) {
        draft.monitor = { enabled: form.monitorEnabled, failureThreshold: form.monitorFailure, recoveryThreshold: form.monitorRecovery };
      }
      if (!draftJob || editingRequest) draft.request = buildRequestPayload();
      const result = await api<Job>(draftJob ? 'jobs/' + draftJob.id : 'jobs', draftJob ? 'PUT' : 'POST', draft);
      clearDraft(draftKey);
      if (mounted) saved(result);
    } catch (error) { issue = message(error); }
    finally { waiting = false; }
  }
</script>

{#snippet requestTimingField(key: keyof typeof timingFieldsConfig)}
  {@const { id, label, bounds } = timingFieldsConfig[key]}
  {@const invalid = !requestTimingInRange(request[key], bounds)}
  <label>{label}
    <input {id} aria-label={label} aria-describedby={id + '-range'} aria-invalid={invalid} type="number"
      min={bounds.min} max={bounds.max} step="1" required bind:value={request[key]} oninvalid={openTimingDetails}/>
    <small id={id + '-range'} class:timing-invalid={invalid}>
      {invalid ? 'Enter a whole number from ' : 'Range '}{wholeNumber.format(bounds.min)}{invalid ? ' to ' : '–'}{wholeNumber.format(bounds.max)}.
    </small>
  </label>
{/snippet}

<a class="back" href={back}><ChevronLeft size={16}/> {draftJob ? 'Job details' : 'Jobs'}</a>
<header class="page-head"><h1>{draftJob ? 'Edit job' : 'Create job'}</h1></header>
<nav class="editor-nav" aria-label="Job editor sections">
  <button type="button" onclick={() => goToSection('job-basics')}>Details</button>
  <button type="button" onclick={() => goToSection('job-request')}>Request</button>
  <button type="button" onclick={() => goToSection('job-schedule')}>Schedule</button>
  <button type="button" onclick={() => goToSection('job-monitoring')}>Monitoring</button>
  <button type="button" onclick={() => goToSection('job-notifications')}>Notifications</button>
</nav>
<form onsubmit={save} class="editor">
  {#if draftRestored}<p class="notice" role="status">Restored unsaved changes from this tab. <button type="button" onclick={discardDraft}>Discard draft</button></p>{/if}
  {#if issue}<p class="error" role="alert">{issue}</p>{/if}
  <section id="job-basics" class="panel section editor-section" tabindex="-1">
    <h2>Job details</h2>
    <div class="fields">
      <label>Name<input bind:value={form.name} maxlength="100" required placeholder="Sync inventory"/></label>
      <label>Tags<input bind:value={form.tags} placeholder="inventory, daily"/></label>
      <label class="wide">Description<textarea bind:value={form.description} rows="2" maxlength="1000"></textarea></label>
    </div>
    <label class="check"><input type="checkbox" bind:checked={form.enabled}/> Enable schedule</label>
  </section>

  <section id="job-request" class="panel section editor-section" tabindex="-1">
    <div class="section-heading"><h2>HTTP request</h2>
      <div class="actions">
        <button type="button" onclick={() => { curlOpen = !curlOpen; curlError = ''; if (!curlOpen) curlWarnings = []; }}>{curlOpen ? 'Close cURL' : 'Import cURL'}</button>
        <button type="button" disabled={testingRequest || approvingHost} onclick={runTestRequest}>{testingRequest ? 'Testing…' : 'Test request'}</button>
        {#if draftJob}<label class="check"><input type="checkbox" disabled={approvingHost} bind:checked={editingRequest}/> Edit request</label>{/if}
      </div>
    </div>
    {#if curlOpen}
      <div class="stack">
        <label>Paste cURL command<textarea bind:value={curlInput} rows="3" placeholder="curl -X POST https://api.example.com/hook -H 'Authorization: Bearer ...'"></textarea></label>
        {#if curlError}<p class="field-error" role="alert">{curlError}</p>{/if}
        {#if curlWarnings.length}
          <div class="notice" role="status">
            <strong>Imported with adjustments</strong>
            <ul class="plain-list">{#each curlWarnings as warning}<li>{warning}</li>{/each}</ul>
          </div>
        {/if}
        <div class="actions"><button type="button" onclick={applyCurl}>Apply cURL</button></div>
      </div>
    {/if}
    {#if testResult}
      <div class={testResult.ok ? 'notice' : 'error'} role="status">
        <strong>{testResult.ok ? 'Test succeeded' : 'Test failed'}</strong> · HTTP {testResult.status ?? '—'} · {testResult.duration} ms
        {#if testResult.error}<span> · {testResult.error}</span>{/if}
        {#if testResult.preview}<pre>{testResult.preview}</pre>{/if}
      </div>
    {/if}
    {#if draftJob && !editingRequest}
      <p class="mono">{draftJob.request.method} · {draftJob.request.origin}{draftJob.request.wakeCheck ? ' · Wake & Verify' : ''}</p>
      <p class="help">Showing the request origin. CronCoil still sends the saved path and query.</p>
      {#if draftJob.request.wakeCheck === 'text'}<p class="help">Saved ready-text check is active.</p>{/if}
    {:else}
      <label>Request mode<select value={wakeCheck} onchange={selectCheck}>
        <option value="">HTTP request</option><option value="text">Wake &amp; Verify — ready text</option>
        <option value="status">Wake &amp; Verify — health endpoint</option>
      </select></label>
      <div class="request-line">
        <div class="method-field">
          <label for="request-method">Method</label>
          {#if wakeCheck}<input id="request-method" value="GET" readonly/>
          {:else}<select id="request-method" bind:value={request.method}>{#each methods as method}<option>{method}</option>{/each}</select>{/if}
        </div>
        <label>Request URL<input type="url" bind:value={url} required={!draftJob} placeholder={draftJob ? 'Leave blank to keep the full saved URL' : 'https://api.example.com/task'}/></label>
      </div>
      {#if wakeCheck === 'text'}
        <label>Ready text<input bind:value={readyText} maxlength="1024" required={savedCheck() !== 'text'}
          placeholder={savedCheck() === 'text' ? 'Leave blank to keep saved text' : 'status: ready'}/>
          <small>{savedCheck() === 'text' ? 'Saved text is active. Leave blank to keep it, or enter replacement text.' :
            'Use text in the server response that only appears once the app is ready.'}</small>
        </label>
        {#if savedCheck() === 'text'}
          <div class="actions">
            <button type="button" aria-expanded={savedReadyText !== null} disabled={loadingReadyText} onclick={toggleSavedText}>
              {loadingReadyText ? 'Loading saved text…' : savedReadyText === null ? 'Show saved text' : 'Hide saved text'}
            </button>
          </div>
          {#if savedReadyText !== null}<pre aria-label="Saved ready text">{savedReadyText}</pre>{/if}
        {/if}
      {:else if wakeCheck === 'status'}
        <p class="help">Use a health URL that returns a 2xx status only when the app is ready.</p>
      {/if}
      <DestinationApproval {url} allowlist={settings.allowlist} bind:busy={approvingHost} {approveHost} editing={!!draftJob}/>
      {#if replacementOrigin}
        <div class="destination-approval">
          <p class="help" role="status">Moving to <strong>{replacementOrigin}</strong> clears saved headers, query parameters, body, authentication, assertions, proxy, and Wake ready text unless you confirm. Replacement values you enter will be used.</p>
          <label class="check"><input type="checkbox" checked={carryDestination}
            onchange={(event) => confirmedOrigin = event.currentTarget.checked ? replacementOrigin : ''}/> Keep saved request details for the new destination</label>
        </div>
      {/if}
      {#if bodyAllowed}
        {#if draftJob}<label class="check"><input bind:checked={replaceBody} type="checkbox"/> Replace or clear saved body</label>{/if}
        {#if !draftJob || replaceBody}<RequestBodyEditor bind:body={request.body} validation={bodyIssue} submitted={bodySubmitted}/>{/if}
      {:else if !wakeCheck && draftJob && acceptsBody(draftJob.request.method)}
        <label class="check"><input bind:checked={replaceBody} type="checkbox"/> Remove any saved request body</label>
        <p class="help">GET and HEAD cannot send a body. Remove it if this job has one saved.</p>
      {/if}
      <details>
        <summary>Headers, query and proxy</summary>
        <label>HTTP proxy (optional)<input bind:value={proxy} maxlength="512" placeholder="http://user:pass@host:port, host:port:user:pass, or relay name"/>
          <small>Enter an HTTP proxy URL (<code>http://user:pass@host:port</code> or <code>host:port:user:pass</code>), or a named proxy configured on your HTTP proxy relay.</small>
          {#if replacementOrigin && !carryDestination && savedProxy() && proxy.trim() === savedProxy()}
            <small>The saved proxy will be cleared for this destination.</small>
          {/if}</label>
        <div class="fields">
          {#if draftJob}<label class="check"><input bind:checked={replaceHeaders} type="checkbox"/> Replace headers</label><label class="check"><input bind:checked={replaceQuery} type="checkbox"/> Replace query parameters</label>{/if}
          {#if !draftJob || replaceHeaders}<label>Headers<textarea bind:value={headers} rows="3" placeholder="Accept: application/json"></textarea><small>One name: value per line</small></label>{/if}
          {#if !draftJob || replaceQuery}<label>Query parameters<textarea bind:value={params} rows="3" placeholder="limit=20"></textarea><small>One name=value per line</small></label>{/if}
        </div>
      </details>
      <details bind:this={authDetails}>
        <summary>Authentication</summary>
        {#if draftJob}<label class="check"><input bind:checked={replaceAuth} type="checkbox"/> {draftJob.request.hasAuth ? 'Replace or clear saved authentication' : 'Add authentication'}</label>{/if}
        {#if !draftJob || replaceAuth}
          <div class="fields">
            <label>Authentication type<select bind:value={request.auth.type}><option value="none">None</option><option value="bearer">Bearer token</option><option value="basic">Basic authentication</option></select></label>
            {#if request.auth.type === 'bearer'}<label>Bearer token<input id="auth-bearer-token" type="password" autocomplete="off" bind:value={request.auth.token}/></label>{/if}
            {#if request.auth.type === 'basic'}
              <label>Username<input id="auth-username" bind:value={request.auth.username} autocomplete="off"/></label>
              <label>Password<input type="password" autocomplete="off" bind:value={request.auth.password}/></label>
            {/if}
          </div>
        {/if}
      </details>
      <label class="check"><input type="checkbox" bind:checked={request.follow}/> Follow redirects on the same origin</label>
      <label class="check"><input type="checkbox" bind:checked={request.waitForBody}/> Wait for the complete response</label>
      <p class="help">Enable this for endpoints that start streaming before they finish waking up. The response is streamed and only bounded previews or assertion data are kept.</p>
      <details open={!!wakeCheck} bind:this={timingDetails}>
        <summary>{wakeCheck ? 'Timeout and cold-start retries' : 'Timeout, retries and assertions'}</summary>
        <div class="fields">
          {@render requestTimingField('timeout')}
          {#if !wakeCheck}<label>Expected statuses<input id="request-expected" bind:value={request.expected} placeholder="200-299, 404"/></label>{/if}
          {@render requestTimingField('retries')}
          {@render requestTimingField('delay')}
        </div>
        <small>For slow direct requests, try 150000 ms (150 seconds). The timeout covers redirects and any response body the job reads.{#if proxy.trim()} The proxy relay has its own time and response size limits.{/if}</small>
        <label class="check"><input type="checkbox" bind:checked={request.exponential}/> Exponential backoff</label>
        <label class="check"><input type="checkbox" bind:checked={request.idempotency}/> Send Idempotency-Key</label>
        <label class="check"><input type="checkbox" bind:checked={request.preview}/> Store a redacted response preview for credential-free requests</label>
        {#if !wakeCheck && writeRequestMethod(request.method)}
          <label class="check"><input type="checkbox" bind:checked={request.retryWrites}/> Retry write requests on transient failures</label>
          <small>Off by default so a delayed or repeated write is never sent without consent.</small>
        {/if}
        {#if !wakeCheck && draftJob}<label class="check"><input bind:checked={replaceRules} type="checkbox"/> Replace assertions</label>{/if}
        {#if !wakeCheck && (!draftJob || replaceRules)}
          <label>Assertions (JSON)<textarea rows="3" bind:value={rules} placeholder={'[{"type":"equals","pointer":"/ok","value":true}]'}></textarea><small>Use contains with text, exists with pointer, or equals with pointer and value.</small></label>
        {/if}
      </details>
    {/if}
  </section>

  <section id="job-schedule" class="panel section editor-section" tabindex="-1">
    <h2>Schedule</h2>
    <div class="fields">
      <label>Schedule type<select bind:value={form.kind}><option value="interval">Fixed interval</option><option value="random">Random interval</option><option value="cron">Cron expression</option><option value="once">One-time run</option></select></label>
      <label>Timezone<input bind:value={form.zone} list="timezones" required/></label>
      <datalist id="timezones">{#each [...new Set(['Asia/Kolkata', 'UTC', ...Intl.supportedValuesOf('timeZone')])] as zone}<option value={zone}></option>{/each}</datalist>
      {#if form.kind === 'interval'}
        <label>Interval<input type="number" min={intervalFloor} max={Math.floor(maxScheduleIntervalMinutes / unit)} bind:value={form.interval} required/></label>
        <label>Unit<select bind:value={unit}><option value={1}>Minutes</option><option value={60}>Hours</option><option value={1440}>Days</option></select></label>
      {:else if form.kind === 'random'}
        <label>Minimum delay (minutes)<input type="number" min={minDelayFloor} max={maxScheduleIntervalMinutes} bind:value={form.minMinutes} required/></label>
        <label>Maximum delay (minutes)<input type="number" min={form.minMinutes} max={maxScheduleIntervalMinutes} bind:value={form.maxMinutes} required/></label>
      {:else if form.kind === 'cron'}
        <label class="wide">Cron expression<input class="mono" bind:value={form.cron} maxlength="120" required/><small>Minute, hour, day of month, month, day of week</small></label>
      {:else}
        <label class="wide">Run at ({form.zone})<input type="datetime-local" step="1" bind:value={form.once} required/></label>
      {/if}
      <label>Start ({form.zone})<input type="datetime-local" step="1" bind:value={form.start}/></label>
      <label>Expires ({form.zone})<input type="datetime-local" step="1" bind:value={form.end}/></label>
      <label>Missed executions<select bind:value={form.missed}><option value="skip">Skip missed runs</option><option value="latest">Run latest missed occurrence</option></select></label>
    </div>
    <div class="preview" aria-live="polite">
      <h3><CalendarClock size={17}/> Upcoming runs</h3>
      {#if !preview && !previewIssue}<p class="inline-progress"><LoaderCircle size={15} class="spin"/> Calculating schedule…</p>
      {:else if previewIssue}<p>{previewIssue}</p>
      {:else if preview}
        <p>{preview.description}</p>
        {#if preview.next.length}<ol>{#each preview.next as time}<li>{when(time, preview.zone)}</li>{/each}</ol>{/if}
        {#if preview.randomWindowClosed}<p>No random run fits before expiry. Extend the expiry or shorten the minimum delay.</p>
        {:else if preview.random}<p>CronCoil picks and saves the next delay after each scheduled run.</p>
        {:else if !preview.next.length}<p>No upcoming occurrences.</p>{/if}
        {#if previewing}<small class="inline-progress"><LoaderCircle size={14} class="spin"/> Updating preview…</small>{/if}
      {/if}
    </div>
  </section>

  <section id="job-monitoring" class="panel section editor-section" tabindex="-1">
    <h2>Monitoring</h2>
    <label class="check"><input type="checkbox" bind:checked={form.monitorEnabled}/> Open private incidents and track monitor thresholds</label>
    <p class="help">{monitorSourceLabel}</p>
    <div class="fields">
      <label>Failure threshold<input type="number" min="1" max="50" step="1" bind:value={form.monitorFailure} required disabled={!form.monitorEnabled}/></label>
      <label>Recovery threshold<input type="number" min="1" max="50" step="1" bind:value={form.monitorRecovery} required disabled={!form.monitorEnabled}/></label>
    </div>
    {#if form.monitorEnabled}
      <p class="help">Scheduled and manual runs both count toward these thresholds once the run finishes. Public status pages use their own component thresholds.</p>
    {/if}
  </section>

  <section id="job-notifications" class="panel section editor-section" tabindex="-1">
    <h2>Notifications</h2>
    <label>Notification policy<select bind:value={form.notificationMode}>
      <option value="default">Use default settings</option>
      <option value="custom">Customize for this job</option>
      <option value="off">Turn off for this job</option>
    </select></label>
    {#if form.notificationMode === 'default'}
      <p class="help">
        {#if defaults.notificationIds.length && defaults.events.length}
          Default destinations: {targets.filter(target => defaults.notificationIds.includes(target.id)).map(target => target.name).join(', ')}.
        {:else}
          Default delivery is off.
        {/if}
        <a href="/settings">Manage defaults in Settings</a>
      </p>
    {:else if form.notificationMode === 'custom'}
      <NotificationFields bind:policy={form.policy} {targets}/>
      <a class="help" href="/settings">Manage notification destinations</a>
    {/if}
  </section>
  <div class="form-actions"><a class="button" href={back}>Cancel</a><button class="primary" disabled={waiting || approvingHost}>{#if waiting}<LoaderCircle size={16} class="spin"/>{:else}<Save size={16}/>{/if} {waiting ? 'Saving…' : 'Save job'}</button></div>
</form>

<style>
  .timing-invalid { color: var(--negative); }
</style>
