import { DurableObject } from 'cloudflare:workers';
import { historyRanges, effectiveRetryWrites, type Analytics, type AnalyticsHistory, type DeliveryPage, type HistoryRange, type Job, type Notification, type ReadinessReport, type RequestConfig } from '../src/model';
import { Auth, cookie, sameOrigin } from './auth';
import { decrypt, decryptRequest, encrypt, encryptRequest, hash, randomToken, validToken, verifyEncryptionKey } from './crypto';
import { nextSchedule, scheduleInfo } from './engine';
import type { Env } from './env';
import { executeHttp, notify } from './http';
import { BACKUP_LIMIT, MAX_ALLOWLIST_HOSTS, MAX_ENCRYPTED_FIELD, MAX_HEARTBEATS, MAX_NOTIFICATIONS, MAX_STATUS_PAGES } from './limits';
import { LogArchive } from './log-archive';
import { Monitoring, objectId } from './monitoring';
import { publicSlug, StatusPages } from './status-pages';
import { isNamedProxy } from './direct-proxy';
import { boundedBody, destination } from './outbound';
import { Queue } from './queue';
import { DAY, isQuarantinedSchedule, Store, type JobRow } from './storage';
import { ApiError, integer, invalid, meetsMinimumInterval, object, readHostname, readJob, readNotificationPolicy, readRequest, readSchedule, readSettings, string } from './validation';

const BACKGROUND_HISTORY_READS_PER_DAY = 1_250_000;

// Encrypted backup rows mirror the stored columns; see backupExport/backupImport.
type BackupNotification = { id: string; name: string; type: string; topic_id: number | null; revision: number; encrypted: string };
type BackupJob = { id: string; name: string; config: string; method: string; origin: string; has_auth: number;
  revision: number; enabled: number; last: string | null; failures: number; successes: number;
  pending_failure_id: string | null; completed: number; execution_revision: number; trigger_digest: string | null;
  encryptedRequest: string | null };
type BackupHeartbeat = { id: string; name: string; interval: number; grace: number; token_digest: string | null;
  last_ping: number | null; deadline: number | null; state: string; last_missed: number | null;
  last_recovered: number | null; history: string; notification_policy: string | null; revision: number;
  pending_failure_id: string | null; last_start: number | null };
type BackupPage = { id: string; slug: string; revision: number; updated: number; config: string };
type BackupIncident = { id: string; page_id: string; started: number; resolved: number | null; config: string };
type BackupArchive = BackupIncident & { archived_at: number };
type BackupMaintenance = { id: string; name: string; subjects: string; starts: number; ends: number };

function backupInteger(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}
function backupOptional(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function backupText(value: unknown, max = 65536): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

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
/** UTF-8 byte length without allocating a second copy of a large serialized backup. */
function utf8Size(text: string) {
  let size = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) size += 1;
    else if (code < 0x800) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) { size += 4; index++; }
    else size += 3;
  }
  return size;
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
  private archive?: LogArchive;
  private auth: Auth;
  private monitoring: Monitoring;
  private statusPages: StatusPages;
  private analyticsCache = new Map<string, { history: AnalyticsHistory; at: number }>();
  private historyRefreshAt = 0;
  // Fixed-size per-minute allowance shared by job and notification test requests (no rows written).
  private testRequests = { minute: -1, count: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Store(ctx.storage, !!env.CRONCOIL_LOG_ARCHIVE);
    if (env.CRONCOIL_LOG_ARCHIVE) this.archive = new LogArchive(this.db, env.CRONCOIL_LOG_ARCHIVE, ctx.id.toString());
    this.monitoring = new Monitoring(this.db);
    this.statusPages = new StatusPages(this.db, this.monitoring);
    this.queue = new Queue(this.db, env, this.monitoring, this.archive);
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
  async alarm() {
    await this.queue.alarm();
    const archive = this.archive;
    if (!archive) return;
    const now = Date.now();
    if (archive.due(this.db.settings().retention) > now) return;
    const rows = await this.queue.change(() => archive.reserve(now, this.db.settings().retention), false);
    if (!rows.length) return;
    try {
      const batch = await archive.put(rows, now);
      await this.queue.change(() => archive.finish(batch, Date.now() - this.db.settings().retention * DAY), false);
    } catch {
      console.warn('CronCoil log archive did not finish. The retained attempts can be retried on the next archive pass.');
    }
  }
  async readinessReport(now = Date.now()): Promise<ReadinessReport> {
    let storageOk = false;
    let schemaVersion = 0;
    let reqRows: { encrypted: string }[] = [];
    let notifRows: { encrypted: string }[] = [];
    let workload = { jobsCount: 0, heartbeatsCount: 0, overdueHeartbeats: 0, pendingRuns: 0, pendingDeliveries: 0 };
    try {
      schemaVersion = this.db.one<{ version: number }>('SELECT MAX(version) AS version FROM migrations')?.version ?? 0;
      reqRows = this.db.rows<{ encrypted: string }>('SELECT encrypted FROM requests LIMIT 5');
      notifRows = this.db.rows<{ encrypted: string }>('SELECT encrypted FROM notifications LIMIT 5');
      workload = {
        jobsCount: this.db.value('SELECT COUNT(*) AS value FROM jobs WHERE deleted = 0'),
        heartbeatsCount: this.db.value('SELECT COUNT(*) AS value FROM heartbeats'),
        overdueHeartbeats: this.db.value("SELECT COUNT(*) AS value FROM heartbeats WHERE state = 'overdue'"),
        pendingRuns: this.db.value('SELECT COUNT(*) AS value FROM runs WHERE finished IS NULL'),
        pendingDeliveries: this.db.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NULL'),
      };
      storageOk = true;
    } catch { /* Handled via storageOk: false */ }
    const encryptionKeyValid = await verifyEncryptionKey(this.env.CRONCOIL_ENCRYPTION_KEY);
    let encryptedRequestsChecked = 0;
    let encryptedNotificationsChecked = 0;
    let decryptOk = encryptionKeyValid;
    const checkStoredCredentials = storageOk && encryptionKeyValid && reqRows.length + notifRows.length > 0;
    if (checkStoredCredentials) {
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
      ...(checkStoredCredentials && { storedCredentialsReadable: decryptOk }),
      storageOk,
      schemaVersion,
      encryptedRequestsChecked,
      encryptedNotificationsChecked,
      ...workload,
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
    // A stored schedule that cannot be evaluated is quarantined rather than shown as a real cron.
    const quarantined = isQuarantinedSchedule(config.schedule);
    return { ...config, id: job.id, enabled: !!job.enabled, revision: job.revision, next: job.next, last: job.last,
      monitor: this.monitoring.jobMonitor(job.id, config),
      failures: job.failures,
      scheduleDescription: quarantined ? 'Stored schedule is invalid - reconfigure this job'
        : scheduleInfo(config.schedule, now, 0).description,
      state: this.db.jobState(job, config.schedule, minInterval, now),
      ...(this.db.missedSchedule(job) ? { scheduleOutcome: 'missed' as const } : {}),
      queue: this.queue.status(job, now),
      hasTriggerToken: !!job.trigger_digest,
      request: { method: job.method as RequestConfig['method'], origin: job.origin, hasAuth: !!job.has_auth } };
  }
  private required(id: string) { return this.db.job(id) ?? notFound(); }
  private savedRequest(id: string) {
    return decryptRequest(this.db.encrypted(id) ?? notFound(), this.env.CRONCOIL_ENCRYPTION_KEY);
  }
  private async detail(id: string, now: number) {
    const job = this.view(this.required(id), now);
    const saved = await this.savedRequest(id);
    const { timeout, follow, waitForBody, expected, retries, delay, exponential, idempotency, preview, wake } = saved;
    const settings = this.db.settings();
    return { ...job, usage: this.db.jobUsage(id, now, settings.retention), request: { ...job.request, timeout, follow, expected, retries, delay, exponential, idempotency, preview,
      retryWrites: effectiveRetryWrites(saved), proxy: saved.proxy, ...(waitForBody === true ? { waitForBody } : {}),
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
    // A quarantined stored schedule is a UI sentinel, not owner data: writing it back would
    // destroy the original raw config. Only an explicit valid replacement may repair the job.
    if (old && previous && isQuarantinedSchedule(previous.schedule) && isQuarantinedSchedule(config.schedule)) {
      invalid('Re-enter a valid schedule to repair this job');
    }
    if (input.monitor === undefined && previous?.monitor) config.monitor = previous.monitor;
    const previousMonitor = old && previous ? this.monitoring.jobMonitor(old.id, previous) : undefined;
    const scheduleChanged = !previous || JSON.stringify(config.schedule) !== JSON.stringify(previous.schedule);
    if (old && input.revision !== old.revision) conflict('Job changed. Reload before saving.');
    const currentPayload = old && this.db.encrypted(old.id);
    const saved = input.request !== undefined && currentPayload
      ? await decryptRequest(currentPayload, this.env.CRONCOIL_ENCRYPTION_KEY) : undefined;
    const request = input.request !== undefined ? readRequest(input.request, saved, settings.allowlist, own) : undefined;
    if (request?.proxy && isNamedProxy(request.proxy) && (!this.env.CRONCOIL_PROXY_RELAY_URL || !this.env.CRONCOIL_PROXY_RELAY_TOKEN)) {
      invalid('Configure the HTTP proxy relay on this Worker before using a proxy');
    }
    if (!request && !old) invalid('Enter a request configuration');
    const requestChanged = request !== undefined && JSON.stringify(request) !== JSON.stringify(saved);
    const payload = requestChanged ? await encryptRequest(request, this.env.CRONCOIL_ENCRYPTION_KEY) : undefined;
    const id = old?.id ?? crypto.randomUUID();
    await this.queue.change(() => {
      this.verifyDestinations(config.notificationIds);
      if (request) {
        try { destination(request.url, this.db.settings().allowlist, own); }
        catch { invalid('The destination is no longer approved'); }
        if (request.proxy && isNamedProxy(request.proxy)) {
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
        // A changed execution generation retires the old incident without claiming recovery.
        // Disabling the monitor above stays an administrative close with no supersede reason.
        else if (executionChanged && this.monitoring.hasOpenIncident(id)) {
          this.monitoring.supersedeIncident(id, now, 'Superseded by a new job configuration');
        }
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
      const stored = this.db.config(old);
      // Copying would persist the sentinel as if it were the owner's schedule.
      if (isQuarantinedSchedule(stored.schedule)) invalid('Repair the stored schedule before duplicating this job');
      this.capacity();
      const config = { ...stored, enabled: false, name: old.name.slice(0, 93) + ' (copy)' };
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
      const quarantined = isQuarantinedSchedule(config.schedule);
      config.enabled = action === 'resume';
      // The sentinel has no next occurrence: resuming must repair the schedule, never persist it.
      if (config.enabled && quarantined) conflict('Update the schedule before enabling this job');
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
      // Pause keeps the open incident and any maintenance-pending failure. Resume also keeps
      // the suppressed failure (only a recovery transition, a newer failure, or disabling
      // monitoring clears pending_failure_id), while retiring the old generation's incident
      // below without claiming recovery. Neither action fabricates a recovery.
      if (quarantined) {
        // Never persist the sentinel over the stored raw config: pause updates row columns only.
        this.db.write(`UPDATE jobs SET enabled = 0, next = NULL,
          failures = 0, successes = 0, last = NULL,
          revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?`, id);
      } else {
        this.db.write(`UPDATE jobs SET config = ?, enabled = ?, next = ?,
          failures = 0, successes = 0, last = NULL,
          revision = revision + 1, execution_revision = execution_revision + 1 WHERE id = ?`,
          JSON.stringify(config), Number(config.enabled), next, id);
      }
      if (action === 'resume') {
        this.db.write(`UPDATE runs SET revision = (SELECT execution_revision FROM jobs WHERE id = ?)
          WHERE job_id = ? AND finished IS NULL AND source = 'manual'
            AND id IN (SELECT run_id FROM pending WHERE lease IS NULL) AND revision = ?`, id, id, old.execution_revision);
        // Resuming is a new execution generation: supersede the old generation's incident with
        // a reason instead of fabricating a recovery. A fresh failure reopens it normally.
        if (this.monitoring.hasOpenIncident(id)) {
          this.monitoring.supersedeIncident(id, now, 'Superseded by resuming the job');
        }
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
        if (this.db.value('SELECT COUNT(*) AS value FROM notifications') >= MAX_NOTIFICATIONS) {
          invalid('Remove a notification destination first');
        }
        this.db.write('INSERT INTO notifications (id, name, type, encrypted, topic_id) VALUES (?, ?, ?, ?, ?)',
          config.id, config.name, type, payload, config.topicId ?? null);
      }
    });
    return json({ id: config.id, name: config.name, type, topicId: config.topicId ?? null }, id ? 200 : 201);
  }
  /** Informational status-page entry: settings and component labels only, never ids or source ids. */
  private templatePage(slug: string, raw: string) {
    let config: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as Record<string, unknown>;
    } catch { /* A malformed legacy page still exports its slug. */ }
    const components = Array.isArray(config.components) ? config.components.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const entry = item as Record<string, unknown>;
      return [{
        label: typeof entry.label === 'string' ? entry.label : '',
        group: typeof entry.group === 'string' ? entry.group : '',
        sourceType: entry.sourceType === 'heartbeat' ? 'heartbeat' as const : 'job' as const,
      }];
    }) : [];
    return {
      title: typeof config.title === 'string' ? config.title : '',
      slug,
      published: config.published === true,
      layout: config.layout === 'compact' ? 'compact' : 'expanded',
      theme: config.theme === 'light' || config.theme === 'dark' ? config.theme : 'system',
      historyDays: config.historyDays === 0 || config.historyDays === 30 ? config.historyDays : 7,
      components,
    };
  }
  /** Default export: migration template with every existing field plus sanitized information. */
  private templateExport(now: number) {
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
    // Informational sections are sanitized for migration: no destination ids, webhook URLs, bot
    // tokens, encrypted payloads, component source ids or maintenance subjects.
    const notifications = this.db.rows<{ name: string; type: string; topic_id: number | null }>(
      'SELECT name, type, topic_id FROM notifications ORDER BY name, id')
      .map(row => ({ name: row.name, type: row.type, topicId: row.topic_id }));
    const statusPages = this.db.rows<{ slug: string; config: string }>('SELECT slug, config FROM status_pages ORDER BY slug')
      .map(row => this.templatePage(row.slug, row.config));
    const maintenance = this.db.rows<{ name: string; starts: number; ends: number }>(
      'SELECT name, starts, ends FROM maintenance ORDER BY starts, id')
      .map(row => ({ name: row.name, starts: row.starts, ends: row.ends }));
    return {
      version: 1,
      mode: 'template',
      exportedAt: now,
      settings: {
        timezone: settings.timezone, allowlist: settings.allowlist, retention: settings.retention,
        minInterval: settings.minInterval, saveWriteMode: settings.saveWriteMode, notifyErrorLogs: settings.notifyErrorLogs,
      },
      notificationDefaults: this.db.notificationDefaults(),
      jobs,
      heartbeats,
      notifications,
      statusPages,
      maintenance,
    };
  }
  private async templateImport(input: Record<string, unknown>, own: string, now: number) {
    const rawJobs = Array.isArray(input.jobs) ? input.jobs : [];
    const rawHeartbeats = Array.isArray(input.heartbeats) ? input.heartbeats : [];
    if (rawJobs.length > 100 || rawHeartbeats.length > MAX_HEARTBEATS) invalid('Import exceeds workspace limits');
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
        await this.save({ ...entry, enabled: false }, own, now);
        importedJobs++;
      } catch (err) {
        skippedJobs++;
        errors.push(err instanceof Error ? err.message : 'Skipped invalid job');
      }
    }
    for (const item of rawHeartbeats) {
      try {
        const entry = object(item);
        await this.queue.change(() => this.monitoring.createHeartbeat(entry, null, Date.now(), own));
        importedHeartbeats++;
      } catch (err) {
        skippedHeartbeats++;
        errors.push(err instanceof Error ? err.message : 'Skipped invalid heartbeat');
      }
    }
    // Informational template sections (notifications, statusPages, maintenance) are intentionally
    // ignored: they carry no ids or secrets and must be configured on the target installation.
    return { importedJobs, skippedJobs, importedHeartbeats, skippedHeartbeats, errors: errors.slice(0, 20) };
  }
  /**
   * Full-fidelity backup: complete configuration with the installation's own ciphertext.
   * Sessions and the owner token are deliberately absent - a backup restores a workspace, not identities.
   */
  private backupExport(now: number) {
    return {
      format: 'croncoil-backup',
      version: 1,
      mode: 'backup',
      exportedAt: now,
      settings: this.db.settings(),
      notificationDefaults: this.db.notificationDefaults(),
      notifications: this.db.rows<BackupNotification>(
        'SELECT id, name, type, topic_id, revision, encrypted FROM notifications ORDER BY name, id'),
      jobs: this.db.rows<JobRow>('SELECT * FROM jobs WHERE deleted = 0 ORDER BY name').map((row): BackupJob => ({
        id: row.id, name: row.name, config: row.config, method: row.method, origin: row.origin,
        has_auth: row.has_auth, revision: row.revision, enabled: row.enabled, last: row.last,
        failures: row.failures, successes: row.successes, pending_failure_id: row.pending_failure_id,
        completed: row.completed, execution_revision: row.execution_revision,
        trigger_digest: row.trigger_digest ?? null,
        encryptedRequest: this.db.encrypted(row.id) ?? null,
      })),
      heartbeats: this.db.rows<BackupHeartbeat>('SELECT * FROM heartbeats ORDER BY name, id'),
      statusPages: this.db.rows<BackupPage>('SELECT id, slug, revision, updated, config FROM status_pages ORDER BY slug'),
      statusIncidents: this.db.rows<BackupIncident>(
        'SELECT id, page_id, started, resolved, config FROM status_incidents ORDER BY started, id'),
      statusArchivedIncidents: this.db.rows<BackupArchive>(
        'SELECT id, page_id, started, resolved, archived_at, config FROM status_incident_archive ORDER BY started, id'),
      maintenance: this.db.rows<BackupMaintenance>('SELECT id, name, subjects, starts, ends FROM maintenance ORDER BY starts, id'),
    };
  }
  /** A restore is disaster recovery for an empty installation, never a merge. */
  private assertRestorableWorkspace() {
    const counts = {
      jobs: this.db.value('SELECT COUNT(*) AS value FROM jobs'),
      heartbeats: this.db.value('SELECT COUNT(*) AS value FROM heartbeats'),
      status_pages: this.db.value('SELECT COUNT(*) AS value FROM status_pages'),
      maintenance: this.db.value('SELECT COUNT(*) AS value FROM maintenance'),
      notifications: this.db.value('SELECT COUNT(*) AS value FROM notifications'),
    };
    const existing = Object.entries(counts).filter(([, count]) => count > 0);
    if (!existing.length) return;
    conflict('Restore into an empty workspace: ' +
      existing.map(([name, count]) => `${count} ${name.replaceAll('_', ' ')}`).join(', ') + ' already exist');
  }
  private backupRows<T extends { id: string }>(input: unknown, label: string, max: number,
      parse: (entry: Record<string, unknown>) => T): T[] {
    if (input === undefined) return [];
    if (!Array.isArray(input)) invalid(`Backup ${label} must be a list`);
    if (input.length > max) invalid(`Backup ${label} exceeds the ${max} entry limit`);
    const rows = input.map(entry => parse(object(entry)));
    if (new Set(rows.map(row => row.id)).size !== rows.length) invalid(`Backup ${label} contains duplicate ids`);
    return rows;
  }
  private async backupImport(input: Record<string, unknown>, now: number) {
    if (input.format !== 'croncoil-backup') invalid('Import requires a CronCoil backup payload');
    if (input.version !== 1) invalid('Unsupported backup version');
    // Refuse merges before decrypting: a non-empty workspace is a 409, not a partial restore.
    this.assertRestorableWorkspace();
    const settings = input.settings === undefined ? undefined : object(input.settings);
    const notificationDefaults = input.notificationDefaults === undefined ? undefined : object(input.notificationDefaults);
    const notifications = this.backupRows(input.notifications, 'notifications', MAX_NOTIFICATIONS, entry => ({
      id: string(entry.id, 'Notification ID', 64, 1),
      name: string(entry.name, 'Notification name', 100, 1),
      type: string(entry.type, 'Notification type', 20, 1),
      topic_id: backupOptional(entry.topic_id),
      revision: backupInteger(entry.revision, 1),
      encrypted: string(entry.encrypted, 'Encrypted notification', MAX_ENCRYPTED_FIELD, 1),
    }));
    const jobs = this.backupRows(input.jobs, 'jobs', 100, entry => ({
      id: string(entry.id, 'Job ID', 64, 1),
      name: string(entry.name, 'Job name', 100, 1),
      config: string(entry.config, 'Job configuration', 65536, 1),
      method: string(entry.method, 'Job method', 16, 1),
      origin: string(entry.origin, 'Job origin', 2048, 1),
      has_auth: backupInteger(entry.has_auth) ? 1 : 0,
      revision: backupInteger(entry.revision, 1),
      enabled: backupInteger(entry.enabled) ? 1 : 0,
      last: backupText(entry.last, 64),
      failures: backupInteger(entry.failures),
      successes: backupInteger(entry.successes),
      pending_failure_id: backupText(entry.pending_failure_id, 64),
      completed: backupInteger(entry.completed),
      execution_revision: backupInteger(entry.execution_revision, 1),
      trigger_digest: backupText(entry.trigger_digest, 256),
      encryptedRequest: entry.encryptedRequest == null ? null : string(entry.encryptedRequest, 'Encrypted request', MAX_ENCRYPTED_FIELD, 1),
    }));
    const heartbeats = this.backupRows(input.heartbeats, 'heartbeats', MAX_HEARTBEATS, entry => {
      const state = entry.state;
      return {
        id: string(entry.id, 'Heartbeat ID', 64, 1),
        name: string(entry.name, 'Heartbeat name', 100, 1),
        interval: integer(entry.interval ?? 5, 'Heartbeat interval', 1, 1440),
        grace: integer(entry.grace ?? 0, 'Heartbeat grace', 0, 1440),
        token_digest: backupText(entry.token_digest, 256),
        last_ping: backupOptional(entry.last_ping),
        deadline: backupOptional(entry.deadline),
        state: state === 'waiting' || state === 'healthy' || state === 'overdue' || state === 'disabled' || state === 'paused'
          ? state : 'paused',
        last_missed: backupOptional(entry.last_missed),
        last_recovered: backupOptional(entry.last_recovered),
        history: backupText(entry.history) ?? '[]',
        notification_policy: backupText(entry.notification_policy),
        revision: backupInteger(entry.revision, 1),
        pending_failure_id: backupText(entry.pending_failure_id, 64),
        last_start: backupOptional(entry.last_start),
      };
    });
    const statusPages = this.backupRows(input.statusPages, 'status pages', MAX_STATUS_PAGES, entry => ({
      id: string(entry.id, 'Status page ID', 64, 1),
      slug: string(entry.slug, 'Status page slug', 64, 1),
      revision: backupInteger(entry.revision, 1),
      updated: backupInteger(entry.updated, now),
      config: string(entry.config, 'Status page configuration', 65536, 1),
    }));
    if (new Set(statusPages.map(page => page.slug)).size !== statusPages.length) invalid('Backup status pages contain duplicate slugs');
    // Slugs become public paths and edge-cache purge tags, so validate them before any write.
    for (const page of statusPages) {
      if (!publicSlug.test(page.slug)) invalid(`Backup status page slug "${page.slug}" is invalid`);
    }
    const statusIncidents = this.backupRows(input.statusIncidents, 'status incidents', 10000, entry => ({
      id: string(entry.id, 'Status incident ID', 64, 1),
      page_id: string(entry.page_id, 'Status incident page', 64, 1),
      started: backupInteger(entry.started, now),
      resolved: backupOptional(entry.resolved),
      config: string(entry.config, 'Status incident configuration', 65536, 1),
    }));
    const statusArchivedIncidents = this.backupRows(input.statusArchivedIncidents, 'archived status incidents', 10000, entry => ({
      id: string(entry.id, 'Archived status incident ID', 64, 1),
      page_id: string(entry.page_id, 'Archived status incident page', 64, 1),
      started: backupInteger(entry.started, now),
      resolved: backupOptional(entry.resolved),
      archived_at: backupInteger(entry.archived_at, now),
      config: string(entry.config, 'Archived status incident configuration', 65536, 1),
    }));
    const pageIds = new Set(statusPages.map(page => page.id));
    for (const incident of [...statusIncidents, ...statusArchivedIncidents]) {
      if (!pageIds.has(incident.page_id)) invalid('Backup incident references a missing status page');
    }
    const maintenance = this.backupRows(input.maintenance, 'maintenance windows', 5000, entry => ({
      id: string(entry.id, 'Maintenance ID', 64, 1),
      name: string(entry.name, 'Maintenance name', 100, 1),
      subjects: typeof entry.subjects === 'string' ? entry.subjects.slice(0, 65536)
        : JSON.stringify(Array.isArray(entry.subjects) ? entry.subjects : []),
      starts: backupInteger(entry.starts, now),
      ends: backupInteger(entry.ends, now),
    }));

    // Decrypt everything before the first write: a wrong installation key must change nothing.
    for (const job of jobs) {
      if (job.encryptedRequest === null) continue;
      try {
        const value = await decrypt<unknown>(job.encryptedRequest, this.env.CRONCOIL_ENCRYPTION_KEY);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid request payload');
      } catch {
        invalid(`This backup cannot be restored: the request for job "${job.name}" was encrypted with a different key. Nothing was imported.`);
      }
    }
    for (const notification of notifications) {
      try {
        const value = await decrypt<unknown>(notification.encrypted, this.env.CRONCOIL_ENCRYPTION_KEY);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid notification payload');
      } catch {
        invalid(`This backup cannot be restored: notification "${notification.name}" was encrypted with a different key. Nothing was imported.`);
      }
    }

    const result = await this.queue.change(() => {
      // Re-check inside the write transaction: another request may have committed while decryption yielded.
      this.assertRestorableWorkspace();
      if (settings) {
        const current = this.db.settings().revision ?? 0;
        const stored = backupInteger(settings.revision);
        // Bump past both generations so an editor holding either one reloads.
        this.db.set('preferences', { ...settings, revision: Math.max(current, stored) + 1 });
      }
      if (notificationDefaults) this.db.set('notificationDefaults', notificationDefaults);
      for (const item of notifications) {
        this.db.write('INSERT INTO notifications (id, name, type, encrypted, topic_id, revision) VALUES (?, ?, ?, ?, ?, ?)',
          item.id, item.name, item.type, item.encrypted, item.topic_id, item.revision);
      }
      for (const item of jobs) {
        // `next` is not trusted from the backup and a job without a request cannot run: restore it paused.
        const enabled = item.encryptedRequest === null ? 0 : item.enabled;
        // reconcileIntervals skips one-time schedules, so re-arm an enabled one explicitly from
        // its configured time. A past slot then follows the normal missed/latest bookkeeping.
        const restored = this.db.config(item).schedule;
        const next = enabled && !item.completed && restored.kind.type === 'once' ? restored.kind.at : null;
        this.db.write(`INSERT INTO jobs (id, name, config, method, origin, has_auth, revision, enabled, next, last,
          failures, successes, pending_failure_id, completed, deleted, execution_revision, trigger_digest)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
          item.id, item.name, item.config, item.method, item.origin, item.has_auth, item.revision,
          enabled, next, item.last, item.failures, item.successes,
          item.completed, item.execution_revision, item.trigger_digest);
        // Ciphertext is copied verbatim: never decrypt then re-encrypt.
        if (item.encryptedRequest !== null) {
          this.db.write('INSERT INTO requests (job_id, encrypted) VALUES (?, ?)', item.id, item.encryptedRequest);
        }
      }
      for (const item of heartbeats) {
        // A restored healthy/waiting monitor with a past deadline would fire a false alert on the
        // first alarm, so give it one full interval. Genuinely overdue monitors stay overdue.
        const deadline = (item.state === 'waiting' || item.state === 'healthy') &&
          item.deadline !== null && item.deadline < now
          ? now + (item.interval + item.grace) * 60000 : item.deadline;
        this.db.write(`INSERT INTO heartbeats (id, name, interval, grace, token_digest, last_ping, deadline, state,
          last_missed, last_recovered, history, notification_policy, revision, pending_failure_id, last_start)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          item.id, item.name, item.interval, item.grace, item.token_digest, item.last_ping, deadline, item.state,
          item.last_missed, item.last_recovered, item.history, item.notification_policy, item.revision, item.last_start);
      }
      for (const item of statusPages) {
        this.db.write('INSERT INTO status_pages (id, slug, revision, updated, config) VALUES (?, ?, ?, ?, ?)',
          item.id, item.slug, item.revision, item.updated, item.config);
      }
      for (const item of statusIncidents) {
        this.db.write('INSERT INTO status_incidents (id, page_id, started, resolved, config) VALUES (?, ?, ?, ?, ?)',
          item.id, item.page_id, item.started, item.resolved, item.config);
      }
      for (const item of statusArchivedIncidents) {
        this.db.write('INSERT INTO status_incident_archive (id, page_id, started, resolved, archived_at, config) VALUES (?, ?, ?, ?, ?, ?)',
          item.id, item.page_id, item.started, item.resolved, item.archived_at, item.config);
      }
      for (const item of maintenance) {
        this.db.write('INSERT INTO maintenance (id, name, subjects, starts, ends) VALUES (?, ?, ?, ?, ?)',
          item.id, item.name, item.subjects, item.starts, item.ends);
      }
      // Re-arm schedules from the restored configuration instead of trusting exported `next` values.
      this.queue.reconcileIntervals(now);
      // Retained history arrived wholesale; cached cleanup deadlines were computed for the old state.
      this.db.invalidateCleanup();
      return {
        mode: 'backup' as const,
        importedJobs: jobs.length,
        importedHeartbeats: heartbeats.length,
        importedNotifications: notifications.length,
        importedStatusPages: statusPages.length,
        importedStatusIncidents: statusIncidents.length,
        importedStatusArchivedIncidents: statusArchivedIncidents.length,
        importedMaintenance: maintenance.length,
        settingsRestored: settings !== undefined,
        notificationDefaultsRestored: notificationDefaults !== undefined,
        // A restore is all-or-nothing; these keep the existing import summary shape readable.
        skippedJobs: 0,
        skippedHeartbeats: 0,
        errors: [] as string[],
      };
    });
    // The workspace changed wholesale: drop every derived cache only after the commit succeeds.
    this.statusPages.invalidateHistory();
    this.analyticsCache.clear();
    this.historyRefreshAt = 0;
    // Only validated slugs are purged, and the entrypoint header stays within its two-slug contract.
    return { result, slugs: statusPages.map(page => page.slug).filter(slug => publicSlug.test(slug)).slice(0, 2) };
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
        return this.queue.enqueue(current, 'manual', now, now, 'webhook');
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
      // The default stays the backward-compatible template; backup is the explicit opt-in.
      const mode = url.searchParams.get('mode') ?? 'template';
      if (mode !== 'template' && mode !== 'backup') invalid('Choose template or backup export mode');
      if (mode === 'template') return json(this.templateExport(now));
      // Refuse at export time what import would reject, so a produced backup is always restorable.
      const text = JSON.stringify(this.backupExport(now));
      if (utf8Size(text) > BACKUP_LIMIT) {
        throw new ApiError(413, 'size_limit', `Backup exceeds the ${BACKUP_LIMIT / (1024 * 1024)} MiB restore limit`);
      }
      return new Response(text, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    if (resource === 'import' && !id) {
      if (method !== 'POST') methodNotAllowed('POST');
      // One shared bound with export: a full encrypted backup is much larger than a template.
      const input = await body(req, BACKUP_LIMIT);
      if (input.format === 'croncoil-backup') {
        const { result, slugs } = await this.backupImport(input, now);
        // Edge caches are purged by the entrypoint from this header when a page was restored.
        return json(result, 200, slugs.length ? { 'x-croncoil-purge-status': slugs.join(',') } : undefined);
      }
      return json(await this.templateImport(input, url.hostname, now));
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
        const window = await this.queue.change(() => this.monitoring.scheduleMaintenance(input, now));
        // Only pages that display an affected monitor need recomputing.
        this.statusPages.invalidateSources(window.subjects);
        return json(window, 201);
      }
      if (!action) {
        if (method !== 'DELETE') methodNotAllowed('DELETE');
        const subjects = await this.queue.change(() => {
          const row = this.db.one<{ subjects: string }>('SELECT subjects FROM maintenance WHERE id = ?', id);
          let subjects: string[] = [];
          if (row) {
            try {
              const parsed = JSON.parse(row.subjects) as unknown;
              if (Array.isArray(parsed)) subjects = parsed.filter((item): item is string => typeof item === 'string');
            } catch { /* Malformed legacy subjects match no public page. */ }
          }
          this.monitoring.cancelMaintenance(id, now);
          return subjects;
        });
        this.statusPages.invalidateSources(subjects);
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
          const monitor = await this.queue.change(() => this.monitoring.editHeartbeat(id, input, now));
          this.statusPages.invalidateSources([id]);
          return json(monitor);
        }
        if (method === 'DELETE') {
          const result = await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'delete', null, now));
          this.statusPages.invalidateSources([id]);
          return json(result);
        }
        methodNotAllowed('GET, PUT, DELETE');
      }
      if (action === 'pause' || action === 'resume') {
        if (method !== 'POST') methodNotAllowed('POST');
        const monitor = await this.queue.change(() => this.monitoring.pauseHeartbeat(id, action === 'pause', now));
        this.statusPages.invalidateSources([id]);
        return json(monitor);
      }
      if (action === 'rotate') {
        if (method !== 'POST') methodNotAllowed('POST');
        const token = randomToken();
        const digest = await hash(token);
        await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'rotate', digest, Date.now()));
        this.statusPages.invalidateSources([id]);
        return json({ token });
      }
      if (action === 'revoke') {
        if (method !== 'POST') methodNotAllowed('POST');
        const result = await this.queue.change(() => this.monitoring.changeHeartbeat(id, 'revoke', null, now));
        this.statusPages.invalidateSources([id]);
        return json(result);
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
      if (schedule.kind.type === 'random') {
        if (job?.next != null && JSON.stringify(schedule) === JSON.stringify(previous)) {
          info.next = [job.next];
        } else if (!scheduleInfo(schedule, now, 1, undefined, 0).next.length) {
          // Test the shortest delay without sampling or storing a slot for the draft.
          return json({ ...info, randomWindowClosed: true });
        }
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
        if (current.allowlist.length >= MAX_ALLOWLIST_HOSTS) {
          invalid('Remove an approved host in Settings before adding another');
        }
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
          const parsed = readSettings(input, previous.saveWriteMode, previous.notifyErrorLogs);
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
    if (resource === 'log-archive' && !action) {
      const archive = this.archive ?? notFound();
      if (method !== 'GET') methodNotAllowed('GET');
      if (!id) return json(archive.batches(now, url.searchParams.get('cursor')));
      const body = await archive.download(id, now);
      if (body === null) notFound();
      return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="croncoil-attempts-${id}.json"` } });
    }
    if (resource === 'logs' && !id) {
      if (method !== 'GET') methodNotAllowed('GET');
      const retention = this.db.settings().retention;
      this.db.storage.transactionSync(() => this.db.cleanup(now, retention, 'logs'));
      return json({ ...this.db.logs(url.searchParams, now, retention), ...(this.archive ? { archiveAvailable: true } : {}) });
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
      if (request.proxy && isNamedProxy(request.proxy) && (!this.env.CRONCOIL_PROXY_RELAY_URL || !this.env.CRONCOIL_PROXY_RELAY_TOKEN)) {
        invalid('Configure the HTTP proxy relay on this Worker before using a proxy');
      }
      try { destination(request.url, settings.allowlist, url.hostname); }
      catch { invalid('Approve the destination hostname in Settings before testing'); }
      if (request.proxy && isNamedProxy(request.proxy)) {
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
