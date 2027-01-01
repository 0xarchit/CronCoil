import { effectiveRetryWrites, requestRetryCountBounds, requestTimeoutBounds, requestTimingInRange, writeRequestMethod, type Notification, type NotificationPolicy, type QueueBudget, type QueueStatus,
  type QueueSummary, type RequestConfig, type Settings } from '../src/model';
import { decrypt, decryptRequest } from './crypto';
import { nextSchedule, retryDelay, scheduleInfo } from './engine';
import type { Env } from './env';
import { executeHttp, failed, httpTimeout, notify, type Result } from './http';
import { DAILY_DELIVERY_LIMIT, DAILY_RETRY_LIMIT, DELIVERY_WRITE_COST, DISPATCH_WRITE_BUDGET,
  FULL_MODE_RUN_WRITE_COST, SAVE_MODE_RUN_WRITE_COST } from './limits';
import type { LogArchive } from './log-archive';
import { Monitoring } from './monitoring';
import { DAY, Store, utcDay, type DeliveryRow, type JobRow, type RunRow } from './storage';
import { meetsMinimumInterval } from './validation';

const LEASE_MS = 45000;
const LEASE_PADDING_MS = 15_000;
// Leave time for the longest admitted attempt and 60 seconds for bookkeeping before Cloudflare ends the alarm.
const ALARM_DISPATCH_MS = 15 * 60_000 - requestTimeoutBounds.max - 60_000;
const GRACE_MS = 60000;
const EXTERNAL_BUDGET = 45;
const RUN_COST = 9; // Two DNS requests and one fetch per hop, up to three hops.
const DELIVERY_COST = 3;
const runColumns = 'r.*, p.due, p.attempt, p.lease, p.lease_until';
const eligibleJobs = `j.enabled = 1 AND j.deleted = 0 AND j.next IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id AND r.finished IS NULL)`;
// Keep pending as the outer loop so SQLite never walks retained runs to find live work.
const expiringRuns = `FROM pending p CROSS JOIN runs r ON r.id = p.run_id CROSS JOIN jobs j ON j.id = r.job_id
  WHERE p.lease IS NULL AND r.source = 'scheduled' AND j.deleted = 0 AND r.revision = j.execution_revision`;
// json_extract throws on malformed persisted JSON, which would abort an unrelated alarm or save.
const scheduleEnd = "CASE WHEN json_valid(j.config) THEN json_extract(j.config, '$.schedule.end') END";

type QueuedDelivery = DeliveryRow & { subject?: string | null; subject_name?: string | null; run_state?: string | null;
  run_revision?: number | null; event?: string };
type Work = { type: 'run'; run: RunRow; lease: string; payload: string; started: number; recorded: boolean; own: string }
  | { type: 'notification'; delivery: QueuedDelivery; lease: string; payload: string; own: string };

export class Queue {
  private wake?: () => void;

  constructor(private db: Store, private env: Env, private monitoring: Monitoring, private archive?: LogArchive) {}

  budget(now: number): QueueBudget {
    const settings = this.db.settings();
    return this.allowance(settings, now).budget;
  }
  private allowance(settings: Settings, now: number) {
    const usage = this.db.attemptsToday(now);
    const runCost = settings.saveWriteMode ? SAVE_MODE_RUN_WRITE_COST : FULL_MODE_RUN_WRITE_COST;
    const reserved = Math.max(usage.reserved, usage.attempts * runCost);
    const writes = Math.max(0, DISPATCH_WRITE_BUDGET - reserved);
    return {
      runCost, writes, retries: Math.max(0, DAILY_RETRY_LIMIT - usage.retries),
      deliveries: Math.max(0, DAILY_DELIVERY_LIMIT - usage.deliveries),
      budget: { dailyAttempts: settings.dailyAttempts, attemptsToday: usage.attempts,
        remaining: Math.max(0, Math.min(settings.dailyAttempts - usage.attempts, Math.floor(writes / runCost))),
        resetsAt: utcDay(now) + DAY, reservedWrites: reserved, writeLimit: DISPATCH_WRITE_BUDGET },
    };
  }
  status(job: Pick<JobRow, 'id' | 'next'>, now: number): QueueStatus {
    const { budget, retries } = this.allowance(this.db.settings(), now);
    const pending = this.db.one<{ due: number; attempt: number; lease: string | null }>(
      `SELECT p.due, p.attempt, p.lease FROM pending p JOIN runs r ON r.id = p.run_id
        WHERE r.job_id = ? AND r.finished IS NULL ORDER BY p.due LIMIT 1`, job.id);
    if (!pending) return { state: 'idle', deferReason: null, nextEligibleAt: job.next, budget };
    if (pending.lease) return { state: 'running', deferReason: null, nextEligibleAt: pending.due, budget };
    const due = Math.max(pending.due, now);
    if (budget.remaining === 0 || (pending.attempt > 1 && !retries)) {
      const deferReason = budget.attemptsToday >= budget.dailyAttempts ? 'daily_attempts' :
        budget.remaining === 0 ? 'daily_writes' : 'daily_retries';
      return { state: 'budget_wait', deferReason, nextEligibleAt: Math.max(pending.due, budget.resetsAt), budget };
    }
    if (pending.due > now) {
      return { state: pending.attempt > 1 ? 'retry_wait' : 'queued',
        deferReason: pending.attempt > 1 ? 'retry_backoff' : null, nextEligibleAt: pending.due, budget };
    }
    return { state: 'queued', deferReason: null, nextEligibleAt: due, budget };
  }
  summary(now: number): QueueSummary {
    const { budget, retries } = this.allowance(this.db.settings(), now);
    const pending = this.db.rows<{ due: number; attempt: number; lease: string | null; lease_until: number | null }>(
      `SELECT p.due, p.attempt, p.lease, p.lease_until FROM pending p JOIN runs r ON r.id = p.run_id
        WHERE r.finished IS NULL ORDER BY p.due LIMIT 200`);
    let deferred = 0;
    let nextEligibleAt: number | null = null;
    const include = (at: number) => { nextEligibleAt = nextEligibleAt === null ? at : Math.min(nextEligibleAt, at); };
    for (const item of pending) {
      if (item.lease) { include(Math.max(now, item.lease_until ?? now)); continue; }
      const at = budget.remaining === 0 || (item.attempt > 1 && !retries)
        ? Math.max(item.due, budget.resetsAt) : Math.max(item.due, item.attempt > 1 ? item.due : now);
      if (at > now) deferred++;
      include(at);
    }
    return { budget, queued: pending.length, deferred, nextEligibleAt };
  }
  async change<T>(commit: () => T, wake = true): Promise<T> {
    let attempted = false;
    try {
      const value = await this.db.storage.transaction(async () => {
        if (attempted) this.db.invalidateCleanup();
        attempted = true;
        const result = commit();
        await this.rearm();
        return result;
      });
      if (wake) this.wake?.();
      return value;
    } catch (error) {
      this.db.invalidateCleanup();
      throw error;
    }
  }
  private dueAt(settings: Settings, now: number, includeRuns = true) {
    const { budget, retries, deliveries, writes } = this.allowance(settings, now);
    const next = includeRuns ? this.db.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT MIN(j.next) AS at FROM jobs j WHERE ${eligibleJobs}
      UNION ALL SELECT MIN(due) FROM pending WHERE lease IS NULL AND (? OR attempt = 1)
    )`, Number(retries > 0))?.at ?? null : null;
    const retry = includeRuns && retries === 0 ? this.db.one<{ at: number | null }>(
      'SELECT MIN(due) AS at FROM pending WHERE lease IS NULL AND attempt > 1')?.at ?? null : null;
    const notification = this.db.one<{ at: number | null }>(
      'SELECT MIN(due) AS at FROM deliveries WHERE finished IS NULL AND lease IS NULL')?.at ?? null;
    const expiration = this.db.one<{ at: number | null }>(`SELECT MIN(${scheduleEnd}) AS at ${expiringRuns}`)?.at;
    const executable = next === null ? Infinity : budget.remaining > 0 ? next : Math.max(next, budget.resetsAt);
    const retryAt = retry === null ? Infinity : Math.max(retry, budget.resetsAt);
    const deliveryAt = notification === null ? Infinity : deliveries && writes >= DELIVERY_WRITE_COST
      ? notification : Math.max(notification, budget.resetsAt);
    return Math.min(executable, retryAt, deliveryAt, expiration ?? Infinity, this.db.cleanupDue(settings.retention),
      this.monitoring.heartbeatDue(), this.monitoring.maintenanceDue(now));
  }
  async rearm() {
    const now = Date.now();
    const lease = this.db.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT MIN(lease_until) AS at FROM pending WHERE lease IS NOT NULL
      UNION ALL SELECT MIN(lease_until) FROM deliveries WHERE finished IS NULL AND lease IS NOT NULL
    )`)?.at ?? null;
    const settings = this.db.settings();
    const at = Math.min(this.dueAt(settings, now), lease ?? Infinity, this.archive?.due(settings.retention) ?? Infinity);
    const alarm = await this.db.storage.getAlarm();
    if (!Number.isFinite(at)) {
      if (alarm !== null) await this.db.storage.deleteAlarm();
    } else if (alarm !== Math.max(now + 5, at) && !(alarm !== null && alarm <= now + 5 && at <= now + 5)) {
      await this.db.storage.setAlarm(Math.max(now + 5, at));
    }
  }
  enqueue(job: JobRow, source: RunRow['source'], scheduled: number, due: number, triggeredBy: 'webhook' | null = null) {
    const id = crypto.randomUUID();
    const inserted = this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, triggered_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, revision, source, scheduled) DO NOTHING`,
      id, job.id, job.name, job.execution_revision, source, scheduled, 'queued', triggeredBy);
    if (inserted) {
      this.db.write('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 1)', id, due);
      return id;
    }
    return this.db.one<{ id: string }>('SELECT id FROM runs WHERE job_id = ? AND revision = ? AND source = ? AND scheduled = ?',
      job.id, job.execution_revision, source, scheduled)!.id;
  }
  reconcileIntervals(now: number) {
    const { minInterval } = this.db.settings();
    for (const job of this.db.rows<JobRow>('SELECT * FROM jobs WHERE enabled = 1 AND deleted = 0 AND completed = 0')) {
      const { schedule } = this.db.config(job);
      if (schedule.kind.type === 'once') continue;
      if (!meetsMinimumInterval(schedule, minInterval, now)) {
        if (job.next !== null) this.db.write('UPDATE jobs SET next = NULL WHERE id = ?', job.id);
      } else if (job.next === null && !this.db.one(
        "SELECT 1 FROM runs WHERE job_id = ? AND source = 'scheduled' AND finished IS NULL", job.id)) {
        const next = nextSchedule(schedule, now);
        if (next !== null) this.db.write('UPDATE jobs SET next = ? WHERE id = ?', next, job.id);
      }
    }
  }
  cancelUnstarted(id: string, now: number) {
    const cancelled = this.db.write(`UPDATE runs SET state = 'cancelled', finished = ? WHERE job_id = ? AND finished IS NULL
      AND id IN (SELECT run_id FROM pending WHERE lease IS NULL)`, now, id);
    if (cancelled) this.db.invalidateCleanup();
    this.db.write('DELETE FROM pending WHERE run_id IN (SELECT id FROM runs WHERE job_id = ? AND finished IS NOT NULL)', id);
  }
  private stageDue(now: number, capacity: number, settings: Settings, allowRetry: boolean) {
    if (capacity === 0) return;
    const queued = this.db.value(`SELECT COUNT(*) AS value FROM (
      SELECT 1 FROM pending WHERE lease IS NULL AND due <= ? AND (? OR attempt = 1) LIMIT ?
    )`, now, Number(allowRetry), capacity);
    let available = capacity - queued;
    if (available <= 0) return;
    const due = this.db.rows<JobRow>(`SELECT j.* FROM jobs j WHERE ${eligibleJobs} AND j.next <= ? ORDER BY j.next LIMIT 25`, now);
    for (const job of due) {
      let once = false;
      try {
        const { schedule, missed } = this.db.config(job);
        once = schedule.kind.type === 'once';
        const permitted = meetsMinimumInterval(schedule, settings.minInterval, now);
        const random = schedule.kind.type === 'random';
        const scheduled = job.next!;
        const withinBounds = schedule.end == null || schedule.end > now;
        // Eligibility is decided against the newest occurrence at or after the stored slot.
        let occurrence: number | null = null;
        if (permitted && withinBounds) {
          const latest = random ? scheduled : scheduleInfo(schedule, scheduled - 1, 0, now).latest;
          if (latest !== null && (now - latest < GRACE_MS || missed === 'latest')) occurrence = latest;
        }
        if (occurrence != null) {
          this.enqueue(job, 'scheduled', occurrence, now);
          available--;
        } else if (once) {
          // An undispatched one-time occurrence is recorded as missed rather than silently completed.
          this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished, reason)
            VALUES (?, ?, ?, ?, 'scheduled', ?, 'cancelled', ?, 'Missed while the scheduler was inactive')
            ON CONFLICT(job_id, revision, source, scheduled) DO NOTHING`,
            crypto.randomUUID(), job.id, job.name, job.execution_revision, scheduled, now);
        }
        // Random jobs draw their following slot only after this scheduled run settles.
        const next = permitted && (!random || occurrence === null) ? nextSchedule(schedule, now) : null;
        this.db.write('UPDATE jobs SET next = ?, completed = MAX(completed, ?) WHERE id = ?', next,
          once && occurrence == null ? 1 : 0, job.id);
      } catch {
        // A persisted schedule the engine cannot evaluate (for example a one-time slot at or after
        // its end) must not roll back the whole alarm transaction forever and starve every other
        // job. Quarantine only this row: stop scheduling it and retire a one-time job.
        this.db.write('UPDATE jobs SET next = NULL, completed = MAX(completed, ?) WHERE id = ?', once ? 1 : 0, job.id);
      }
      if (available <= 0) break;
    }
  }
  private claim(now: number, limit: number, jobLimit: number, budget: number, saveWriteMode: boolean,
      allowance: ReturnType<Queue['allowance']>): Work[] {
    const work: Work[] = [];
    let { retries, deliveries, writes } = allowance;
    let maintenance: Set<string> | undefined;
    let defaultPolicy: NotificationPolicy | undefined;
    const own = this.db.get('hostname', '');
    // Pick both work types by deadline so a busy job queue cannot starve notifications.
    const rows = this.db.rows<{ id: string; kind: 'run' | 'notification'; due: number; attempt: number }>(`
      SELECT run_id AS id, 'run' AS kind, due, attempt FROM (
        SELECT run_id, due, attempt FROM pending WHERE lease IS NULL AND due <= ? AND (? OR attempt = 1) ORDER BY due LIMIT ?
      )
      UNION ALL SELECT id, 'notification', due, 0 FROM deliveries WHERE finished IS NULL AND lease IS NULL AND due <= ? AND ?
      ORDER BY due, kind LIMIT ?`, now, Number(retries > 0), jobLimit, now, Number(deliveries > 0 && writes >= DELIVERY_WRITE_COST), limit);
    for (const item of rows) {
      const cost = item.kind === 'run' ? RUN_COST : DELIVERY_COST;
      if (cost > budget) continue;
      const lease = crypto.randomUUID();
      if (item.kind === 'notification') {
        if (!deliveries || writes < DELIVERY_WRITE_COST) continue;
        const delivery = this.db.one<QueuedDelivery & { subject: string | null; event: string }>(
          'SELECT d.*, r.job_id AS subject, r.job_name AS subject_name, r.state AS run_state, r.revision AS run_revision FROM deliveries d LEFT JOIN runs r ON r.id = d.run_id WHERE d.id = ?', item.id)!;
        const suppressed = (reason: string) => {
          this.db.write('UPDATE deliveries SET finished = ?, error = ? WHERE id = ?', now, reason, item.id);
          this.db.invalidateCleanup(now);
        };
        // Validate queued deliveries against the current event generation, destination and policy.
        let subject = delivery.subject;
        let heartbeat = delivery.run_state === 'heartbeat';
        if (delivery.event_id) {
          const transition = this.db.one<{ subject: string; kind: string; sequence: number }>(
            'SELECT subject, kind, sequence FROM monitor_transitions WHERE id = ?', delivery.event_id);
          if (!transition || this.db.one(
            'SELECT 1 FROM monitor_transitions WHERE subject = ? AND sequence > ? LIMIT 1', transition.subject, transition.sequence)) {
            suppressed('Alert superseded by a newer monitor event');
            continue;
          }
          subject = transition.subject;
          heartbeat = transition.kind === 'heartbeat';
        }
        const job = subject && !heartbeat ? this.db.job(subject) : undefined;
        if (delivery.event_id && !heartbeat && !job) {
          suppressed('Job was removed');
          continue;
        }
        const target = this.db.one<{ encrypted: string; revision: number }>(
          'SELECT encrypted, revision FROM notifications WHERE id = ?', delivery.target);
        if (!target) {
          suppressed('Notification removed');
          continue;
        }
        if (delivery.target_revision != null && delivery.target_revision !== target.revision) {
          suppressed('Notification destination changed');
          continue;
        }
        // An alert from an old execution generation is stale: the run that produced it no longer
        // describes the current job configuration, so it must not reach the new destination (M5).
        if (job && delivery.run_revision != null && job.execution_revision !== delivery.run_revision) {
          suppressed('Alert superseded by a new job configuration');
          continue;
        }
        if (subject && heartbeat) {
          const allowed = this.monitoring.heartbeatDeliveryAllowed(subject, delivery.target, delivery.event,
            defaultPolicy ??= this.db.notificationDefaults());
          if (allowed !== true) {
            suppressed(allowed === null ? 'Heartbeat is not active' : 'Notification policy changed');
            continue;
          }
        } else if (job) {
          const config = this.db.config(job);
          const policy = config.notificationMode === 'default' ? defaultPolicy ??= this.db.notificationDefaults() : config;
          if (config.notificationMode === 'off' || !policy.notificationIds.includes(delivery.target) ||
              !policy.events.some(event => event === delivery.event)) {
            suppressed('Notification policy changed');
            continue;
          }
        }
        if (delivery.subject && (maintenance ??= this.monitoring.activeMaintenanceSubjects(now)).has(delivery.subject)) {
          // Preserve failed alerts suppressed by a window so maintenance end can reassess them,
          // only when this is still the latest transition for the subject.
          if (delivery.event_id && (delivery.event === 'failure' || delivery.event === 'repeated') &&
              this.db.one('SELECT 1 FROM monitor_transitions WHERE id = ? AND subject = ?', delivery.event_id, delivery.subject) &&
              this.db.one('SELECT 1 FROM monitor_transitions WHERE subject = ? AND id = ? AND sequence = (SELECT MAX(sequence) FROM monitor_transitions WHERE subject = ?)',
                delivery.subject, delivery.event_id, delivery.subject)) {
            if (this.db.one('SELECT 1 FROM heartbeats WHERE id = ? AND state = ?', delivery.subject, 'overdue')) {
              this.db.write('UPDATE heartbeats SET pending_failure_id = ? WHERE id = ?', delivery.event_id, delivery.subject);
            } else {
              this.db.write('UPDATE jobs SET pending_failure_id = ? WHERE id = ? AND deleted = 0 AND failures > 0',
                delivery.event_id, delivery.subject);
            }
          }
          suppressed('Suppressed by maintenance');
          continue;
        }
        this.db.write('UPDATE deliveries SET lease = ?, lease_until = ?, tries = tries + 1 WHERE id = ?', lease, now + LEASE_MS, item.id);
        work.push({ type: item.kind, delivery, lease, payload: target.encrypted, own });
        deliveries--;
        writes -= DELIVERY_WRITE_COST;
        budget -= cost;
        continue;
      }
      if (writes < allowance.runCost || (item.attempt > 1 && !retries)) continue;
      const row = this.db.one<Omit<RunRow, 'attempt' | 'due' | 'lease' | 'lease_until'>>('SELECT * FROM runs WHERE id = ?', item.id)!;
      const run = { ...row, attempt: item.attempt, due: item.due, lease: null, lease_until: null };
      const job = this.db.job(run.job_id);
      const payload = this.db.encrypted(run.job_id);
      const end = job ? this.db.config(job).schedule.end : null;
      if (!job || run.revision !== job.execution_revision || !payload) {
        this.finishRun(run, failed('Run expired or was replaced', false, 'cancelled'), now);
        continue;
      }
      if (run.source === 'scheduled' && end != null && now >= end) {
        this.finishExpired(run, now);
        continue;
      }
      this.db.write('UPDATE pending SET lease = ?, lease_until = ?, lease_started = NULL WHERE run_id = ?', lease, now + LEASE_MS, run.id);
      if (!saveWriteMode) {
        this.db.write(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, drift, attempt, method, outcome)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`, crypto.randomUUID(), run.id, run.job_id, run.job_name, run.source,
          run.scheduled, now, now - run.scheduled, run.attempt, job.method);
      }
      work.push({ type: item.kind, run, lease, payload, started: now, recorded: !saveWriteMode, own });
      if (item.attempt > 1) retries--;
      writes -= allowance.runCost;
      budget -= cost;
    }
    this.db.reserveDispatch(now, work.filter(item => item.type === 'run').length,
      allowance.retries - retries, allowance.deliveries - deliveries, allowance.runCost, DELIVERY_WRITE_COST);
    return work;
  }
  private finishExpired(run: RunRow, now: number) {
    const job = this.db.job(run.job_id);
    // A scheduled one-time occurrence that expired before any dispatch mirrors stageDue's missed
    // bookkeeping instead of leaving the job enabled with no outcome (L4).
    if (job && run.source === 'scheduled' && run.attempt === 1 && this.db.config(job).schedule.kind.type === 'once') {
      this.db.write('DELETE FROM pending WHERE run_id = ?', run.id);
      this.db.write(`UPDATE runs SET state = 'cancelled', finished = ?, reason = 'Missed while the scheduler was inactive',
        attempts = 0 WHERE id = ?`, now, run.id);
      this.db.write('UPDATE jobs SET next = NULL, completed = 1 WHERE id = ?', job.id);
      this.db.invalidateCleanup(now);
      return;
    }
    const last = this.db.one<{ outcome: 'failure' | 'interrupted'; status: number | null }>(
      "SELECT outcome, status FROM attempts WHERE run_id = ? AND outcome IN ('failure', 'interrupted') ORDER BY attempt DESC LIMIT 1", run.id);
    this.finishRun(run, last ? { ...failed('Retry window expired', false, last.outcome), status: last.status }
      : failed('Run expired', false, 'cancelled'), now);
    this.db.write("UPDATE attempts SET readiness = 'not_ready' WHERE run_id = ? AND attempt = ? AND readiness = 'retrying'",
      run.id, run.attempt - 1);
    this.db.write(`UPDATE runs SET readiness = 'not_ready' WHERE id = ? AND EXISTS (
      SELECT 1 FROM attempts WHERE run_id = ? AND readiness = 'not_ready')`, run.id, run.id);
  }
  private finishRun(run: RunRow, result: Result, now: number, config?: RequestConfig, responseMs: number | null = null,
    dispatched = Math.max(0, run.attempt - 1)) {
    const job = this.db.job(run.job_id);
    const current = job && job.execution_revision === run.revision;
    const jobConfig = job && this.db.config(job);
    // A retry needs the same consent as a live request: a stable idempotency key is not consent
    // because receivers may ignore it (H1).
    const mayRetry = result.retryable && !!config &&
      (!writeRequestMethod(config.method) || effectiveRetryWrites(config));
    if (current && jobConfig && config && mayRetry && requestTimingInRange(config.retries, requestRetryCountBounds) && run.attempt <= config.retries) {
      const due = now + retryDelay(config.delay, run.attempt, config.exponential, result.retryAfter ?? null);
      if (run.source === 'manual' || jobConfig.schedule.end == null || due < jobConfig.schedule.end) {
        this.db.write('UPDATE pending SET due = ?, attempt = attempt + 1, lease = NULL, lease_until = NULL WHERE run_id = ?', due, run.id);
        return true;
      }
    }
    this.db.write('DELETE FROM pending WHERE run_id = ?', run.id);
    const superseded = job !== undefined && job.execution_revision !== run.revision;
    this.db.write(`UPDATE runs SET state = ?, finished = ?, response_ms = ?, attempts = ?,
      reason = CASE WHEN ? = 1 THEN 'Superseded by a new job configuration' ELSE reason END WHERE id = ?`,
      result.outcome, now, responseMs, dispatched, Number(superseded), run.id);
    // Ending a run can make its earlier attempts eligible for retention.
    this.db.invalidateCleanup(run.attempt > 1 ? run.scheduled : now);
    if (!current || !jobConfig || result.outcome === 'cancelled') return false;
    const once = jobConfig.schedule.kind.type === 'once';
    const complete = Number(run.source === 'scheduled' && once);
    let next = job.next;
    if (run.source === 'scheduled' && job.enabled && !once) {
      // Settling recurring work restores an anchored future slot cleared while the run was live.
      if (jobConfig.schedule.kind.type === 'random' || next === null) {
        next = meetsMinimumInterval(jobConfig.schedule, this.db.settings().minInterval, now)
          ? nextSchedule(jobConfig.schedule, now) : null;
      }
    }
    if (result.outcome === 'interrupted') {
      // Delivery is unknown, not a confirmed endpoint failure: no failure streak, incident or alert (R11).
      this.db.write('UPDATE jobs SET next = ?, last = ?, completed = MAX(completed, ?) WHERE id = ?',
        next, 'interrupted', complete, job.id);
      return false;
    }
    const succeeded = result.outcome === 'success';
    const failures = succeeded ? 0 : job.failures + 1;
    // An interrupted run means delivery is unknown, not a failure, so it preserves the prior
    // success streak; it never counts as a success itself (R11).
    const priorSuccesses = job.last === 'success' || job.last === 'interrupted' ? job.successes ?? 0 : 0;
    // Reset a stale success streak left by rollback when the previous finalized run was not a success.
    const successes = succeeded ? priorSuccesses + 1 : 0;
    const clearPending = succeeded ? 1 : 0;
    if (next !== job.next) {
      this.db.write(`UPDATE jobs SET next = ?, failures = ?, successes = ?, last = ?, completed = MAX(completed, ?),
        pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END WHERE id = ?`,
        next, failures, successes, result.outcome, complete, clearPending, job.id);
    } else if (failures !== job.failures || successes !== (job.successes ?? 0) || result.outcome !== job.last ||
        complete > job.completed || (succeeded && job.pending_failure_id)) {
      this.db.write(`UPDATE jobs SET failures = ?, successes = ?, last = ?, completed = MAX(completed, ?),
        pending_failure_id = CASE WHEN ? = 1 THEN NULL ELSE pending_failure_id END WHERE id = ?`,
        failures, successes, result.outcome, complete, clearPending, job.id);
    }
    const monitor = this.monitoring.jobMonitor(job.id, jobConfig);
    const recoveredIncident = monitor.enabled && this.monitoring.incident(job.id, job.name, failures, now, monitor, successes);
    const notifyOff = jobConfig.notificationMode === 'off';
    const policy = jobConfig.notificationMode === 'default' ? this.db.notificationDefaults() : jobConfig;
    const recoveryThreshold = monitor.enabled ? monitor.recoveryThreshold : 1;
    const recovering = succeeded && successes >= recoveryThreshold &&
      (recoveredIncident || this.monitoring.jobFailurePending(job));
    const events: ('failure' | 'repeated' | 'recovery')[] = [];
    if (!notifyOff) {
      if (failures) events.push('failure');
      // Exactly at the threshold: one `repeated` per failure episode. `failures` resets on a
      // confirmed success, so `===` cannot fire again for later failures in the same episode.
      // Maintenance reevaluation deliberately keeps `>=` (repeatedFailure) because it only runs
      // at window end and dedupes per transition event id, so a row that missed the exact
      // threshold while suppressed still gets its one `repeated`.
      if (failures && failures === policy.threshold) events.push('repeated');
      if (recovering) events.push('recovery');
    }
    const transitionEvent = failures ? 'failure' : recovering ? 'recovery' : null;
    if (!transitionEvent) return false;
    const deliverable = !notifyOff && !!policy.notificationIds.length && events.some(event => policy.events.includes(event));
    const transition = this.monitoring.recordTransition(job.id, 'job', transitionEvent,
      transitionEvent === 'recovery' ? job.name + ' recovered' : job.name + ' failed' +
        (result.status ? ' (HTTP ' + result.status + ')' : ''), now, run.id);
    if (deliverable && this.monitoring.inMaintenance(job.id, now)) {
      // Evaluate suppressed alerts again when the maintenance window ends (M02/CB14).
      if (failures) this.db.write('UPDATE jobs SET pending_failure_id = ? WHERE id = ?', transition.id, job.id);
      return false;
    }
    if (!deliverable) return false;
    const includeErrorLogs = this.db.settings().notifyErrorLogs;
    const errorLines: string[] = [];
    if (includeErrorLogs) {
      if (result.error) errorLines.push('Error: ' + result.error.slice(0, 300));
      if (result.preview) errorLines.push('Response: ' + result.preview.slice(0, 500));
    }
    const errorSuffix = errorLines.length ? '\n' + errorLines.join('\n') : '';
    for (const event of events) {
      if (!policy.events.includes(event)) continue;
      const base = event === 'recovery' ? job.name + ' recovered' : event === 'repeated' ?
        job.name + ' has failed ' + failures + ' times in a row' : job.name + ' failed' + (result.status ? ' (HTTP ' + result.status + ')' : '');
      const message = event === 'recovery' ? base : base + errorSuffix;
      this.monitoring.deliver(run.id, policy, event, message, now, transition.id);
    }
    return false;
  }
  private finishAttempt(run: RunRow, lease: string, result: Result, now: number, config?: RequestConfig,
    claimed?: { started: number; recorded: boolean }) {
    const pending = this.db.one<{ lease: string; lease_until: number; lease_started: number | null }>(
      'SELECT lease, lease_until, lease_started FROM pending WHERE run_id = ?', run.id);
    if (pending?.lease !== lease) return;
    const stored = claimed ? undefined : this.db.one<{ started: number }>(
      'SELECT started FROM attempts WHERE run_id = ? AND attempt = ?', run.id, run.attempt);
    const saved = claimed?.recorded ?? !!stored;
    const started = claimed?.started ?? stored?.started ?? pending.lease_started ?? pending.lease_until - LEASE_MS;
    const retrying = this.finishRun(run, result, now, config,
      result.status === null ? null : Math.max(0, now - started), run.attempt);
    const readiness = !config?.wake ? null : result.outcome === 'success' ? 'ready' : retrying ? 'retrying' : 'not_ready';
    if (!retrying && readiness) this.db.write('UPDATE runs SET readiness = ? WHERE id = ?', readiness, run.id);
    if (this.db.settings().saveWriteMode && (result.outcome === 'success' || result.outcome === 'cancelled')) {
      if (saved) this.db.write('DELETE FROM attempts WHERE run_id = ? AND attempt = ?', run.id, run.attempt);
      return;
    }
    const first = readiness === 'ready' ? this.db.one<{ started: number | null }>(
      'SELECT MIN(started) AS started FROM attempts WHERE run_id = ?', run.id)?.started : null;
    const elapsed = readiness === 'ready' ? now - (first ?? started) : null;
    if (saved) {
      this.db.write(`UPDATE attempts SET finished = ?, duration = ?, status = ?, outcome = ?, preview = ?, error = ?,
        readiness = ?, ready_elapsed = ? WHERE run_id = ? AND attempt = ?`,
        now, now - started, result.status, result.outcome, result.preview, result.error, readiness, elapsed, run.id, run.attempt);
    } else {
      this.db.write(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, drift, attempt, finished,
        duration, status, outcome, preview, error, readiness, ready_elapsed, method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        crypto.randomUUID(), run.id, run.job_id, run.job_name, run.source, run.scheduled, started, started - run.scheduled,
        run.attempt, now, now - started, result.status, result.outcome, result.preview, result.error, readiness, elapsed, config?.method ?? null);
    }
  }
  private finishDelivery(delivery: DeliveryRow, lease: string, error: string | null, now: number) {
    const retry = error && delivery.tries < 1;
    this.db.write('UPDATE deliveries SET lease = NULL, lease_until = NULL, due = ?, finished = ?, error = ? WHERE id = ? AND lease = ?',
      now + 30000, retry ? null : now, error, delivery.id, lease);
    if (!retry) this.db.invalidateCleanup(now);
  }
  private async recover(now: number) {
    const expired = this.db.rows<RunRow>(`SELECT ${runColumns} FROM pending p JOIN runs r ON r.id = p.run_id
      WHERE p.lease IS NOT NULL AND p.lease_until <= ? LIMIT 15`, now);
    for (const run of expired) {
      const payload = this.db.encrypted(run.job_id);
      const config = payload ? await decryptRequest(payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined) : undefined;
      await this.change(() => this.finishAttempt(run, run.lease!, failed('Execution interrupted. Delivery is unknown.', true, 'interrupted'),
        now, config));
    }
    const deliveries = this.db.rows<DeliveryRow>(`SELECT id, target, message, lease, tries - 1 AS tries FROM deliveries
      WHERE finished IS NULL AND lease IS NOT NULL AND lease_until <= ? LIMIT 15`, now);
    if (deliveries.length) await this.change(() => {
      for (const delivery of deliveries) this.finishDelivery(delivery, delivery.lease!, 'Notification delivery interrupted', now);
    });
  }
  private async perform(work: Work, settings: Settings) {
    if (work.type === 'run') {
      const config = await decryptRequest(work.payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined);
      const leaseMs = config ? httpTimeout(config) + LEASE_PADDING_MS : LEASE_MS;
      if (leaseMs > LEASE_MS) {
        const extended = await this.change(() => this.db.write(
          'UPDATE pending SET lease_until = ?, lease_started = ? WHERE run_id = ? AND lease = ?',
          Date.now() + leaseMs, work.started, work.run.id, work.lease), false);
        if (!extended) return;
      }
      const endpoint = this.env.CRONCOIL_PROXY_RELAY_URL;
      const token = this.env.CRONCOIL_PROXY_RELAY_TOKEN;
      const result = config ? await executeHttp(config, work.run.id, settings.allowlist, work.own,
        endpoint && token ? { endpoint, token } : undefined)
        : failed('Saved request could not be decrypted', false);
      await this.change(() => this.finishAttempt(work.run, work.lease, result, Date.now(), config, work));
    } else {
      const config = await decrypt<Notification>(work.payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined);
      const result = config ? await notify(config, work.delivery.message, settings.allowlist, work.own, {
        event: work.delivery.event ?? 'notification',
        eventId: work.delivery.event_id ?? null,
        subject: work.delivery.subject ?? null,
        subjectType: work.delivery.run_state === 'heartbeat' ? 'heartbeat' : 'job',
        subjectName: work.delivery.subject_name ?? null,
        timestamp: Date.now(),
      }) : { error: 'Saved notification could not be decrypted' };
      await this.change(() => this.finishDelivery(work.delivery, work.lease, result.error, Date.now()));
    }
  }
  async alarm() {
    const dispatchUntil = Date.now() + ALARM_DISPATCH_MS;
    await this.recover(Date.now());
    this.db.storage.transactionSync(() => this.db.refreshRunRollup(Date.now(), this.db.settings().retention));
    const active = new Set<Promise<void>>();
    let budget = EXTERNAL_BUDGET;
    let failed = false;
    try {
      for (;;) {
        const changed = new Promise<void>(resolve => { this.wake = resolve; });
        const { work, settings } = await this.change(() => {
          const now = Date.now();
          const settings = this.db.settings();
          this.monitoring.expireHeartbeats(now);
          this.monitoring.reevaluateMaintenance(now);
          for (const run of this.db.rows<RunRow>(`SELECT ${runColumns} ${expiringRuns} AND ${scheduleEnd} <= ?`, now)) {
            this.finishExpired(run, now);
          }
          this.db.cleanup(now, settings.retention);
          const slots = now < dispatchUntil ? Math.max(0, settings.concurrency - active.size) : 0;
          const allowance = this.allowance(settings, now);
          const jobLimit = Math.min(allowance.budget.remaining, slots, Math.floor(budget / RUN_COST));
          this.stageDue(now, jobLimit, settings, allowance.retries > 0);
          return { work: this.claim(now, slots, jobLimit, budget, settings.saveWriteMode, allowance), settings };
        }, false);
        for (const item of work) {
          budget -= item.type === 'run' ? RUN_COST : DELIVERY_COST;
          const task = this.perform(item, settings).catch(() => { failed = true; }).finally(() => {
            active.delete(task);
            this.wake?.();
          });
          active.add(task);
        }
        if (failed || budget < DELIVERY_COST || Date.now() >= dispatchUntil) {
          await Promise.all(active);
          break;
        }
        if (!active.size) break;
        const now = Date.now();
        const next = Math.min(dispatchUntil,
          active.size < settings.concurrency ? this.dueAt(settings, now, budget >= RUN_COST) : Infinity);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (Number.isFinite(next)) {
            // WebIDL converts the delay to a signed long: above 2^31-1 ms it overflows to 1 ms and
            // a far-future deadline becomes a hot loop. Not reproduced in workerd; cheap guard (R3).
            const delay = Math.min(2 ** 31 - 1, Math.max(5, next - now));
            await Promise.race([changed, new Promise<void>(resolve => { timer = setTimeout(resolve, delay); })]);
          } else await changed;
        } finally { clearTimeout(timer); }
      }
    } catch (error) {
      // A failed claim transaction must not leave in-flight executions unsupervised (R2).
      await Promise.allSettled(active);
      throw error;
    } finally { this.wake = undefined; }
    if (failed) throw new Error('Execution finalization failed');
  }
}
