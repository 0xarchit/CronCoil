import type { Notification, RequestConfig, Settings } from '../src/model';
import { decrypt } from './crypto';
import { backoff, nextSchedule, scheduleInfo } from './engine';
import type { Env } from './env';
import { executeHttp, failed, notify, type Result } from './http';
import { DAY, Store, utcDay, type DeliveryRow, type JobRow, type RunRow } from './storage';
import { meetsMinimumInterval } from './validation';

const LEASE_MS = 45000;
const GRACE_MS = 60000;
const EXTERNAL_BUDGET = 45;
const runColumns = 'r.*, p.due, p.attempt, p.lease, p.lease_until';
const eligibleJobs = `j.enabled = 1 AND j.deleted = 0 AND j.next IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id AND r.finished IS NULL)`;

type Work = { type: 'run'; run: RunRow; lease: string; payload: string; started: number; own: string }
  | { type: 'notification'; delivery: DeliveryRow; lease: string; payload: string; own: string };

export class Queue {
  constructor(private db: Store, private env: Env) {}

  private remaining(settings: Settings, now: number) {
    const attempts = this.db.attemptsToday(now);
    return Math.max(0, settings.dailyAttempts - attempts.attempts);
  }
  async change<T>(commit: () => T): Promise<T> {
    return this.db.storage.transaction(async () => {
      const result = commit();
      await this.rearm();
      return result;
    });
  }
  async rearm() {
    const now = Date.now();
    const settings = this.db.settings();
    const next = this.db.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT MIN(j.next) AS at FROM jobs j WHERE ${eligibleJobs}
      UNION ALL SELECT MIN(due) FROM pending WHERE lease IS NULL
    )`)?.at ?? null;
    const notification = this.db.one<{ at: number | null }>(
      'SELECT MIN(due) AS at FROM deliveries WHERE finished IS NULL AND lease IS NULL')?.at ?? null;
    const lease = this.db.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT MIN(lease_until) AS at FROM pending WHERE lease IS NOT NULL
      UNION ALL SELECT MIN(lease_until) FROM deliveries WHERE finished IS NULL AND lease IS NOT NULL
    )`)?.at ?? null;
    const oldest = this.db.one('SELECT 1 FROM jobs WHERE enabled = 1 AND deleted = 0 AND next IS NOT NULL LIMIT 1')
      ? this.db.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
          SELECT MIN(finished) AS at FROM attempts UNION ALL SELECT MIN(finished) FROM runs
          UNION ALL SELECT MIN(finished) FROM deliveries
        )`)?.at : null;
    const housekeeping = oldest == null ? Infinity : Math.max(oldest + settings.retention * DAY + 1, this.db.get('cleanupAt', 0));
    const executable = next === null ? Infinity : this.remaining(settings, now) > 0 ? next : Math.max(next, utcDay(now) + DAY);
    const at = Math.min(executable, notification ?? Infinity, lease ?? Infinity, housekeeping);
    const alarm = await this.db.storage.getAlarm();
    if (!Number.isFinite(at)) {
      if (alarm !== null) await this.db.storage.deleteAlarm();
    } else if (alarm !== Math.max(now + 5, at) && !(alarm !== null && alarm <= now + 5 && at <= now + 5)) {
      await this.db.storage.setAlarm(Math.max(now + 5, at));
    }
  }
  enqueue(job: JobRow, source: RunRow['source'], scheduled: number, due: number) {
    const id = crypto.randomUUID();
    const inserted = this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, revision, source, scheduled) DO NOTHING`,
      id, job.id, job.name, job.revision, source, scheduled, 'queued');
    if (inserted) {
      this.db.write('INSERT INTO pending (run_id, due, attempt) VALUES (?, ?, 1)', id, due);
      return id;
    }
    return this.db.one<{ id: string }>('SELECT id FROM runs WHERE job_id = ? AND revision = ? AND source = ? AND scheduled = ?',
      job.id, job.revision, source, scheduled)!.id;
  }
  cancelUnstarted(id: string, now: number) {
    this.db.write(`UPDATE runs SET state = 'cancelled', finished = ? WHERE job_id = ? AND finished IS NULL
      AND id IN (SELECT run_id FROM pending WHERE lease IS NULL)`, now, id);
    this.db.write('DELETE FROM pending WHERE run_id IN (SELECT id FROM runs WHERE job_id = ? AND finished IS NOT NULL)', id);
  }
  private stageDue(now: number, capacity: number, settings: Settings) {
    if (capacity === 0) return;
    const queued = this.db.value(`SELECT (SELECT COUNT(*) FROM pending WHERE lease IS NULL AND due <= ?) +
      (SELECT COUNT(*) FROM deliveries WHERE finished IS NULL AND lease IS NULL AND due <= ?) AS value`, now, now);
    let available = capacity - queued;
    if (available <= 0) return;
    const due = this.db.rows<JobRow>(`SELECT j.* FROM jobs j WHERE ${eligibleJobs} AND j.next <= ? ORDER BY j.next LIMIT 25`, now);
    for (const job of due) {
      const { schedule, missed } = this.db.config(job);
      const permitted = meetsMinimumInterval(schedule, settings.minInterval);
      const random = schedule.kind.type === 'random';
      const scheduled = job.next!;
      const stale = now - scheduled >= GRACE_MS;
      const withinBounds = schedule.end == null || schedule.end > now;
      const occurrence = !permitted || !withinBounds ? null : !stale ? scheduled :
        missed === 'latest' ? (random ? scheduled : scheduleInfo(schedule, scheduled - 1, 0, now).latest) : null;
      if (occurrence != null) {
        this.enqueue(job, 'scheduled', occurrence, now);
        available--;
      }
      // Random jobs draw their following slot only after this scheduled run settles.
      const next = permitted && (!random || occurrence === null) ? nextSchedule(schedule, now) : null;
      this.db.write('UPDATE jobs SET next = ?, completed = MAX(completed, ?) WHERE id = ?', next,
        schedule.kind.type === 'once' && occurrence == null ? 1 : 0, job.id);
      if (available <= 0) break;
    }
  }
  private claim(now: number, limit: number, jobLimit: number): Work[] {
    const work: Work[] = [];
    const own = this.db.get('hostname', '');
    // Pick both work types by deadline so a busy job queue cannot starve notifications.
    const rows = this.db.rows<{ id: string; kind: 'run' | 'notification' }>(`
      SELECT run_id AS id, 'run' AS kind, due FROM (
        SELECT run_id, due FROM pending WHERE lease IS NULL AND due <= ? ORDER BY due LIMIT ?
      )
      UNION ALL SELECT id, 'notification', due FROM deliveries WHERE finished IS NULL AND lease IS NULL AND due <= ?
      ORDER BY due, kind LIMIT ?`, now, jobLimit, now, limit);
    for (const item of rows) {
      const lease = crypto.randomUUID();
      if (item.kind === 'notification') {
        const delivery = this.db.one<DeliveryRow>('SELECT * FROM deliveries WHERE id = ?', item.id)!;
        const target = this.db.one<{ encrypted: string }>('SELECT encrypted FROM notifications WHERE id = ?', delivery.target);
        if (!target) {
          this.db.write('UPDATE deliveries SET finished = ?, error = ? WHERE id = ?', now, 'Notification removed', item.id);
          continue;
        }
        this.db.write('UPDATE deliveries SET lease = ?, lease_until = ?, tries = tries + 1 WHERE id = ?', lease, now + LEASE_MS, item.id);
        work.push({ type: item.kind, delivery, lease, payload: target.encrypted, own });
        continue;
      }
      const run = this.db.one<RunRow>(`SELECT ${runColumns} FROM runs r JOIN pending p ON p.run_id = r.id WHERE r.id = ?`, item.id)!;
      const job = this.db.job(run.job_id);
      const payload = this.db.encrypted(run.job_id);
      const end = job ? this.db.config(job).schedule.end : null;
      if (!job || run.revision !== job.revision || !payload || (run.source === 'scheduled' && end != null && now >= end)) {
        this.finishRun(run, failed('Run expired or was replaced', false, 'cancelled'), now);
        continue;
      }
      this.db.write('UPDATE pending SET lease = ?, lease_until = ? WHERE run_id = ?', lease, now + LEASE_MS, run.id);
      this.db.write(`INSERT INTO attempts (id, run_id, job_id, job_name, source, scheduled, started, drift, attempt, outcome)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`, crypto.randomUUID(), run.id, run.job_id, run.job_name, run.source,
        run.scheduled, now, now - run.scheduled, run.attempt);
      work.push({ type: item.kind, run, lease, payload, started: now, own });
    }
    this.db.addAttempts(now, work.filter(item => item.type === 'run').length);
    return work;
  }
  private finishRun(run: RunRow, result: Result, now: number, config?: RequestConfig) {
    const job = this.db.job(run.job_id);
    const current = job && job.revision === run.revision;
    const jobConfig = job && this.db.config(job);
    if (current && jobConfig && config && result.retryable && run.attempt <= config.retries) {
      const due = now + backoff(config.delay, run.attempt, config.exponential);
      if (run.source === 'manual' || jobConfig.schedule.end == null || due < jobConfig.schedule.end) {
        this.db.write('UPDATE pending SET due = ?, attempt = attempt + 1, lease = NULL, lease_until = NULL WHERE run_id = ?', due, run.id);
        return true;
      }
    }
    this.db.write('DELETE FROM pending WHERE run_id = ?', run.id);
    this.db.write('UPDATE runs SET state = ?, finished = ? WHERE id = ?', result.outcome, now, run.id);
    if (!current || !jobConfig || result.outcome === 'cancelled') return false;
    const failures = result.outcome === 'success' ? 0 : job.failures + 1;
    const complete = Number(run.source === 'scheduled' && jobConfig.schedule.kind.type === 'once');
    if (run.source === 'scheduled' && jobConfig.schedule.kind.type === 'random' && job.enabled) {
      const next = meetsMinimumInterval(jobConfig.schedule, this.db.settings().minInterval)
        ? nextSchedule(jobConfig.schedule, now) : null;
      this.db.write('UPDATE jobs SET next = ? WHERE id = ?', next, job.id);
    }
    this.db.write('UPDATE jobs SET failures = ?, last = ?, completed = MAX(completed, ?) WHERE id = ?',
      failures, result.outcome, complete, job.id);
    if (jobConfig.notificationMode === 'off') return false;
    const policy = jobConfig.notificationMode === 'default' ? this.db.notificationDefaults() : jobConfig;
    if (!policy.notificationIds.length) return false;
    const events: ('failure' | 'repeated' | 'recovery')[] = [];
    if (failures) events.push('failure');
    if (failures === policy.threshold) events.push('repeated');
    if (!failures && job.failures) events.push('recovery');
    for (const event of events) {
      if (!policy.events.includes(event)) continue;
      const message = event === 'recovery' ? job.name + ' recovered' : event === 'repeated' ?
        job.name + ' has failed ' + failures + ' times in a row' : job.name + ' failed' + (result.status ? ' (HTTP ' + result.status + ')' : '');
      for (const target of policy.notificationIds) {
        this.db.write('INSERT OR IGNORE INTO deliveries (id, run_id, target, event, message, due) VALUES (?, ?, ?, ?, ?, ?)',
          run.id + ':' + target + ':' + event, run.id, target, event, message, now);
      }
    }
    return false;
  }
  private finishAttempt(run: RunRow, lease: string, result: Result, now: number, config?: RequestConfig) {
    if (this.db.one<{ lease: string }>('SELECT lease FROM pending WHERE run_id = ?', run.id)?.lease !== lease) return;
    const retrying = this.finishRun(run, result, now, config);
    const readiness = !config?.wake ? null : result.outcome === 'success' ? 'ready' : retrying ? 'retrying' : 'not_ready';
    const elapsed = readiness === 'ready' ? now - this.db.value('SELECT MIN(started) AS value FROM attempts WHERE run_id = ?', run.id) : null;
    this.db.write(`UPDATE attempts SET finished = ?, duration = ? - started, status = ?, outcome = ?, preview = ?, error = ?,
      readiness = ?, ready_elapsed = ? WHERE run_id = ? AND attempt = ?`,
      now, now, result.status, result.outcome, result.preview, result.error, readiness, elapsed, run.id, run.attempt);
  }
  private finishDelivery(delivery: DeliveryRow, lease: string, error: string | null, now: number) {
    const retry = error && delivery.tries < 1;
    this.db.write('UPDATE deliveries SET lease = NULL, lease_until = NULL, due = ?, finished = ?, error = ? WHERE id = ? AND lease = ?',
      now + 30000, retry ? null : now, error, delivery.id, lease);
  }
  private async recover(now: number) {
    const expired = this.db.rows<RunRow>(`SELECT ${runColumns} FROM pending p JOIN runs r ON r.id = p.run_id
      WHERE p.lease IS NOT NULL AND p.lease_until <= ? LIMIT 15`, now);
    for (const run of expired) {
      const payload = this.db.encrypted(run.job_id);
      const config = payload ? await decrypt<RequestConfig>(payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined) : undefined;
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
      const config = await decrypt<RequestConfig>(work.payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined);
      const result = config ? await executeHttp(config, work.run.id, settings.allowlist, work.own)
        : failed('Saved request could not be decrypted', false);
      await this.change(() => this.finishAttempt(work.run, work.lease, result, Date.now(), config));
    } else {
      const config = await decrypt<Notification>(work.payload, this.env.CRONCOIL_ENCRYPTION_KEY).catch(() => undefined);
      const result = config ? await notify(config, work.delivery.message, settings.allowlist, work.own) :
        { error: 'Saved notification could not be decrypted' };
      await this.change(() => this.finishDelivery(work.delivery, work.lease, result.error, Date.now()));
    }
  }
  async alarm() {
    await this.recover(Date.now());
    const settings = this.db.settings();
    const work = await this.change(() => {
      const now = Date.now();
      this.db.cleanup(now, settings.retention);
      // Two DNS requests plus one fetch per hop, with at most three hops per job.
      const capacity = Math.min(settings.concurrency, Math.floor(EXTERNAL_BUDGET / 9));
      const jobLimit = Math.min(this.remaining(settings, now), capacity);
      this.stageDue(now, jobLimit, settings);
      return this.claim(now, capacity, jobLimit);
    });
    const results = await Promise.allSettled(work.map(item => this.perform(item, settings)));
    // Claims remain recoverable if an individual completion transaction failed.
    if (results.some(result => result.status === 'rejected')) throw new Error('Execution finalization failed');
  }
}
