import { DurableObject } from 'cloudflare:workers';
import { historyRanges, effectiveRetryWrites, type Analytics, type AnalyticsHistory, type DeliveryPage, type HistoryRange, type Job, type Notification, type ReadinessReport, type RequestConfig } from '../src/model';
import { Auth, cookie, sameOrigin } from './auth';
import { decrypt, encrypt, hash, randomToken, validToken, verifyEncryptionKey } from './crypto';
import { nextSchedule, scheduleInfo } from './engine';
import type { Env } from './env';
import { executeHttp, notify } from './http';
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
class MethodError extends ApiError {
  constructor(readonly allow: string) { super(405, 'method_not_allowed', 'Method not allowed'); }
}
function methodNotAllowed(allow: string): never { throw new MethodError(allow); }
/** Empty-body response that keeps a JSON GET's status-relevant headers (HEAD). */
function empty(status = 200, headers?: Record<string, string>) {
  const type = Response.json(null).headers.get('content-type') ?? 'application/json';
  return new Response(null, { status, headers: { 'content-type': type, 'cache-control': 'no-store', ...headers } });
}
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
  // Fixed-size per-minute allowance shared by job and notification test requests (no rows written).
  private testRequests = { minute: -1, count: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Store(ctx.storage);
    this.monitoring = new Monitoring(this.db);
    this.statusPages = new StatusPages(this.db, this.monitoring);
    this.queue = new Queue(this.db, env, this.monitoring);
    this.auth = new Auth(this.db, env);
    ctx.blockConcurrencyWhile(async () => {
      this.db.migrate();
      this.db.storage.transactionSync(() => this.statusPages.migrateLegacy(Date.now()));
      // Re-arm only schedules that an older interval check may have blocked. A next slot can be
      // legitimately null while a run is outstanding, so require no unfinished run. This keeps a
      // normal boot from touching the alarm at all (no unnecessary writes).
      const blocked = this.db.one(`SELECT 1 FROM jobs j WHERE j.enabled = 1 AND j.deleted = 0
        AND j.completed = 0 AND j.next IS NULL
        AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id AND r.finished IS NULL) LIMIT 1`);
      if (blocked) {
        try {
          await this.queue.change(() => this.queue.reconcileIntervals(Date.now()));
        } catch {
          // A malformed legacy job row must not keep the Durable Object from starting (R1);
          // the transaction rolled back, and the next boot retries after quarantine.
        }
      }
    });
  }
  alarm() { return this.queue.alarm(); }
  async readinessReport(now = Date.now()): Promise<ReadinessReport> {
    let storageOk = false;
    let schemaVersion = 0;
    try {
      this.db.one('SELECT 1 FROM jobs LIMIT 1');
      schemaVersion = this.db.one<{ version: number }>('SELECT MAX(version) AS version FROM migrations')?.version ?? 0;
      storageOk = true;
    } catch { /* Handled via storageOk: false */ }
    const encryptionKeyValid = await verifyEncryptionKey(this.env.CRONCOIL_ENCRYPTION_KEY);
    const reqRows = storageOk ? this.db.rows<{ encrypted: string }>('SELECT encrypted FROM requests LIMIT 5') : [];
    const notifRows = storageOk ? this.db.rows<{ encrypted: string }>('SELECT encrypted FROM notifications LIMIT 5') : [];
    let encryptedRequestsChecked = 0;
    let encryptedNotificationsChecked = 0;
    let decryptOk = encryptionKeyValid;
    if (decryptOk) {
      try {
        for (const row of reqRows) {
          const value = await decrypt<unknown>(row.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
          if (!value || typeof value !== 'object' || Array.isArray(value)) { decryptOk = false; break; }
          encryptedRequestsChecked++;
        }
        if (decryptOk) {
          for (const row of notifRows) {
            const value = await decrypt<unknown>(row.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
            if (!value || typeof value !== 'object' || Array.isArray(value)) { decryptOk = false; break; }
            encryptedNotificationsChecked++;
          }
        }
      } catch { decryptOk = false; }
    }
    return {
      ready: storageOk && decryptOk,
      encryptionKeyValid,
      storageOk,
      schemaVersion,
      encryptedRequestsChecked,
      encryptedNotificationsChecked,
      jobsCount: storageOk ? this.db.value('SELECT COUNT(*) AS value FROM jobs WHERE deleted = 0') : 0,
      heartbeatsCount: storageOk ? this.db.value('SELECT COUNT(*) AS value FROM heartbeats') : 0,
      overdueHeartbeats: storageOk ? this.db.value("SELECT COUNT(*) AS value FROM heartbeats WHERE state = 'overdue'") : 0,
      pendingRuns: storageOk ? this.db.value('SELECT COUNT(*) AS value FROM runs WHERE finished IS NULL') : 0,
      pendingDeliveries: storageOk ? this.db.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NULL') : 0,
      checkedAt: now,
    };
  }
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
      ...(this.db.missedSchedule(job) ? { scheduleOutcome: 'missed' as const } : {}),
      queue: this.queue.status(job, now),
      hasTriggerToken: !!job.trigger_digest,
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
    const settings = this.db.settings();
    return { ...job, usage: this.db.jobUsage(id, now, settings.retention), request: { ...job.request, timeout, follow, expected, retries, delay, exponential, idempotency, preview,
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
        // A changed execution generation starts fresh streaks: pre-edit failures/successes
        // must not open or close an incident for the new endpoint or schedule.
        const reset = Number(executionChanged);
        this.db.write(`UPDATE jobs SET name = ?, config = ?, method = ?, origin = ?, has_auth = ?,
          revision = revision + 1, execution_revision = execution_revision + ?, enabled = ?, next = ?, completed = ?,
          failures = CASE WHEN ? = 1 THEN 0 ELSE failures END,
          successes = CASE WHEN ? = 1 THEN 0 ELSE successes END,
          last = CASE WHEN ? = 1 THEN NULL ELSE last END,
          pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END WHERE id = ?`,
          config.name, JSON.stringify(config), request?.method ?? old.method,
          request ? new URL(request.url).origin : old.origin, request ? Number(request.auth.type !== 'none') : old.has_auth,
          Number(executionChanged), Number(config.enabled), next, completed,
          reset, reset, reset, executionChanged || !config.enabled ? 1 : 0, id);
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
  /**
   * Cancel unstarted work that cannot belong to the next execution generation: scheduled
   * occurrences and runs stamped with an older revision. A manual run queued while paused
   * keeps the current revision and is re-stamped after the resume bump.
   */
  private cancelPreviousGeneration(id: string, now: number) {
    const cancelled = this.db.write(`UPDATE runs SET state = 'cancelled', finished = ?
      WHERE job_id = ? AND finished IS NULL AND id IN (SELECT run_id FROM pending WHERE lease IS NULL)
        AND (source = 'scheduled' OR revision <> (SELECT execution_revision FROM jobs WHERE id = ?))`, now, id, id);
    if (cancelled) this.db.invalidateCleanup();
    this.db.write('DELETE FROM pending WHERE run_id IN (SELECT id FROM runs WHERE job_id = ? AND finished IS NOT NULL)', id);
  }
  private applyJobAction(id: string, action: string, now: number): string {
    const old = this.required(id);
    if (action === 'duplicate') {
      this.capacity();
      const config = { ...this.db.config(old), enabled: false, name: old.name.slice(0, 93) + ' (copy)' };
      const copyId = crypto.randomUUID();
      this.db.write('INSERT INTO jobs (id, name, config, method, origin, has_auth, revision, enabled) VALUES (?, ?, ?, ?, ?, ?, 1, 0)',
        copyId, config.name, JSON.stringify(config), old.method, old.origin, old.has_auth);
      this.db.write('INSERT INTO requests VALUES (?, ?)', copyId, this.db.encrypted(old.id)!);
      return copyId;
    } else if (action === 'delete') {
      this.queue.cancelUnstarted(id, now);
      if (this.monitoring.hasOpenIncident(id)) this.monitoring.closeIncident(id, now);
      this.db.write('DELETE FROM job_monitors WHERE job_id = ?', id);
      this.db.write('UPDATE jobs SET deleted = 1, enabled = 0, next = NULL, pending_failure_id = NULL, trigger_digest = NULL, revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?', id);
      this.db.write('DELETE FROM requests WHERE job_id = ?', id);
      this.db.invalidateCleanup();
      this.statusPages.invalidateHistory();
    } else {
      const config = this.db.config(old);
      config.enabled = action === 'resume';
      if (!config.enabled && !old.enabled) return id;
      if (config.enabled && old.enabled && (old.next !== null || this.db.one(
        "SELECT 1 FROM runs WHERE job_id = ? AND source = 'scheduled' AND finished IS NULL", id))) return id;
      if (config.enabled && !meetsMinimumInterval(config.schedule, this.db.settings().minInterval, now)) {
        invalid('Update the interval to meet the installation minimum');
      }
      const next = config.enabled && !old.completed ? nextSchedule(config.schedule, now) : null;
      if (config.enabled && next === null) conflict('Update the schedule before enabling this job');
      if (action === 'resume') this.cancelPreviousGeneration(id, now);
      else this.queue.cancelUnstarted(id, now);
      // Pause keeps an open incident and any maintenance-pending failure; resume starts a
      // fresh streak generation without claiming recovery (only fresh evidence may recover).
      this.db.write(`UPDATE jobs SET config = ?, enabled = ?, next = ?,
        failures = 0, successes = 0, last = NULL,
        pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END,
        revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?`,
        JSON.stringify(config), Number(config.enabled), next, config.enabled ? 1 : 0, id);
      if (action === 'resume') {
        this.db.write(`UPDATE runs SET revision = (SELECT execution_revision FROM jobs WHERE id = ?)
          WHERE job_id = ? AND finished IS NULL AND source = 'manual'
            AND id IN (SELECT run_id FROM pending WHERE lease IS NULL) AND revision = ?`, id, id, old.execution_revision);
      }
      this.statusPages.invalidateHistory();
    }
    return id;
  }
  private async jobAction(id: string, action: string, now: number) {
    let targetId = id;
    await this.queue.change(() => { targetId = this.applyJobAction(id, action, now); });
    return action === 'delete' ? json({ ok: true }) : json(this.view(this.required(targetId), now), action === 'duplicate' ? 201 : 200);
  }
  private triggerRateLimit(now: number) {
    if (this.db.value(`SELECT COUNT(*) AS value FROM (
      SELECT 1 FROM runs WHERE source = 'manual' AND scheduled > ? LIMIT 10
    )`, now - 60000) >= 10) {
      throw new ApiError(429, 'rate_limit', 'Manual run limit reached. Try again shortly.');
    }
  }
  /**
   * Bound Test Request spending: a fixed-size in-memory per-minute allowance shared by job and
   * notification tests (no rows written), plus a read-only check of the daily attempt budget.
   */
  private testRequestBudget(now: number) {
    const minute = Math.floor(now / 60000);
    if (this.testRequests.minute !== minute) this.testRequests = { minute, count: 0 };
    if (this.testRequests.count >= 10) {
      throw new ApiError(429, 'rate_limit', 'Test request limit reached. Try again shortly.');
    }
    if (this.queue.budget(now).remaining === 0) {
      throw new ApiError(429, 'rate_limit', 'Daily attempt budget is exhausted. Test requests resume after the reset.');
    }
    this.testRequests.count++;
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
      if (req.method !== 'PUT') methodNotAllowed('PUT');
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
          // Rewrite only the destination list so unknown/future config keys survive a rollback.
          let raw: Record<string, unknown>;
          try { raw = JSON.parse(job.config) as Record<string, unknown>; } catch { continue; }
          if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.notificationIds) ||
              !raw.notificationIds.includes(id)) continue;
          raw.notificationIds = raw.notificationIds.filter(target => target !== id);
          // The config changed, so stale editors must see a revision conflict instead of a 400.
          this.db.write('UPDATE jobs SET config = ?, revision = revision + 1 WHERE id = ?', JSON.stringify(raw), job.id);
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
    if (!id) {
      if (req.method !== 'POST') methodNotAllowed('GET, POST');
    } else if (req.method !== 'PUT') {
      methodNotAllowed('PUT, DELETE');
    }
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
      if (error instanceof MethodError) return json({ code: error.code, message: error.message }, 405, { Allow: error.allow });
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
    if (statusRoute && publicSlug.test(statusRoute[1])) {
      if (method !== 'GET' && method !== 'HEAD') methodNotAllowed('GET, HEAD');
      if (method === 'HEAD') {
        // Cheap existence check only; never render the public view for HEAD.
        if (!this.statusPages.isPublished(statusRoute[1])) notFound();
        return empty(200, { 'x-croncoil-status-cache': 'ready' });
      }
      const slug = statusRoute[1];
      const page = this.statusPages.publicView(slug, now) ?? notFound();
      return json(page, 200, { 'x-croncoil-status-cache': 'ready' });
    }
    const pingRoute = /^\/api\/v1\/heartbeat\/([^/]+)(?:\/(start|success|fail))?$/.exec(url.pathname);
    if (pingRoute && objectId.test(pingRoute[1])) {
      if (method !== 'POST') methodNotAllowed('POST');
      // cf-connecting-ip is trusted only at the Cloudflare edge; the entrypoint copies it into x-croncoil-client.
      const slot = await this.monitoring.guard(
        req.headers.get('x-croncoil-client') ?? req.headers.get('cf-connecting-ip'), now);
      const digest = await this.monitoring.pingDigest(req);
      let reportStatus = pingRoute[2] ?? url.searchParams.get('status') ?? 'success';
      let reportMessage: string | undefined;
      if (!pingRoute[2] && req.headers.get('content-type')?.split(';', 1)[0] === 'application/json') {
        const parsed = await body(req, 2048);
        if ('status' in parsed) reportStatus = String(parsed.status);
        if (typeof parsed.message === 'string') reportMessage = parsed.message;
      }
      // Invalid or unknown credentials keep their rate-limit reservation; valid ignored pings release it.
      const accepted = this.monitoring.canPing(pingRoute[1], digest, Date.now(), reportStatus as 'start' | 'success' | 'fail');
      this.monitoring.release(slot);
      // Validate after merging path, query and JSON body: an invalid status must never reach the success path.
      if (!['start', 'success', 'fail'].includes(reportStatus)) invalid('Invalid heartbeat status');
      const status = reportStatus as 'start' | 'success' | 'fail';
      if (accepted) {
        await this.queue.change(() => this.monitoring.ping(pingRoute[1], digest, Date.now(),
          { status, message: reportMessage }));
      }
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }
    const triggerRoute = /^\/api\/v1\/trigger\/([^/]+)$/.exec(url.pathname);
    if (triggerRoute && objectId.test(triggerRoute[1])) {
      if (method !== 'POST') methodNotAllowed('POST');
      const bearer = req.headers.get('authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1]
        ?? req.headers.get('x-croncoil-trigger')
        ?? url.searchParams.get('token');
      if (!validToken(bearer)) throw new ApiError(401, 'trigger_credentials', 'Invalid trigger credentials');
      const digest = await hash(bearer);
      const run = await this.queue.change(() => {
        const current = this.db.job(triggerRoute[1]);
        if (!current?.trigger_digest || current.trigger_digest !== digest) {
          throw new ApiError(401, 'trigger_credentials', 'Invalid trigger credentials');
        }
        if (this.db.one('SELECT 1 FROM runs WHERE job_id = ? AND finished IS NULL', current.id)) {
          conflict('A run is already outstanding');
        }
        this.triggerRateLimit(Date.now());
        return this.queue.enqueue(current, 'manual', now, now);
      });
      return json({ id: run, queue: this.queue.status(this.required(triggerRoute[1]), Date.now()) }, 202);
    }
    const route = url.pathname.split('/').slice(3);
    const [resource, id, action] = route;
    const mutation = !['GET', 'HEAD'].includes(method);
    if (mutation) sameOrigin(req);
    if (resource === 'login' && !id) {
      if (method !== 'POST') methodNotAllowed('POST');
      const result = await this.auth.login(await body(req, 1024), req.headers.get('x-croncoil-client'));
      return json({ csrf: result.csrf, expires: result.expires }, 200, { 'set-cookie': result.cookie });
    }
    const session = await this.auth.session(req, mutation);
    if (route.length > 3) notFound();
    // HEAD is answered only from cheap existence/metadata checks. Documented HEAD routes:
    // /status/:slug, /api/v1/session, /api/v1/jobs, /api/v1/jobs/:id,
    // /api/v1/heartbeats, /api/v1/heartbeats/:id, /api/v1/settings and /api/v1/notifications/targets.
    // Any other known API route returns 405 for HEAD instead of running its GET computation.
    if (method === 'HEAD') return this.head(resource, id, action);
    if (resource === 'readiness' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
      return json(await this.readinessReport(now));
    }
    if (resource === 'usage' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
      const jobId = url.searchParams.get('job');
      const settings = this.db.settings();
      if (jobId) {
        if (!this.db.anyJob(jobId)) notFound();
        return json(this.db.jobUsage(jobId, now, settings.retention));
      }
      return json(this.db.schedulerUsage(now, settings, this.queue.summary(now).budget));
    }
    if (resource === 'export' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
      const settings = this.db.settings();
      const jobs = this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0 ORDER BY name').map(row => {
        const config = this.db.config(row);
        return { ...config, method: row.method, url: row.origin };
      });
      const heartbeats = this.monitoring.heartbeats().map(item => ({
        name: item.name, interval: item.interval, grace: item.grace,
        notificationMode: item.notificationMode ?? 'default',
        notificationIds: item.notificationIds ?? [],
        notificationEvents: item.notificationEvents ?? ['failure', 'recovery'],
      }));
      return json({
        version: 1,
        exportedAt: now,
        settings: {
          timezone: settings.timezone, allowlist: settings.allowlist, retention: settings.retention,
          minInterval: settings.minInterval, saveWriteMode: settings.saveWriteMode,
        },
        notificationDefaults: this.db.notificationDefaults(),
        jobs,
        heartbeats,
      });
    }
    if (resource === 'import' && !id) {
      if (method !== 'POST') methodNotAllowed('POST');
      const input = await body(req, 512 * 1024);
      const rawJobs = Array.isArray(input.jobs) ? input.jobs : [];
      const rawHeartbeats = Array.isArray(input.heartbeats) ? input.heartbeats : [];
      if (rawJobs.length > 100 || rawHeartbeats.length > 20) invalid('Import exceeds workspace limits');
      let importedJobs = 0;
      let skippedJobs = 0;
      let importedHeartbeats = 0;
      let skippedHeartbeats = 0;
      const errors: string[] = [];
      for (const item of rawJobs) {
        try {
          const entry = object(item);
          // A template without a request object cannot be restored faithfully: refuse it
          // instead of pointing the job at the origin root with default request settings.
          if (!entry.request || typeof entry.request !== 'object' || Array.isArray(entry.request)) {
            const name = typeof entry.name === 'string' && entry.name ? entry.name.slice(0, 100) : 'unnamed';
            skippedJobs++;
            errors.push(`Skipped job "${name}": request configuration is required; reconfigure the endpoint after import`);
            continue;
          }
          await this.save({ ...entry, enabled: false }, url.hostname, now);
          importedJobs++;
        } catch (err) {
          skippedJobs++;
          errors.push(err instanceof Error ? err.message : 'Skipped invalid job');
        }
      }
      for (const item of rawHeartbeats) {
        try {
          const entry = object(item);
          await this.queue.change(() => this.monitoring.createHeartbeat(entry, null, Date.now(), url.hostname));
          importedHeartbeats++;
        } catch (err) {
          skippedHeartbeats++;
          errors.push(err instanceof Error ? err.message : 'Skipped invalid heartbeat');
        }
      }
      return json({ importedJobs, skippedJobs, importedHeartbeats, skippedHeartbeats, errors: errors.slice(0, 20) });
    }
    if (resource === 'monitoring' && !id && !action) {
      if (method !== 'GET') methodNotAllowed('GET');
      return json(this.monitoring.state(now));
    }
    if (resource === 'monitoring' && id === 'incidents' && !action) {
      if (method !== 'GET') methodNotAllowed('GET');
      const state = url.searchParams.get('state') ?? 'open';
      if (state !== 'open' && state !== 'resolved') invalid('Choose an incident state');
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit === null ? 50 : integer(Number(rawLimit), 'Limit', 1, 200);
      return json(this.monitoring.incidentPage(url.searchParams.get('cursor') ?? undefined, state, limit, now));
    }
    if (resource === 'status-pages') {
      if (!id) {
        if (method === 'GET') return json(this.statusPages.list(now));
        if (method === 'POST') {
          const input = await body(req);
          const { pageId, slugs } = this.db.storage.transactionSync(() => this.statusPages.save(input, now, undefined));
          return json(this.statusPages.detail(pageId, now), 201, { 'x-croncoil-purge-status': slugs.join(',') });
        }
        methodNotAllowed('GET, POST');
      }
      if (!action) {
        if (method === 'GET') return json(this.statusPages.detail(id, now));
        if (method === 'PUT') {
          const input = await body(req);
          const { pageId, slugs } = this.db.storage.transactionSync(() => this.statusPages.save(input, now, id));
          return json(this.statusPages.detail(pageId, now), 200, { 'x-croncoil-purge-status': slugs.join(',') });
        }
        if (method === 'DELETE') {
          const slug = this.db.storage.transactionSync(() => this.statusPages.remove(id));
          return json({ ok: true }, 200, { 'x-croncoil-purge-status': slug });
        }
        methodNotAllowed('GET, PUT, DELETE');
      }
      if (action === 'incidents') {
        if (method === 'GET') {
          return json(this.statusPages.incidentPage(id, url.searchParams.get('cursor') ?? undefined, 50,
            url.searchParams.get('archived') === '1'));
        }
        if (method === 'POST' || method === 'PUT') {
          const input = await body(req);
          const slug = this.db.storage.transactionSync(() => this.statusPages.saveIncident(id, input, now, method === 'PUT'));
          return json(this.statusPages.detail(id, now), method === 'POST' ? 201 : 200, { 'x-croncoil-purge-status': slug });
        }
        methodNotAllowed('GET, POST, PUT');
      }
      notFound();
    }
    if (resource === 'incidents') {
      if (!id) {
        if (method !== 'GET') methodNotAllowed('GET');
        const state = url.searchParams.get('state') ?? 'open';
        if (state !== 'open' && state !== 'resolved') invalid('Choose an incident state');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 50 : integer(Number(rawLimit), 'Limit', 1, 200);
        return json(this.monitoring.incidentPage(url.searchParams.get('cursor') ?? undefined, state, limit, now));
      }
      if (action === 'acknowledge') {
        if (method !== 'POST') methodNotAllowed('POST');
        return json(this.db.storage.transactionSync(() => this.monitoring.acknowledge(id, now)));
      }
    }
    if (resource === 'maintenance') {
      if (!id) {
        if (method !== 'POST') methodNotAllowed('POST');
        const input = await body(req);
        return json(await this.queue.change(() => this.monitoring.scheduleMaintenance(input, now)), 201);
      }
      if (!action) {
        if (method !== 'DELETE') methodNotAllowed('DELETE');
        await this.queue.change(() => this.monitoring.cancelMaintenance(id, now));
        return json({ ok: true });
      }
      notFound();
    }
    if (resource === 'heartbeats') {
      if (!id) {
        if (method === 'GET') return json(this.monitoring.heartbeats());
        if (method === 'POST') {
          const input = await body(req);
          const token = randomToken();
          const digest = await hash(token);
          const monitor = await this.queue.change(() => this.monitoring.createHeartbeat(input, digest, Date.now(), url.hostname));
          return json({ monitor, token }, 201);
        }
        methodNotAllowed('GET, POST');
      }
      if (!action) {
        if (method === 'GET') return json(this.monitoring.heartbeatDetails(id));
        if (method === 'PUT') {
          const input = await body(req);
          return json(await this.queue.change(() => this.monitoring.editHeartbeat(id, input, now)));
        }
        if (method === 'DELETE') {
          return json(await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'delete', null, now)));
        }
        methodNotAllowed('GET, PUT, DELETE');
      }
      if (action === 'pause' || action === 'resume') {
        if (method !== 'POST') methodNotAllowed('POST');
        return json(await this.queue.change(() => this.monitoring.pauseHeartbeat(id, action === 'pause', now)));
      }
      if (action === 'rotate') {
        if (method !== 'POST') methodNotAllowed('POST');
        const token = randomToken();
        const digest = await hash(token);
        await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'rotate', digest, Date.now()));
        return json({ token });
      }
      if (action === 'revoke') {
        if (method !== 'POST') methodNotAllowed('POST');
        return json(await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'revoke', null, now)));
      }
      notFound();
    }
    if (resource === 'session' && !id) {
      if (method === 'GET') {
        await this.queue.change(() => this.db.cleanup(now, this.db.settings().retention));
        return json({ csrf: session.csrf, expires: session.expires });
      }
      if (method === 'DELETE') {
        this.db.write('DELETE FROM sessions WHERE digest = ?', session.digest);
        return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
      }
      // HEAD is served by the cheap metadata path above.
      methodNotAllowed('GET, HEAD, DELETE');
    }
    if (resource === 'sessions' && !id) {
      if (method !== 'DELETE') methodNotAllowed('DELETE');
      this.db.write('DELETE FROM sessions');
      return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
    }
    if (resource === 'preview' && !id) {
      if (method !== 'POST') methodNotAllowed('POST');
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
    if (resource === 'settings' && id === 'approved-hosts' && !action) {
      if (method !== 'POST') methodNotAllowed('POST');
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
          if (previous.minInterval !== settings.minInterval) {
            this.queue.reconcileIntervals(Date.now());
            // Health/history projections embed the minimum interval, so cached public pages are stale.
            this.statusPages.invalidateHistory();
          }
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
      methodNotAllowed('GET, PUT');
    }
    if (resource === 'logs' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
      const retention = this.db.settings().retention;
      this.db.storage.transactionSync(() => this.db.cleanup(now, retention, 'logs'));
      return json(this.db.logs(url.searchParams, now, retention));
    }
    if (resource === 'analytics' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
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
        const settings = this.db.settings();
        const queue = this.queue.summary(now);
        const stats = { ...this.db.analyticsCurrent(job, true, now, retention), ...history, historyAt: at,
          ...(job ? {} : { queue,
            monitoring: { ...this.monitoring.summary(now), monitoredJobs: this.monitoredJobs() },
            ...(url.searchParams.get('usage') === '0' ? {} : { usage: this.db.schedulerUsage(now, settings, queue.budget) }) }) } satisfies Analytics;
        return json(url.searchParams.get('settings') === '1' ? { ...stats, settings } : stats);
      }
      return json({ ...this.db.analytics(now, job, retention), ...(job ? {} : { queue: this.queue.summary(now) }) });
    }
    if (resource === 'notifications') {
      if (id === 'targets' && !action) {
        if (method !== 'GET') methodNotAllowed('GET');
        return json({
          defaults: this.db.notificationDefaults(),
          targets: this.db.rows('SELECT id, name, type, topic_id AS topicId FROM notifications ORDER BY name'),
        });
      }
      if (id === 'deliveries' && !action) {
        if (method !== 'GET') methodNotAllowed('GET');
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? 25 : integer(Number(rawLimit), 'Limit', 1, 100);
        return json(this.db.notificationDeliveries(now, this.db.settings().retention,
          url.searchParams.get('cursor') ?? undefined, limit));
      }
      if (!action) return this.notifications(req, id, now, url.hostname);
      if (id && action === 'test') {
        if (method !== 'POST') methodNotAllowed('POST');
        const target = this.db.one<{ encrypted: string }>('SELECT encrypted FROM notifications WHERE id = ?', id) ?? notFound();
        const config = await decrypt<Notification>(target.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
        this.testRequestBudget(now);
        const result = await notify(config, 'CronCoil test notification', this.db.settings().allowlist, url.hostname, {
          event: 'test', eventId: null, subject: id, subjectType: 'test', subjectName: config.name, timestamp: now,
        });
        if (result.error) throw new ApiError(422, 'notification_test_failed', result.error);
        return json({ ok: true });
      }
      notFound();
    }
    if (resource !== 'jobs') notFound();
    if (!id) {
      if (method === 'GET') {
        const { minInterval } = this.db.settings();
        return json(this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0 ORDER BY name').map(row => this.view(row, now, minInterval)));
      }
      if (method === 'POST') return json(await this.save(await body(req), url.hostname, now), 201);
      methodNotAllowed('GET, POST, HEAD');
    }
    if (id === 'bulk' && !action) {
      if (method !== 'POST') methodNotAllowed('POST');
      const input = await body(req);
      const bulkAction = string(input.action, 'Action', 20, 1);
      if (!['pause', 'resume', 'delete', 'run'].includes(bulkAction)) invalid('Choose pause, resume, delete, or run');
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 100 ||
          !input.ids.every((item): item is string => typeof item === 'string')) {
        invalid('Select between 1 and 100 jobs');
      }
      const ids = [...new Set(input.ids)];
      let updated = 0;
      let skipped = 0;
      const errors: { id: string; message: string }[] = [];
      for (const jobId of ids) {
        try {
          if (bulkAction === 'run') {
            await this.queue.change(() => {
              const job = this.required(jobId);
              if (this.db.one('SELECT 1 FROM runs WHERE job_id = ? AND finished IS NULL', jobId)) conflict('A run is already outstanding');
              this.triggerRateLimit(Date.now());
              this.queue.enqueue(job, 'manual', now, now);
            });
          } else {
            await this.queue.change(() => this.applyJobAction(jobId, bulkAction, now));
          }
          updated++;
        } catch (err) {
          skipped++;
          errors.push({ id: jobId, message: err instanceof Error ? err.message : 'Skipped' });
        }
      }
      return json({ updated, skipped, errors });
    }
    if ((id === 'test' && !action) || action === 'test') {
      if (method !== 'POST') methodNotAllowed('POST');
      const input = await body(req);
      const targetJob = id !== 'test' ? this.required(id) : undefined;
      const saved = targetJob ? await this.savedRequest(targetJob.id) : undefined;
      const settings = this.db.settings();
      const request = readRequest(input.request ?? input, saved, settings.allowlist, url.hostname);
      if (request.proxy && (!this.env.CRONCOIL_PROXY_RELAY_URL || !this.env.CRONCOIL_PROXY_RELAY_TOKEN)) {
        invalid('Configure the HTTP proxy relay on this Worker before using a proxy');
      }
      try { destination(request.url, settings.allowlist, url.hostname); }
      catch { invalid('Approve the destination hostname in Settings before testing'); }
      if (request.proxy) {
        try { destination(this.env.CRONCOIL_PROXY_RELAY_URL!, settings.allowlist, url.hostname); }
        catch { invalid('Approve the HTTP proxy relay HTTPS hostname in Settings'); }
      }
      this.testRequestBudget(now);
      const started = Date.now();
      const endpoint = this.env.CRONCOIL_PROXY_RELAY_URL;
      const token = this.env.CRONCOIL_PROXY_RELAY_TOKEN;
      const result = await executeHttp({ ...request, retries: 0 }, 'test-' + crypto.randomUUID(),
        settings.allowlist, url.hostname, endpoint && token ? { endpoint, token } : undefined);
      return json({
        ok: result.outcome === 'success',
        status: result.status,
        duration: Date.now() - started,
        outcome: result.outcome,
        error: result.error,
        preview: result.preview,
      });
    }
    if (action === 'runs') {
      if (method !== 'GET') methodNotAllowed('GET');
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
    if (!action) {
      if (method === 'GET') return json(await this.detail(id, now));
      if (method === 'PUT') return json(await this.save(await body(req), url.hostname, now, this.required(id)));
      if (method === 'DELETE') return this.jobAction(id, 'delete', now);
      methodNotAllowed('GET, PUT, DELETE, HEAD');
    }
    if (action === 'ready-text') {
      if (method !== 'POST') methodNotAllowed('POST');
      const readyText = (await this.savedRequest(id)).wake?.readyText ?? notFound();
      return json({ readyText });
    }
    if (['pause', 'resume', 'duplicate'].includes(action)) {
      if (method !== 'POST') methodNotAllowed('POST');
      return this.jobAction(id, action, now);
    }
    if (action === 'trigger-token') {
      if (method !== 'POST' && method !== 'DELETE') methodNotAllowed('POST, DELETE');
      this.required(id);
      if (method === 'DELETE') {
        await this.queue.change(() => {
          this.db.write('UPDATE jobs SET trigger_digest = NULL, revision = revision + 1 WHERE id = ? AND deleted = 0', id);
        });
        return json({ ok: true });
      }
      const token = randomToken();
      const digest = await hash(token);
      await this.queue.change(() => {
        this.db.write('UPDATE jobs SET trigger_digest = ?, revision = revision + 1 WHERE id = ? AND deleted = 0', digest, id);
      });
      return json({ token, url: url.origin + '/api/v1/trigger/' + id });
    }
    if (action === 'run') {
      if (method !== 'POST') methodNotAllowed('POST');
      const run = await this.queue.change(() => {
        const job = this.required(id);
        if (this.db.one('SELECT 1 FROM runs WHERE job_id = ? AND finished IS NULL', id)) conflict('A run is already outstanding');
        this.triggerRateLimit(now);
        return this.queue.enqueue(job, 'manual', now, now);
      });
      return json({ id: run, queue: this.queue.status(this.required(id), Date.now()) }, 202);
    }
    notFound();
  }
  /** HEAD answers only cheap existence/metadata checks; never run the GET computation for HEAD. */
  private head(resource: string | undefined, id: string | undefined, action: string | undefined): Response {
    if (resource === 'session' && !id && !action) return empty();
    if (resource === 'jobs' && !id && !action) return empty();
    if (resource === 'jobs' && id && !action) {
      if (id === 'bulk' || id === 'test') methodNotAllowed('POST');
      this.required(id);
      return empty();
    }
    if (resource === 'heartbeats' && !id && !action) return empty();
    if (resource === 'heartbeats' && id && !action) {
      if (!this.db.one('SELECT 1 FROM heartbeats WHERE id = ?', id)) notFound();
      return empty();
    }
    if (resource === 'settings' && !id && !action) return empty();
    if (resource === 'notifications' && id === 'targets' && !action) return empty();
    if (resource && ['readiness', 'usage', 'export', 'import', 'monitoring', 'incidents', 'status-pages', 'maintenance',
      'heartbeats', 'session', 'sessions', 'preview', 'settings', 'logs', 'analytics', 'notifications', 'jobs'].includes(resource)) {
      methodNotAllowed(this.allowed(resource, id, action));
    }
    notFound();
  }
  private allowed(resource: string, id?: string, action?: string): string {
    if (resource === 'jobs') {
      if (!id) return 'GET, POST, HEAD';
      if (id === 'bulk' || id === 'test') return 'POST';
      if (!action) return 'GET, PUT, DELETE, HEAD';
      if (action === 'runs') return 'GET';
      if (action === 'trigger-token') return 'POST, DELETE';
      if (['ready-text', 'pause', 'resume', 'duplicate', 'run', 'test'].includes(action)) return 'POST';
      return 'GET';
    }
    if (resource === 'heartbeats') return !id ? 'GET, POST, HEAD' : !action ? 'GET, PUT, DELETE, HEAD' : 'POST';
    if (resource === 'notifications') {
      return id === 'defaults' ? 'PUT' : id === 'targets' ? 'GET, HEAD' : id === 'deliveries' ? 'GET'
        : id ? 'PUT, DELETE' : 'GET, POST';
    }
    if (resource === 'settings') return id === 'approved-hosts' ? 'POST' : 'GET, PUT, HEAD';
    if (resource === 'session') return 'GET, HEAD, DELETE';
    if (resource === 'sessions') return 'DELETE';
    if (resource === 'status-pages') {
      return id && action === 'incidents' ? 'GET, POST, PUT' : id ? 'GET, PUT, DELETE' : 'GET, POST';
    }
    if (resource === 'maintenance') return id ? 'DELETE' : 'POST';
    if (resource === 'incidents') return id ? 'POST' : 'GET';
    if (resource === 'import' || resource === 'preview') return 'POST';
    return 'GET';
  }
}
