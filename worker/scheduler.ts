import { DurableObject } from 'cloudflare:workers';
import { historyRanges, effectiveRetryWrites, type Analytics, type AnalyticsHistory, type DeliveryPage, type HistoryRange, type Job, type Notification, type RequestConfig } from '../src/model';
import { Auth, cookie, sameOrigin } from './auth';
import { decrypt, encrypt, hash, randomToken, verifyEncryptionKey } from './crypto';
import { nextSchedule, scheduleInfo } from './engine';
import type { Env } from './env';
import { notify } from './http';
import { Monitoring, objectId } from './monitoring';
import { publicSlug, StatusPages } from './status-pages';
import { boundedBody, destination } from './outbound';
import { Queue } from './queue';
import { DAY, Store, type JobRow } from './storage';
import { ApiError, integer, invalid, meetsMinimumInterval, object, readHostname, readJob, readNotificationPolicy, readRequest, readSchedule, readSettings, string } from './validation';

const BACKGROUND_HISTORY_READS_PER_DAY = 1_250_000;

function json(value: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } });
}
function notFound(): never { throw new ApiError(404, 'not_found', 'Item not found'); }
function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
async function body(req: Request, limit = 128 * 1024) {
  if (req.headers.get('content-type')?.split(';', 1)[0] !== 'application/json') invalid('Send an application/json request');
  const input = await boundedBody(req, limit);
  if (input.truncated) throw new ApiError(413, 'size_limit', 'Request is too large');
  try { return object(JSON.parse(input.text)); } catch { invalid('Invalid JSON object'); }
}
export class Scheduler extends DurableObject<Env> {
  private db: Store;
  private queue: Queue;
  private auth: Auth;
  private monitoring: Monitoring;
  private statusPages: StatusPages;
  private analyticsCache = new Map<string, { history: AnalyticsHistory; at: number }>();
  private historyRefreshAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Store(ctx.storage);
    this.monitoring = new Monitoring(this.db);
    this.statusPages = new StatusPages(this.db, this.monitoring);
    this.queue = new Queue(this.db, env, this.monitoring);
    this.auth = new Auth(this.db, env);
    ctx.blockConcurrencyWhile(async () => {
      const migrated = this.db.migrate();
      this.db.storage.transactionSync(() => this.statusPages.migrateLegacy(Date.now()));
      if (migrated) await this.queue.change(() => this.queue.reconcileIntervals(Date.now()));
    });
  }
  alarm() { return this.queue.alarm(); }
  async readiness() {
    this.db.one('SELECT 1 FROM jobs LIMIT 1');
    const stored = [
      ...this.db.rows<{ encrypted: string }>('SELECT encrypted FROM requests LIMIT 1'),
      ...this.db.rows<{ encrypted: string }>('SELECT encrypted FROM notifications LIMIT 1'),
    ];
    if (!stored.length) return verifyEncryptionKey(this.env.CRONCOIL_ENCRYPTION_KEY);
    try {
      for (const row of stored) {
        const value = await decrypt<unknown>(row.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  private historySnapshot(now: number, job: string | undefined, refresh: boolean, range: HistoryRange, activityOnly: boolean) {
    const key = [job ?? '', range, activityOnly].join(':');
    let entry = this.analyticsCache.get(key);
    const bucket = range === '24h' ? DAY / 24 : DAY;
    if (refresh || !entry || Math.floor(now / bucket) !== Math.floor(entry.at / bucket) ||
        now >= (activityOnly ? entry.at + 300_000 : Math.max(entry.at + 30_000, this.historyRefreshAt))) {
      const { history, reads } = this.db.analyticsHistory(now, job, range, this.db.settings().retention, !activityOnly);
      entry = { history, at: now };
      if (!this.analyticsCache.has(key) && this.analyticsCache.size >= 32) {
        this.analyticsCache.delete(this.analyticsCache.keys().next().value!);
      }
      this.analyticsCache.set(key, entry);
      // Share the automatic chart refresh budget across open dashboard views without writing counters.
      if (!activityOnly) this.historyRefreshAt = Math.max(this.historyRefreshAt, now + Math.ceil(reads * DAY / BACKGROUND_HISTORY_READS_PER_DAY));
    }
    return entry;
  }
  private historyRange(value: string | null): HistoryRange {
    if (!historyRanges.includes(value as HistoryRange)) invalid('Choose a 24h, 7d, or 30d range');
    return value as HistoryRange;
  }
  private view(job: JobRow, now: number, minInterval = job.enabled && !job.completed ? this.db.settings().minInterval : 0): Job {
    const config = this.db.config(job);
    return { ...config, id: job.id, enabled: !!job.enabled, revision: job.revision, next: job.next, last: job.last,
      monitor: this.monitoring.jobMonitor(job.id, config),
      failures: job.failures, scheduleDescription: scheduleInfo(config.schedule, now, 0).description,
      state: this.db.jobState(job, config.schedule, minInterval, now),
      queue: this.queue.status(job, now),
      request: { method: job.method as RequestConfig['method'], origin: job.origin, hasAuth: !!job.has_auth } };
  }
  private required(id: string) { return this.db.job(id) ?? notFound(); }
  private savedRequest(id: string) {
    return decrypt<RequestConfig>(this.db.encrypted(id) ?? notFound(), this.env.CRONCOIL_ENCRYPTION_KEY);
  }
  private async detail(id: string, now: number) {
    const job = this.view(this.required(id), now);
    const saved = await this.savedRequest(id);
    const { timeout, follow, expected, retries, delay, exponential, idempotency, preview, wake, } = saved;
    return { ...job, request: { ...job.request, timeout, follow, expected, retries, delay, exponential, idempotency, preview,
      retryWrites: effectiveRetryWrites(saved), proxy: saved.proxy,
      wakeCheck: wake ? (wake.readyText === null ? 'status' : 'text') : undefined } };
  }
  private capacity() {
    if (this.db.value('SELECT COUNT(*) AS value FROM jobs WHERE deleted = 0') >= this.db.settings().maxJobs) {
      throw new ApiError(409, 'job_limit', 'Maximum job count reached');
    }
  }
  private verifyDestinations(ids: string[]) {
    for (const id of ids) {
      if (!this.db.one('SELECT 1 FROM notifications WHERE id = ?', id)) invalid('A notification destination was removed');
    }
  }
  private async save(input: Record<string, unknown>, own: string, now: number, old?: JobRow) {
    const settings = this.db.settings();
    const previous = old && this.db.config(old);
    const config = readJob(input, old ? { ...settings, minInterval: 1 } : settings, now, previous?.schedule);
    if (input.monitor === undefined && previous?.monitor) config.monitor = previous.monitor;
    const previousMonitor = old && previous ? this.monitoring.jobMonitor(old.id, previous) : undefined;
    const scheduleChanged = !previous || JSON.stringify(config.schedule) !== JSON.stringify(previous.schedule);
    if (old && input.revision !== old.revision) conflict('Job changed. Reload before saving.');
    const currentPayload = old && this.db.encrypted(old.id);
    const saved = input.request !== undefined && currentPayload
      ? await decrypt<RequestConfig>(currentPayload, this.env.CRONCOIL_ENCRYPTION_KEY) : undefined;
    const request = input.request !== undefined ? readRequest(input.request, saved, settings.allowlist, own) : undefined;
    if (request?.proxy && (!this.env.CRONCOIL_PROXY_RELAY_URL || !this.env.CRONCOIL_PROXY_RELAY_TOKEN)) {
      invalid('Configure the HTTP proxy relay on this Worker before using a proxy');
    }
    if (!request && !old) invalid('Enter a request configuration');
    const requestChanged = request !== undefined && JSON.stringify(request) !== JSON.stringify(saved);
    const payload = requestChanged ? await encrypt(request, this.env.CRONCOIL_ENCRYPTION_KEY) : undefined;
    const id = old?.id ?? crypto.randomUUID();
    await this.queue.change(() => {
      this.verifyDestinations(config.notificationIds);
      if (request) {
        try { destination(request.url, this.db.settings().allowlist, own); }
        catch { invalid('The destination is no longer approved'); }
        if (request.proxy) {
          try { destination(this.env.CRONCOIL_PROXY_RELAY_URL!, this.db.settings().allowlist, own); }
          catch { invalid('Approve the HTTP proxy relay HTTPS hostname in Settings'); }
        }
      }
      const current = old ? this.required(id) : undefined;
      if (current && current.revision !== old?.revision) conflict('Job changed. Reload before saving.');
      const enabledChanged = !!current?.enabled !== config.enabled;
      const permitted = meetsMinimumInterval(config.schedule, this.db.settings().minInterval, now);
      if (!permitted && (scheduleChanged || config.enabled && enabledChanged)) {
        invalid('Update the interval to meet the installation minimum');
      }
      const executionChanged = scheduleChanged || enabledChanged || requestChanged || config.missed !== previous?.missed;
      const once = config.schedule.kind.type === 'once';
      if (old && executionChanged && once && config.enabled && !scheduleChanged && current && this.db.one(
        "SELECT 1 FROM runs WHERE job_id = ? AND source = 'scheduled' AND finished IS NULL", id)) {
        conflict('Reschedule the one-time run or pause it before changing execution settings');
      }
      const completed = scheduleChanged ? 0 : current?.completed ?? 0;
      const next = !config.enabled || completed || !permitted ? null :
        current && !scheduleChanged && !enabledChanged
          ? current.next ?? (executionChanged && config.schedule.kind.type === 'random' ? nextSchedule(config.schedule, now) : null)
          : nextSchedule(config.schedule, now);
      if (config.enabled && next === null && (scheduleChanged || (old && enabledChanged))) {
        conflict('Update the schedule before enabling this job');
      }
      if (old) {
        if (executionChanged) this.queue.cancelUnstarted(id, now);
        this.db.write(`UPDATE jobs SET name = ?, config = ?, method = ?, origin = ?, has_auth = ?,
          revision = revision + 1, execution_revision = execution_revision + ?, enabled = ?, next = ?, completed = ?,
          pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END WHERE id = ?`,
          config.name, JSON.stringify(config), request?.method ?? old.method,
          request ? new URL(request.url).origin : old.origin, request ? Number(request.auth.type !== 'none') : old.has_auth,
          Number(executionChanged), Number(config.enabled), next, completed,
          executionChanged || !config.enabled ? 1 : 0, id);
        if (previousMonitor?.enabled && !this.monitoring.jobMonitor(id, config).enabled) this.monitoring.closeIncident(id, now);
      } else {
        this.capacity();
        this.db.write('INSERT INTO jobs (id, name, config, method, origin, has_auth, revision, enabled, next) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
          id, config.name, JSON.stringify(config), request!.method, new URL(request!.url).origin,
          Number(request!.auth.type !== 'none'), Number(config.enabled), next);
      }
      if (executionChanged) this.statusPages.invalidateHistory();
      if (payload) this.db.write('INSERT INTO requests VALUES (?, ?) ON CONFLICT(job_id) DO UPDATE SET encrypted = excluded.encrypted', id, payload);
      if (this.db.get('hostname', '') !== own) this.db.set('hostname', own);
    });
    return this.view(this.required(id), now);
  }
  private async jobAction(id: string, action: string, now: number) {
    await this.queue.change(() => {
      const old = this.required(id);
      if (action === 'duplicate') {
        this.capacity();
        const config = { ...this.db.config(old), enabled: false, name: old.name.slice(0, 93) + ' (copy)' };
        id = crypto.randomUUID();
        this.db.write('INSERT INTO jobs (id, name, config, method, origin, has_auth, revision, enabled) VALUES (?, ?, ?, ?, ?, ?, 1, 0)',
          id, config.name, JSON.stringify(config), old.method, old.origin, old.has_auth);
        this.db.write('INSERT INTO requests VALUES (?, ?)', id, this.db.encrypted(old.id)!);
      } else if (action === 'delete') {
        this.queue.cancelUnstarted(id, now);
        if (this.monitoring.hasOpenIncident(id)) this.monitoring.closeIncident(id, now);
        this.db.write('DELETE FROM job_monitors WHERE job_id = ?', id);
        this.db.write('UPDATE jobs SET deleted = 1, enabled = 0, next = NULL, pending_failure_id = NULL, revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?', id);
        this.db.write('DELETE FROM requests WHERE job_id = ?', id);
        this.db.invalidateCleanup();
        this.statusPages.invalidateHistory();
      } else {
        const config = this.db.config(old);
        config.enabled = action === 'resume';
        if (!config.enabled && !old.enabled) return;
        if (config.enabled && old.enabled && (old.next !== null || this.db.one(
          "SELECT 1 FROM runs WHERE job_id = ? AND source = 'scheduled' AND finished IS NULL", id))) return;
        if (config.enabled && !meetsMinimumInterval(config.schedule, this.db.settings().minInterval, now)) {
          invalid('Update the interval to meet the installation minimum');
        }
        const next = config.enabled && !old.completed ? nextSchedule(config.schedule, now) : null;
        if (config.enabled && next === null) conflict('Update the schedule before enabling this job');
        this.queue.cancelUnstarted(id, now);
        this.db.write(`UPDATE jobs SET config = ?, enabled = ?, next = ?, pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END,
          revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?`,
          JSON.stringify(config), Number(config.enabled), next, config.enabled ? 0 : 1, id);
        this.statusPages.invalidateHistory();
      }
    });
    return action === 'delete' ? json({ ok: true }) : json(this.view(this.required(id), now), action === 'duplicate' ? 201 : 200);
  }
  private monitoredJobs() {
    return this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0')
      .filter(row => this.monitoring.jobMonitor(row.id, this.db.config(row)).enabled).length;
  }
  private async notifications(req: Request, id: string | undefined, now: number, own: string) {
    if (req.method === 'GET' && !id) {
      const retention = this.db.settings().retention;
      const page = this.db.notificationDeliveries(now, retention, undefined, 15);
      return json({
        defaults: this.db.notificationDefaults(),
        targets: this.db.rows('SELECT id, name, type, topic_id AS topicId FROM notifications ORDER BY name'),
        // Backward-compatible recent deliveries plus additive pagination cursor (R04).
        deliveries: page.deliveries,
        deliveryNext: page.next,
      });
    }
    if (id === 'defaults') {
      if (req.method !== 'PUT') notFound();
      const defaults = readNotificationPolicy(await body(req));
      await this.queue.change(() => {
        this.verifyDestinations(defaults.notificationIds);
        this.db.set('notificationDefaults', defaults);
      });
      return json(defaults);
    }
    if (req.method === 'DELETE' && id) {
      await this.queue.change(() => {
        this.db.write('DELETE FROM notifications WHERE id = ?', id);
        this.db.write("UPDATE deliveries SET finished = ?, error = 'Notification removed' WHERE target = ? AND finished IS NULL AND lease IS NULL", now, id);
        this.db.invalidateCleanup(now);
        const defaults = this.db.notificationDefaults();
        if (defaults.notificationIds.includes(id)) {
          defaults.notificationIds = defaults.notificationIds.filter(target => target !== id);
          this.db.set('notificationDefaults', defaults);
        }
        for (const job of this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0')) {
          const config = this.db.config(job);
          if (!config.notificationIds.includes(id)) continue;
          config.notificationIds = config.notificationIds.filter(target => target !== id);
          this.db.write('UPDATE jobs SET config = ? WHERE id = ?', JSON.stringify(config), job.id);
        }
        for (const heartbeat of this.db.rows<{ id: string; notification_policy: string }>(
          'SELECT id, notification_policy FROM heartbeats WHERE notification_policy IS NOT NULL')) {
          try {
            const policy = JSON.parse(heartbeat.notification_policy) as { mode?: string; notificationIds?: unknown };
            if (policy.mode !== 'custom' || !Array.isArray(policy.notificationIds) ||
                !policy.notificationIds.includes(id)) continue;
            // Preserve explicit custom intent even when the last destination is removed (M01).
            this.db.write('UPDATE heartbeats SET notification_policy = ?, revision = revision + 1 WHERE id = ?',
              JSON.stringify({ ...policy, notificationIds: policy.notificationIds.filter(target => target !== id) }), heartbeat.id);
          } catch { /* Malformed legacy policy remains readable and editable. */ }
        }
      });
      return json({ ok: true });
    }
    if ((id && req.method !== 'PUT') || (!id && req.method !== 'POST')) notFound();
    const input = await body(req);
    const old = id ? this.db.one<{ encrypted: string }>('SELECT encrypted FROM notifications WHERE id = ?', id) ?? notFound() : undefined;
    const current = old ? await decrypt<Notification>(old.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY) : undefined;
    const type = current?.type ?? input.type;
    if (type !== 'discord' && type !== 'telegram' && type !== 'webhook') invalid('Select a notification type');
    if (current && input.type !== undefined && input.type !== type) invalid('Create a new destination to change the provider');
    const config: Notification = { id: id ?? crypto.randomUUID(), name: string(input.name ?? current?.name, 'Name', 100, 1), type };
    if (type === 'telegram') {
      config.token = string(input.token ?? current?.token, 'Bot token', 160, 1);
      if (!/^\d+:[\w-]+$/.test(config.token)) invalid('Enter a valid Telegram Bot token');
      config.chat = string(input.chat ?? current?.chat, 'Chat ID', 128, 1);
      const topic = 'topicId' in input ? input.topicId : current?.topicId;
      config.topicId = topic == null ? null : integer(topic, 'Topic ID', 1, Number.MAX_SAFE_INTEGER);
    } else {
      config.url = string(input.url ?? current?.url, 'Webhook URL', 2048, 1);
    }
    const url = type === 'telegram' ? 'https://api.telegram.org' : config.url!;
    let address: URL;
    try { address = new URL(url); } catch { invalid('Enter a valid HTTPS webhook URL'); }
    if (address.protocol !== 'https:' || address.port || address.username || address.password || address.hash) {
      invalid('Use an HTTPS webhook URL without a custom port, credentials or fragment');
    }
    const payload = await encrypt(config, this.env.CRONCOIL_ENCRYPTION_KEY);
    await this.queue.change(() => {
      try { destination(address, this.db.settings().allowlist, own); } catch { invalid('Use an approved public notification hostname'); }
      if (old) {
        const saved = this.db.write('UPDATE notifications SET name = ?, encrypted = ?, topic_id = ?, revision = revision + 1 WHERE id = ? AND encrypted = ?',
          config.name, payload, config.topicId ?? null, config.id, old.encrypted);
        if (!saved) conflict('Notification changed. Reload before saving.');
      } else {
        if (this.db.value('SELECT COUNT(*) AS value FROM notifications') >= 20) invalid('Remove a notification destination first');
        this.db.write('INSERT INTO notifications (id, name, type, encrypted, topic_id) VALUES (?, ?, ?, ?, ?)',
          config.id, config.name, type, payload, config.topicId ?? null);
      }
    });
    return json({ id: config.id, name: config.name, type, topicId: config.topicId ?? null }, id ? 200 : 201);
  }
  async fetch(req: Request): Promise<Response> {
    try { return await this.route(req); }
    catch (error) {
      this.db.invalidateCleanup();
      if (error instanceof ApiError) return json({ code: error.code, message: error.message }, error.status);
      const message = error instanceof Error ? error.message : '';
      if (/quota|exceed|storage limit|database.*full|overloaded/i.test(message)) {
        return json({ code: 'platform_limit', message: 'Cloudflare quota or storage is temporarily unavailable' }, 503);
      }
      // Exceptions in request handling may include sensitive request data.
      return json({ code: 'internal', message: 'CronCoil could not complete this operation' }, 500);
    }
  }
  private async route(req: Request) {
    const url = new URL(req.url);
    const now = Date.now();
    const method = req.method;
    const statusRoute = /^\/status\/([^/]+)$/.exec(url.pathname);
    if (statusRoute && publicSlug.test(statusRoute[1]) && (method === 'GET' || method === 'HEAD')) {
      if (method === 'HEAD') {
        if (!this.statusPages.isPublished(statusRoute[1])) notFound();
        return new Response(null);
      }
      const slug = statusRoute[1];
      const page = this.statusPages.publicView(slug, now) ?? notFound();
      return json(page, 200, { 'x-croncoil-status-cache': 'ready' });
    }
    const pingRoute = /^\/api\/v1\/heartbeat\/([^/]+)$/.exec(url.pathname);
    if (pingRoute && objectId.test(pingRoute[1]) && method === 'POST') {
      const slot = await this.monitoring.guard(
        req.headers.get('x-croncoil-client') ?? req.headers.get('cf-connecting-ip'), now);
      const digest = await this.monitoring.pingDigest(req);
      // Invalid or unknown credentials keep their rate-limit reservation; valid ignored pings release it.
      const accepted = this.monitoring.canPing(pingRoute[1], digest, Date.now());
      this.monitoring.release(slot);
      if (accepted) await this.queue.change(() => this.monitoring.ping(pingRoute[1], digest, Date.now()));
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    const route = url.pathname.split('/').slice(3);
    const [resource, id, action] = route;
    const mutation = !['GET', 'HEAD'].includes(method);
    if (mutation) sameOrigin(req);
    if (resource === 'login' && !id && method === 'POST') {
      const result = await this.auth.login(await body(req, 1024), req.headers.get('x-croncoil-client'));
      return json({ csrf: result.csrf, expires: result.expires }, 200, { 'set-cookie': result.cookie });
    }
    const session = await this.auth.session(req, mutation);
    if (route.length > 3) notFound();
    if (resource === 'monitoring' && !id && method === 'GET') return json(this.monitoring.state(now));
    if (resource === 'monitoring' && id === 'incidents' && !action && method === 'GET') {
      const state = url.searchParams.get('state') ?? 'open';
      if (state !== 'open' && state !== 'resolved') invalid('Choose an incident state');
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 50 : integer(Number(rawLimit), 'Limit', 1, 200);
      return json(this.monitoring.incidentPage(url.searchParams.get('cursor') ?? undefined, state, limit, now));
    }
    if (resource === 'status-pages') {
      if (!id && method === 'GET') return json(this.statusPages.list(now));
      if (!id && method === 'POST' || id && !action && method === 'PUT') {
        const input = await body(req);
        const { pageId, slugs } = this.db.storage.transactionSync(() => this.statusPages.save(input, now, id));
        return json(this.statusPages.detail(pageId, now), id ? 200 : 201, { 'x-croncoil-purge-status': slugs.join(',') });
      }
      if (id && !action && method === 'GET') return json(this.statusPages.detail(id, now));
      if (id && action === 'incidents' && method === 'GET') {
        return json(this.statusPages.incidentPage(id, url.searchParams.get('cursor') ?? undefined, 50,
          url.searchParams.get('archived') === '1'));
      }
      if (id && !action && method === 'DELETE') {
        const slug = this.db.storage.transactionSync(() => this.statusPages.remove(id));
        return json({ ok: true }, 200, { 'x-croncoil-purge-status': slug });
      }
      if (id && action === 'incidents' && (method === 'POST' || method === 'PUT')) {
        const input = await body(req);
        const slug = this.db.storage.transactionSync(() => this.statusPages.saveIncident(id, input, now, method === 'PUT'));
        return json(this.statusPages.detail(id, now), method === 'POST' ? 201 : 200, { 'x-croncoil-purge-status': slug });
      }
      notFound();
    }
    if (resource === 'incidents') {
      if (!id && method === 'GET') {
        const state = url.searchParams.get('state') ?? 'open';
        if (state !== 'open' && state !== 'resolved') invalid('Choose an incident state');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 50 : integer(Number(rawLimit), 'Limit', 1, 200);
        return json(this.monitoring.incidentPage(url.searchParams.get('cursor') ?? undefined, state, limit, now));
      }
      if (id && action === 'acknowledge' && method === 'POST') {
        return json(this.db.storage.transactionSync(() => this.monitoring.acknowledge(id, now)));
      }
    }
    if (resource === 'maintenance') {
      if (!id && method === 'POST') {
        const input = await body(req);
        return json(await this.queue.change(() => this.monitoring.scheduleMaintenance(input, now)), 201);
      }
      if (id && !action && method === 'DELETE') {
        await this.queue.change(() => this.monitoring.cancelMaintenance(id, now));
        return json({ ok: true });
      }
      notFound();
    }
    if (resource === 'heartbeats') {
      if (!id && method === 'GET') return json(this.monitoring.heartbeats());
      if (id && !action && method === 'GET') return json(this.monitoring.heartbeatDetails(id));
      if (id && !action && method === 'PUT') {
        const input = await body(req);
        return json(await this.queue.change(() => this.monitoring.editHeartbeat(id, input, now)));
      }
      if (id && (action === 'pause' || action === 'resume') && method === 'POST') {
        return json(await this.queue.change(() => this.monitoring.pauseHeartbeat(id, action === 'pause', now)));
      }
      if (!id && method === 'POST') {
        const input = await body(req);
        const token = randomToken();
        const digest = await hash(token);
        const monitor = await this.queue.change(() => this.monitoring.createHeartbeat(input, digest, Date.now(), url.hostname));
        return json({ monitor, token }, 201);
      }
      if (id && action === 'rotate' && method === 'POST') {
        const token = randomToken();
        const digest = await hash(token);
        await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'rotate', digest, Date.now()));
        return json({ token });
      }
      if (id && ((!action && method === 'DELETE') || (action === 'revoke' && method === 'POST'))) {
        return json(await this.queue.change(() => this.monitoring.changeHeartbeat(id, method === 'DELETE' ? 'delete' : 'revoke', null, now)));
      }
      notFound();
    }
    if (resource === 'session' && !id && method === 'GET') {
      await this.queue.change(() => this.db.cleanup(now, this.db.settings().retention));
      return json({ csrf: session.csrf, expires: session.expires });
    }
    if (resource === 'session' && !id && method === 'HEAD') {
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    if (resource === 'session' && !id && method === 'DELETE') {
      this.db.write('DELETE FROM sessions WHERE digest = ?', session.digest);
      return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
    }
    if (resource === 'sessions' && !id && method === 'DELETE') {
      this.db.write('DELETE FROM sessions');
      return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
    }
    if (resource === 'preview' && !id && method === 'POST') {
      const input = await body(req);
      const job = typeof input.job === 'string' ? this.db.job(input.job) : undefined;
      const previous = job ? this.db.config(job).schedule : undefined;
      const schedule = readSchedule(input, now, this.db.settings().minInterval, previous);
      const info = scheduleInfo(schedule, now, 5);
      if (schedule.kind.type === 'random' && job?.next != null && JSON.stringify(schedule) === JSON.stringify(previous)) {
        info.next = [job.next];
      }
      return json(schedule.kind.type === 'interval' ? { ...info, anchor: schedule.kind.anchor } : info);
    }
    if (resource === 'settings' && id === 'approved-hosts' && !action && method === 'POST') {
      const host = readHostname((await body(req, 1024)).host);
      if (host === url.hostname) invalid('Choose a destination outside this CronCoil installation');
      const settings = this.db.storage.transactionSync(() => {
        const current = this.db.settings();
        if (current.allowlist.includes(host)) return current;
        if (current.allowlist.length >= 100) invalid('Remove an approved host in Settings before adding another');
        const updated = { ...current, allowlist: [...current.allowlist, host], revision: (current.revision ?? 0) + 1 };
        this.db.set('preferences', updated);
        return updated;
      });
      return json(settings);
    }
    if (resource === 'settings' && !id) {
      if (method === 'GET') return json(this.db.settings());
      if (method === 'PUT') {
        const input = await body(req);
        const { settings, retentionChanged } = await this.queue.change(() => {
          const previous = this.db.settings();
          if ('revision' in input && input.revision !== undefined) {
            if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) {
              invalid('Invalid settings revision');
            }
            if (input.revision !== previous.revision) conflict('Settings changed. Reload before saving.');
          }
          const parsed = readSettings(input, previous.saveWriteMode);
          const settings = { ...parsed, revision: (previous.revision ?? 0) + 1 };
          const retentionChanged = previous.retention !== settings.retention;
          if (retentionChanged) this.db.set('cleanupAt', 0);
          this.db.set('preferences', settings);
          if (previous.minInterval !== settings.minInterval) this.queue.reconcileIntervals(Date.now());
          this.db.cleanup(now, settings.retention);
          return { settings, retentionChanged };
        });
        if (retentionChanged) {
          this.analyticsCache.clear();
          this.historyRefreshAt = 0;
          this.statusPages.invalidateHistory();
        }
        return json(settings);
      }
    }
    if (resource === 'logs' && !id && method === 'GET') {
      const retention = this.db.settings().retention;
      this.db.storage.transactionSync(() => this.db.cleanup(now, retention, 'logs'));
      return json(this.db.logs(url.searchParams, now, retention));
    }
    if (resource === 'analytics' && !id && method === 'GET') {
      const job = url.searchParams.get('job') || undefined;
      const range = url.searchParams.get('range');
      const activityOnly = url.searchParams.get('activity') === '1';
      const refresh = url.searchParams.get('refresh') === 'fresh';
      const retention = this.db.settings().retention;
      if (range !== null) {
        const selected = this.historyRange(range);
        const snapshot = activityOnly ? this.historySnapshot(now, job, refresh, selected, true) :
          { history: this.db.analyticsHistory(now, job, selected, retention).history, at: now };
        return json({ ...snapshot.history, at: snapshot.at });
      }
      if (url.searchParams.get('dashboard') === '1') {
        const { history, at } = this.historySnapshot(now, job, refresh, '7d', activityOnly);
        const stats = { ...this.db.analyticsCurrent(job, true, now, retention), ...history, historyAt: at,
          ...(job ? {} : { queue: this.queue.summary(now),
            monitoring: { ...this.monitoring.summary(now), monitoredJobs: this.monitoredJobs() } }) } satisfies Analytics;
        return json(url.searchParams.get('settings') === '1' ? { ...stats, settings: this.db.settings() } : stats);
      }
      return json({ ...this.db.analytics(now, job, retention), ...(job ? {} : { queue: this.queue.summary(now) }) });
    }
    if (resource === 'notifications') {
      if (id === 'targets' && !action && method === 'GET') {
        return json({
          defaults: this.db.notificationDefaults(),
          targets: this.db.rows('SELECT id, name, type, topic_id AS topicId FROM notifications ORDER BY name'),
        });
      }
      if (id === 'deliveries' && !action && method === 'GET') {
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 25 : integer(Number(rawLimit), 'Limit', 1, 100);
        return json(this.db.notificationDeliveries(now, this.db.settings().retention,
          url.searchParams.get('cursor') ?? undefined, limit));
      }
      if (!action) return this.notifications(req, id, now, url.hostname);
      if (id && action === 'test' && method === 'POST') {
        const target = this.db.one<{ encrypted: string }>('SELECT encrypted FROM notifications WHERE id = ?', id) ?? notFound();
        const config = await decrypt<Notification>(target.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
        const result = await notify(config, 'CronCoil test notification', this.db.settings().allowlist, url.hostname);
        if (result.error) throw new ApiError(422, 'notification_test_failed', result.error);
        return json({ ok: true });
      }
      notFound();
    }
    if (resource !== 'jobs') notFound();
    if (!id && method === 'GET') {
      const { minInterval } = this.db.settings();
      return json(this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0 ORDER BY name').map(row => this.view(row, now, minInterval)));
    }
    if (!id && method === 'POST') return json(await this.save(await body(req), url.hostname, now), 201);
    if (!id) notFound();
    if (action === 'runs' && method === 'GET') {
      // Authorized retained-history lookup also covers soft-deleted jobs until retention removes their runs (D04).
      if (!this.db.anyJob(id)) notFound();
      const since = now - this.db.settings().retention * DAY;
      const run = url.searchParams.get('run');
      if (run) return json(this.db.runEvidence(id, run, since) ?? notFound());
      const trend = url.searchParams.get('trend');
      if (trend !== null) return json(this.db.timingTrend(id, now, this.historyRange(trend), this.db.settings().retention));
      if (url.searchParams.get('timings') === '1') return json(this.db.timings(id, since));
      return json(this.db.runHistory(id, since, url.searchParams));
    }
    if (!action && method === 'GET') return json(await this.detail(id, now));
    if (!action && method === 'PUT') return json(await this.save(await body(req), url.hostname, now, this.required(id)));
    if (!action && method === 'DELETE') return this.jobAction(id, 'delete', now);
    if (method === 'POST' && action === 'ready-text') {
      const readyText = (await this.savedRequest(id)).wake?.readyText ?? notFound();
      return json({ readyText });
    }
    if (method === 'POST' && action && ['pause', 'resume', 'duplicate'].includes(action)) return this.jobAction(id, action, now);
    if (method === 'POST' && action === 'run') {
      const run = await this.queue.change(() => {
        const job = this.required(id);
        if (this.db.one('SELECT 1 FROM runs WHERE job_id = ? AND finished IS NULL', id)) conflict('A run is already outstanding');
        if (this.db.value(`SELECT COUNT(*) AS value FROM (
          SELECT 1 FROM runs WHERE source = 'manual' AND scheduled > ? LIMIT 10
        )`, now - 60000) >= 10) {
          throw new ApiError(429, 'rate_limit', 'Manual run limit reached. Try again shortly.');
        }
        return this.queue.enqueue(job, 'manual', now, now);
      });
      return json({ id: run, queue: this.queue.status(this.required(id), Date.now()) }, 202);
    }
    notFound();
  }
}
