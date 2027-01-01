import { defaultSettings, emptyNotificationDefaults, methods, type Analytics, type AnalyticsHistory, type Attempt, type Delivery, type DeliveryPage, type HistoryRange, type Job, type JobInput, type JobUsage, type NotificationPolicy, type QueueBudget, type RequestConfig, type RunEvidence, type RunHistoryPage, type RunOutcome, type Schedule, type SchedulerUsage, type Settings, type TimingBucket, type TimingSample, type TimingTrend } from '../src/model';
import { validCronExpression } from './cadence';
import { MAX_ALLOWLIST_HOSTS, MAX_STATUS_PAGES } from './limits';
import { meetsMinimumInterval } from './validation';

type Migration = string | ((db: Store) => void);
const migrations: Migration[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE sessions (digest TEXT PRIMARY KEY, csrf TEXT NOT NULL, generation TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE INDEX sessions_expiry ON sessions(expires);
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, method TEXT NOT NULL,
    origin TEXT NOT NULL, has_auth INTEGER NOT NULL, revision INTEGER NOT NULL,
    enabled INTEGER NOT NULL, next INTEGER, last TEXT, failures INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX jobs_due ON jobs(next) WHERE enabled = 1 AND deleted = 0 AND next IS NOT NULL;
  CREATE TABLE requests (job_id TEXT PRIMARY KEY REFERENCES jobs(id), encrypted TEXT NOT NULL);
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL, job_name TEXT NOT NULL, revision INTEGER NOT NULL,
    source TEXT NOT NULL, scheduled INTEGER NOT NULL, state TEXT NOT NULL, finished INTEGER,
    UNIQUE(job_id, revision, source, scheduled)
  );
  CREATE UNIQUE INDEX runs_open ON runs(job_id) WHERE finished IS NULL;
  CREATE INDEX runs_history ON runs(finished, state);
  CREATE TABLE pending (
    run_id TEXT PRIMARY KEY REFERENCES runs(id), due INTEGER NOT NULL, attempt INTEGER NOT NULL,
    lease TEXT, lease_until INTEGER
  );
  CREATE INDEX pending_due ON pending(due) WHERE lease IS NULL;
  CREATE INDEX pending_lease ON pending(lease_until) WHERE lease IS NOT NULL;
  CREATE TABLE attempts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), job_id TEXT NOT NULL,
    job_name TEXT NOT NULL, source TEXT NOT NULL, scheduled INTEGER NOT NULL, started INTEGER NOT NULL,
    finished INTEGER, drift INTEGER NOT NULL, duration INTEGER, attempt INTEGER NOT NULL,
    status INTEGER, outcome TEXT NOT NULL, preview TEXT, error TEXT,
    UNIQUE(run_id, attempt)
  );
  CREATE INDEX attempts_time ON attempts(started DESC, id DESC);
  CREATE INDEX attempts_job ON attempts(job_id, started DESC, id DESC);
  CREATE INDEX attempts_finished ON attempts(finished);
  CREATE TABLE notifications (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, encrypted TEXT NOT NULL);
  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), target TEXT NOT NULL,
    event TEXT NOT NULL, message TEXT NOT NULL, due INTEGER NOT NULL, lease TEXT, lease_until INTEGER,
    tries INTEGER NOT NULL DEFAULT 0, finished INTEGER, error TEXT
  );
  CREATE INDEX deliveries_due ON deliveries(due) WHERE finished IS NULL AND lease IS NULL;
  CREATE INDEX deliveries_lease ON deliveries(lease_until) WHERE finished IS NULL AND lease IS NOT NULL;
  CREATE INDEX deliveries_finished ON deliveries(finished);
  CREATE TABLE usage (
    day INTEGER PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0, subrequests INTEGER NOT NULL DEFAULT 0,
    alarms INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0
  );
  `,
  'ALTER TABLE usage ADD COLUMN reads INTEGER NOT NULL DEFAULT 0',
  `ALTER TABLE attempts ADD COLUMN readiness TEXT;
   ALTER TABLE attempts ADD COLUMN ready_elapsed INTEGER;`,
  'ALTER TABLE notifications ADD COLUMN topic_id INTEGER',
  'ALTER TABLE usage RENAME TO usage_legacy',
  'CREATE TABLE daily_attempts (day INTEGER PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0)',
  'INSERT INTO daily_attempts (day, attempts) SELECT day, attempts FROM usage_legacy',
  'DROP TABLE usage_legacy',
  'CREATE INDEX deliveries_run ON deliveries(run_id)',
  `ALTER TABLE jobs ADD COLUMN execution_revision INTEGER NOT NULL DEFAULT 1;
   UPDATE jobs SET execution_revision = revision;
   DELETE FROM settings WHERE key = 'cleanupAt';`,
  `CREATE TABLE login_failures (client TEXT PRIMARY KEY, minute INTEGER NOT NULL, count INTEGER NOT NULL);
   CREATE INDEX login_failures_minute ON login_failures(minute);
   DELETE FROM settings WHERE key = 'loginLimit';`,
  'ALTER TABLE attempts ADD COLUMN method TEXT',
  `CREATE TABLE incidents (id TEXT PRIMARY KEY, subject TEXT NOT NULL, name TEXT NOT NULL,
    opened INTEGER NOT NULL, acknowledged INTEGER, resolved INTEGER);
   CREATE UNIQUE INDEX incidents_open ON incidents(subject) WHERE resolved IS NULL;
   CREATE INDEX incidents_resolved ON incidents(resolved);
   CREATE TABLE maintenance (id TEXT PRIMARY KEY, name TEXT NOT NULL, subjects TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL);
   CREATE INDEX maintenance_ends ON maintenance(ends);
   CREATE TABLE heartbeats (id TEXT PRIMARY KEY, name TEXT NOT NULL, interval INTEGER NOT NULL, grace INTEGER NOT NULL,
    token_digest TEXT, last_ping INTEGER, deadline INTEGER, state TEXT NOT NULL, last_missed INTEGER, last_recovered INTEGER);
   CREATE INDEX heartbeats_due ON heartbeats(deadline) WHERE state IN ('waiting', 'healthy');`,
  `CREATE TABLE job_monitors (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), name TEXT NOT NULL);
   CREATE INDEX job_monitors_job ON job_monitors(job_id);`,
  `CREATE TABLE status_pages (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, updated INTEGER NOT NULL, config TEXT NOT NULL);
   CREATE TABLE status_incidents (id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
     started INTEGER NOT NULL, resolved INTEGER, config TEXT NOT NULL);
   CREATE INDEX status_incidents_page ON status_incidents(page_id, started DESC);
   CREATE INDEX status_incidents_active ON status_incidents(page_id, resolved, started DESC);
   CREATE INDEX status_runs_source ON runs(job_id, finished DESC) WHERE source = 'scheduled' AND finished IS NOT NULL;
   ALTER TABLE runs ADD COLUMN response_ms INTEGER;
   ALTER TABLE heartbeats ADD COLUMN history TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE heartbeats ADD COLUMN notification_policy TEXT;`,
  `CREATE INDEX runs_job_source_finished ON runs(job_id, source, finished DESC, id DESC) WHERE finished IS NOT NULL;
   CREATE INDEX runs_manual_scheduled ON runs(scheduled) WHERE source = 'manual';
   DROP INDEX status_runs_source;`,
  'ALTER TABLE runs ADD COLUMN reason TEXT',
  `ALTER TABLE runs ADD COLUMN attempts INTEGER;
   ALTER TABLE runs ADD COLUMN readiness TEXT`,
  `CREATE TABLE IF NOT EXISTS status_incident_archive (
     id TEXT PRIMARY KEY, page_id TEXT NOT NULL, started INTEGER NOT NULL,
     resolved INTEGER, archived_at INTEGER NOT NULL, config TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS status_incident_archive_page ON status_incident_archive(page_id, started DESC);`,
  (db: Store) => {
    const ensure = (table: string, column: string, definition: string) => {
      if (db.rows<{ name: string }>(`PRAGMA table_info(${table})`).some(item => item.name === column)) return false;
      db.write(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      return true;
    };
    ensure('notifications', 'revision', 'INTEGER NOT NULL DEFAULT 1');
    ensure('heartbeats', 'revision', 'INTEGER NOT NULL DEFAULT 1');
    ensure('heartbeats', 'pending_failure_id', 'TEXT');
    ensure('deliveries', 'event_id', 'TEXT');
    // Nullable so deliveries queued by an older Worker after rollback keep missing recipient revisions.
    if (ensure('deliveries', 'target_revision', 'INTEGER')) {
      db.write('UPDATE deliveries SET target_revision = 1 WHERE target_revision IS NULL');
    }
    // Consecutive-success streak so monitor recovery thresholds work without scanning run history.
    ensure('jobs', 'successes', 'INTEGER NOT NULL DEFAULT 0');
    ensure('jobs', 'pending_failure_id', 'TEXT');
    db.write(`CREATE TABLE IF NOT EXISTS monitor_transitions (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL,
      event TEXT NOT NULL, at INTEGER NOT NULL, batch TEXT, detail TEXT, UNIQUE(subject, sequence))`);
    db.write('CREATE INDEX IF NOT EXISTS monitor_transitions_subject ON monitor_transitions(subject, sequence DESC)');
    db.write('CREATE INDEX IF NOT EXISTS monitor_transitions_at ON monitor_transitions(at)');
    db.write(`CREATE TABLE IF NOT EXISTS heartbeat_failures (
      client TEXT PRIMARY KEY, minute INTEGER NOT NULL, count INTEGER NOT NULL)`);
    db.write('CREATE INDEX IF NOT EXISTS heartbeat_failures_minute ON heartbeat_failures(minute)');
    db.write('CREATE INDEX IF NOT EXISTS deliveries_event ON deliveries(event_id)');
    // Reconcile legacy heartbeat policies that still point at removed destinations (M01).
    for (const row of db.rows<{ id: string; notification_policy: string }>(
      'SELECT id, notification_policy FROM heartbeats WHERE notification_policy IS NOT NULL')) {
      try {
        const policy = JSON.parse(row.notification_policy) as { mode?: string; notificationIds?: unknown };
        if (policy.mode !== 'custom' || !Array.isArray(policy.notificationIds)) continue;
        const ids = policy.notificationIds.filter((id): id is string => typeof id === 'string' &&
          !!db.one('SELECT 1 FROM notifications WHERE id = ? LIMIT 1', id));
        if (ids.length === policy.notificationIds.length) continue;
        db.write('UPDATE heartbeats SET notification_policy = ?, revision = revision + 1 WHERE id = ?',
          JSON.stringify({ ...policy, notificationIds: ids }), row.id);
      } catch { /* Keep malformed legacy policy readable by the runtime fallbacks. */ }
    }
  },
  // Read-path indexes for the failure filter and paginated delivery history (R02/R04).
  `CREATE INDEX IF NOT EXISTS attempts_outcome_time ON attempts(outcome, started DESC, id DESC);
   CREATE INDEX IF NOT EXISTS attempts_job_outcome ON attempts(job_id, outcome, started DESC, id DESC);
   CREATE INDEX IF NOT EXISTS deliveries_history ON deliveries(due DESC, id DESC);`,
  // Additive nullable columns for webhook job triggers and heartbeat start reporting.
  (db: Store) => {
    const ensure = (table: string, column: string, definition: string) => {
      if (db.rows<{ name: string }>(`PRAGMA table_info(${table})`).some(item => item.name === column)) return;
      db.write(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    };
    ensure('jobs', 'trigger_digest', 'TEXT');
    ensure('heartbeats', 'last_start', 'INTEGER');
  },
  // Why an incident was resolved without an observed recovery (for example a generation change).
  // Nullable and additive so a previous Worker rolling back simply ignores it.
  (db: Store) => {
    if (db.rows<{ name: string }>('PRAGMA table_info(incidents)').some(item => item.name === 'reason')) return;
    db.write('ALTER TABLE incidents ADD COLUMN reason TEXT');
  },
  // Partial index so the orphan-attempt check only touches unfinished rows (P1).
  'CREATE INDEX IF NOT EXISTS attempts_unfinished ON attempts(run_id) WHERE finished IS NULL',
  // Preserve the manual source used by older Workers and record webhook origin separately.
  db => {
    if (!db.rows<{ name: string }>('PRAGMA table_info(runs)').some(column => column.name === 'triggered_by')) {
      db.write('ALTER TABLE runs ADD COLUMN triggered_by TEXT');
    }
  },
  // Alarms repeatedly look for exceptional state, which is usually absent.
  `CREATE INDEX IF NOT EXISTS jobs_pending_failure ON jobs(id) WHERE pending_failure_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS heartbeats_pending_failure ON heartbeats(id) WHERE pending_failure_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS jobs_deleted ON jobs(id) WHERE deleted = 1;`,
  db => {
    db.write(`CREATE TABLE IF NOT EXISTS run_day_rollups (day INTEGER PRIMARY KEY, success INTEGER NOT NULL,
       failures INTEGER NOT NULL, scheduled TEXT NOT NULL);
     CREATE TRIGGER IF NOT EXISTS run_day_rollup_pruned AFTER DELETE ON runs WHEN OLD.finished IS NOT NULL BEGIN
       DELETE FROM run_day_rollups WHERE day = (OLD.finished / ${DAY}) * ${DAY};
     END;`);
  },
  db => {
    const columns = new Set(db.rows<{ name: string }>('PRAGMA table_info(daily_attempts)').map(row => row.name));
    for (const column of ['retries', 'deliveries', 'reserved']) {
      if (!columns.has(column)) db.write(`ALTER TABLE daily_attempts ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
  },
  `CREATE TABLE IF NOT EXISTS log_archive_batches (
     id TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL,
     first_started INTEGER NOT NULL, last_started INTEGER NOT NULL, entries INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS log_archive_created ON log_archive_batches(created DESC, id DESC);
   CREATE INDEX IF NOT EXISTS log_archive_expiry ON log_archive_batches(expires);
   CREATE INDEX IF NOT EXISTS deliveries_unsent_target ON deliveries(target, event)
     WHERE finished IS NULL AND lease IS NULL AND tries = 0 AND event_id IS NOT NULL;`,
  db => {
    if (!db.rows<{ name: string }>('PRAGMA table_info(pending)').some(column => column.name === 'lease_started')) {
      db.write('ALTER TABLE pending ADD COLUMN lease_started INTEGER');
    }
  },
];
export type JobRow = {
  id: string; name: string; config: string; method: string; origin: string; has_auth: number;
  revision: number; enabled: number; next: number | null; last: string | null;
  failures: number; successes: number; pending_failure_id: string | null; completed: number; deleted: number; execution_revision: number;
  trigger_digest?: string | null;
};
export type RunRow = {
  id: string; job_id: string; job_name: string; revision: number; source: 'scheduled' | 'manual';
  scheduled: number; attempt: number; due: number; lease: string | null; lease_until: number | null;
};
export type DeliveryRow = { id: string; target: string; message: string; tries: number; lease: string | null;
  event?: string; event_id?: string | null; target_revision?: number | null };
export const DAY = 86400000;
export const utcDay = (now: number) => Math.floor(now / DAY) * DAY;
function historyWindow(now: number, range: HistoryRange) {
  const width = range === '24h' ? DAY / 24 : DAY;
  const buckets = range === '24h' ? 24 : range === '30d' ? 30 : 7;
  return { width, buckets, start: (Math.floor(now / width) - buckets + 1) * width };
}

const MAX_DATE = Date.UTC(2100, 0, 1);
const UUID_LENGTH = 36;
// Delivery ids are '<run uuid>:<target uuid>:<event>' (see Monitoring.deliver).
const DELIVERY_ID_MAX = UUID_LENGTH * 2 + 2 + 'recovery'.length;
const validTimezones = new Set<string>();

export const QUARANTINE_CRON = '0 0 31 2 *';

/**
 * Non-runnable sentinel for a job whose persisted configuration cannot be read safely.
 * The expression has a valid shape but can never match a calendar date, so callers get an
 * empty occurrence list instead of an exception. Stored rows are never rewritten.
 */
export function quarantineSchedule(): Schedule {
  return { kind: { type: 'cron', expression: QUARANTINE_CRON }, timezone: 'UTC', start: null, end: null };
}

/** Callers can report a quarantined job explicitly instead of presenting the sentinel as a real schedule. */
export function isQuarantinedSchedule(schedule: Schedule | null | undefined): boolean {
  return !!schedule && schedule.kind.type === 'cron' && schedule.kind.expression.trim() === QUARANTINE_CRON;
}

function boundedInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function usableTimezone(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  if (validTimezones.has(value)) return value;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    if (validTimezones.size >= 128) validTimezones.clear();
    validTimezones.add(value);
    return value;
  } catch {
    return null;
  }
}

/** Structural validation so a stored schedule can never throw later in scheduleInfo/nextSchedule. */
function storedSchedule(value: unknown): Schedule | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const kind = input.kind;
  if (!kind || typeof kind !== 'object' || Array.isArray(kind)) return null;
  const fields = kind as Record<string, unknown>;
  const timezone = usableTimezone(input.timezone);
  if (!timezone) return null;
  const bound = (item: unknown): number | null | undefined => item == null ? null :
    typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 && item <= MAX_DATE ? item : undefined;
  const start = bound(input.start);
  const end = bound(input.end);
  if (start === undefined || end === undefined || (start ?? 0) >= (end ?? MAX_DATE)) return null;
  const schedule: Schedule = { kind: { type: 'once', at: 0 }, timezone, start, end };
  switch (fields.type) {
    case 'interval': {
      const minutes = fields.minutes;
      const anchor = fields.anchor;
      if (!Number.isSafeInteger(minutes) || (minutes as number) < 1 || (minutes as number) > 525600) return null;
      if (!Number.isSafeInteger(anchor) || (anchor as number) < 0 || (anchor as number) >= MAX_DATE) return null;
      schedule.kind = { type: 'interval', minutes: minutes as number, anchor: anchor as number };
      break;
    }
    case 'random': {
      const minMinutes = fields.minMinutes;
      const maxMinutes = fields.maxMinutes;
      if (!Number.isSafeInteger(minMinutes) || (minMinutes as number) < 1 || (minMinutes as number) > 525600) return null;
      if (!Number.isSafeInteger(maxMinutes) || (maxMinutes as number) < (minMinutes as number) ||
        (maxMinutes as number) > 525600) return null;
      schedule.kind = { type: 'random', minMinutes: minMinutes as number, maxMinutes: maxMinutes as number };
      break;
    }
    case 'cron': {
      const expression = fields.expression;
      if (typeof expression !== 'string' || expression.length > 120 || !validCronExpression(expression)) return null;
      schedule.kind = { type: 'cron', expression: expression.trim() };
      break;
    }
    case 'once': {
      const at = fields.at;
      if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) >= MAX_DATE) return null;
      if ((at as number) < (start ?? 0) || (at as number) >= (end ?? MAX_DATE)) return null;
      schedule.kind = { type: 'once', at: at as number };
      break;
    }
    default: return null;
  }
  return schedule;
}

export class Store {
  private cleanupDeadlines = new Map<'all' | 'logs', { retention: number; deadline: number }>();
  private rollupsChecked: { today: number; first: number } | undefined;
  constructor(readonly storage: DurableObjectStorage, private readonly preserveArchivedAttempts = false) {}
  rows<T>(sql: string, ...values: SqlStorageValue[]): T[] {
    const cursor = this.storage.sql.exec(sql, ...values);
    const rows = cursor.toArray();
    return rows as T[];
  }
  one<T>(sql: string, ...values: SqlStorageValue[]): T | undefined {
    return this.rows<T>(sql, ...values)[0];
  }
  value(sql: string, ...values: SqlStorageValue[]): number {
    return this.one<{ value: number }>(sql, ...values)?.value ?? 0;
  }
  write(sql: string, ...values: SqlStorageValue[]) {
    return this.storage.sql.exec(sql, ...values).rowsWritten;
  }
  migrate() {
    return this.storage.transactionSync(() => {
      this.write('CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY)');
      const versions = this.rows<{ version: number }>('SELECT version FROM migrations ORDER BY version')
        .map(row => row.version);
      const version = versions.at(-1) ?? 0;
      // A database newer than this Worker is a supported rollback target: keep its applied set untouched.
      // Anything else must be exactly 1..N. A gap is an incompatible state; guessing which schema a
      // half-applied history produced and repairing it generically could corrupt owner data.
      if (!versions.every((applied, index) => applied === index + 1)) {
        throw new Error(`Incompatible database schema: applied migrations [${versions.join(', ')}] are not ` +
          'a contiguous 1..N sequence. Restore a backup or upgrade the Worker before starting.');
      }
      for (let i = version; i < migrations.length; i++) {
        const migration = migrations[i];
        if (typeof migration === 'function') migration(this);
        else this.write(migration);
        this.write('INSERT INTO migrations VALUES (?)', i + 1);
      }
      return version < migrations.length;
    });
  }
  get<T>(key: string, fallback: T): T {
    const row = this.one<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
    if (!row) return fallback;
    // Persisted JSON can be legacy, truncated or corrupt; callers always provide a safe fallback.
    try { return JSON.parse(row.value) as T; } catch { return fallback; }
  }
  set(key: string, value: unknown) {
    this.write('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
    if (key === 'cleanupAt') this.invalidateCleanup();
  }
  settings(): Settings {
    const raw = this.get<unknown>('preferences', defaultSettings);
    const stored: Partial<Settings> = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Partial<Settings> : {};
    return {
      timezone: typeof stored.timezone === 'string' && stored.timezone.length > 0 && stored.timezone.length <= 64
        ? stored.timezone : defaultSettings.timezone,
      allowlist: Array.isArray(stored.allowlist)
        ? [...new Set(stored.allowlist.filter((host): host is string => typeof host === 'string' && host.length > 0))]
          .slice(0, MAX_ALLOWLIST_HOSTS)
        : [...defaultSettings.allowlist],
      retention: boundedInteger(stored.retention, 1, 30, defaultSettings.retention),
      maxJobs: boundedInteger(stored.maxJobs, 1, 100, defaultSettings.maxJobs),
      concurrency: boundedInteger(stored.concurrency, 1, 5, defaultSettings.concurrency),
      dailyAttempts: boundedInteger(stored.dailyAttempts, 1, 5000, defaultSettings.dailyAttempts),
      minInterval: boundedInteger(stored.minInterval, 1, 1440, defaultSettings.minInterval),
      saveWriteMode: typeof stored.saveWriteMode === 'boolean' ? stored.saveWriteMode : defaultSettings.saveWriteMode,
      notifyErrorLogs: typeof stored.notifyErrorLogs === 'boolean' ? stored.notifyErrorLogs : defaultSettings.notifyErrorLogs,
      revision: boundedInteger(stored.revision, 0, Number.MAX_SAFE_INTEGER, 0),
    };
  }
  notificationDefaults(): NotificationPolicy {
    const raw = this.get<unknown>('notificationDefaults', emptyNotificationDefaults);
    const stored: Partial<NotificationPolicy> = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Partial<NotificationPolicy> : {};
    // An explicitly empty array is a real policy ("notify nothing"), not legacy state:
    // only a missing or non-array value falls back to the defaults.
    const ids = Array.isArray(stored.notificationIds)
      ? [...new Set(stored.notificationIds.filter((id): id is string => typeof id === 'string'))].slice(0, 8)
      : [...emptyNotificationDefaults.notificationIds];
    const events = Array.isArray(stored.events)
      ? [...new Set(stored.events.filter((event): event is NotificationPolicy['events'][number] =>
          event === 'failure' || event === 'repeated' || event === 'recovery'))]
      : [...emptyNotificationDefaults.events];
    return {
      notificationIds: ids,
      events,
      threshold: boundedInteger(stored.threshold, 1, 50, emptyNotificationDefaults.threshold),
    };
  }
  job(id: string) { return this.one<JobRow>('SELECT * FROM jobs WHERE id = ? AND deleted = 0', id); }
  /** Includes soft-deleted rows so retained run history stays readable until retention removes it (D04). */
  anyJob(id: string) { return this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', id); }
  jobState(job: JobRow, schedule: Schedule, minimum: number, now: number): Job['state'] {
    if (job.completed) return 'completed';
    if (!job.enabled) return 'paused';
    if ((schedule.end == null || schedule.end > now) && !meetsMinimumInterval(schedule, minimum, now)) return 'blocked';
    if (job.next === null && !this.one('SELECT 1 FROM runs WHERE job_id = ? AND finished IS NULL', job.id)) return 'expired';
    return 'active';
  }
  missedSchedule(job: JobRow) {
    return job.completed && !!this.one(`SELECT 1 FROM runs WHERE job_id = ? AND revision = ? AND source = 'scheduled'
      AND (state = 'missed' OR (state = 'cancelled' AND reason = 'Missed while the scheduler was inactive')) LIMIT 1`,
      job.id, job.execution_revision);
  }
  config(job: Pick<JobRow, 'config'>): Omit<JobInput, 'request'> {
    let parsed: unknown;
    try { parsed = JSON.parse(job.config); } catch { parsed = null; }
    const config: Partial<Omit<JobInput, 'request'>> =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Partial<Omit<JobInput, 'request'>> : {};
    const notificationIds = Array.isArray(config.notificationIds)
      ? config.notificationIds.filter(id => typeof id === 'string') : [];
    const events = Array.isArray(config.events)
      ? config.events.filter(event => event === 'failure' || event === 'repeated' || event === 'recovery') : ['failure'];
    const rawMonitor = config.monitor && typeof config.monitor === 'object' && !Array.isArray(config.monitor)
      ? config.monitor as Partial<JobInput['monitor']> : undefined;
    const monitor = rawMonitor && typeof rawMonitor.enabled === 'boolean' ? {
      enabled: rawMonitor.enabled,
      failureThreshold: typeof rawMonitor.failureThreshold === 'number' && Number.isSafeInteger(rawMonitor.failureThreshold) &&
        rawMonitor.failureThreshold >= 1 && rawMonitor.failureThreshold <= 50 ? rawMonitor.failureThreshold : 2,
      recoveryThreshold: typeof rawMonitor.recoveryThreshold === 'number' && Number.isSafeInteger(rawMonitor.recoveryThreshold) &&
        rawMonitor.recoveryThreshold >= 1 && rawMonitor.recoveryThreshold <= 50 ? rawMonitor.recoveryThreshold : 1,
    } : undefined;
    const schedule = storedSchedule(config.schedule);
    return {
      name: typeof config.name === 'string' ? config.name : '',
      description: typeof config.description === 'string' ? config.description : '',
      tags: Array.isArray(config.tags) ? config.tags.filter(tag => typeof tag === 'string') : [],
      enabled: schedule !== null && config.enabled !== false,
      schedule: schedule ?? quarantineSchedule(),
      missed: config.missed === 'latest' ? 'latest' : 'skip',
      ...(monitor ? { monitor } : {}),
      notificationIds: [...new Set(notificationIds)],
        events: [...new Set(events.length || Array.isArray(config.events) && config.events.length === 0
          ? events : ['failure'])] as ('failure' | 'repeated' | 'recovery')[],
      threshold: boundedInteger(config.threshold, 1, 50, 3),
      notificationMode: config.notificationMode === 'default' || config.notificationMode === 'custom' || config.notificationMode === 'off'
        ? config.notificationMode : notificationIds.length ? 'custom' : 'default',
    };
  }
  encrypted(id: string) {
    return this.one<{ encrypted: string }>('SELECT encrypted FROM requests WHERE job_id = ?', id)?.encrypted;
  }
  attemptsToday(now: number) {
    const row = this.one<{ attempts: number; retries: number; deliveries: number; reserved: number }>(
      'SELECT attempts, retries, deliveries, reserved FROM daily_attempts WHERE day = ?', utcDay(now));
    return row ?? { attempts: 0, retries: 0, deliveries: 0, reserved: 0 };
  }
  reserveDispatch(now: number, attempts: number, retries: number, deliveries: number, runCost: number, deliveryCost: number) {
    if (!attempts && !deliveries) return;
    this.write(`INSERT INTO daily_attempts (day, attempts, retries, deliveries, reserved) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET attempts = attempts + excluded.attempts, retries = retries + excluded.retries,
        deliveries = deliveries + excluded.deliveries,
        reserved = MAX(reserved, attempts * ?) + excluded.reserved`,
      utcDay(now), attempts, retries, deliveries, attempts * runCost + deliveries * deliveryCost, runCost);
  }

  /** The open UTC day and the partial retention boundary always come from raw runs. */
  refreshRunRollup(now: number, retention: number) {
    const today = utcDay(now);
    const first = Math.ceil((now - retention * DAY) / DAY) * DAY;
    if (this.rollupsChecked?.today === today && this.rollupsChecked.first === first) return;
    const oldest = this.one<{ finished: number }>('SELECT finished FROM runs WHERE finished >= ? ORDER BY finished LIMIT 1', first);
    if (!oldest || oldest.finished >= today) { this.rollupsChecked = { today, first }; return; }
    const covered = new Set(this.rows<{ day: number }>('SELECT day FROM run_day_rollups WHERE day >= ?', first).map(row => row.day));
    let day = today - DAY;
    const available = utcDay(oldest.finished);
    while (day >= available && covered.has(day)) day -= DAY;
    if (day < available) { this.rollupsChecked = { today, first }; return; }
    const rows = this.rows<{ job_id: string; revision: number; source: string; state: string; total: number }>(`
      SELECT job_id, revision, source, state, COUNT(*) AS total FROM runs
      WHERE finished >= ? AND finished < ? AND state IN ('success', 'failure', 'interrupted')
      GROUP BY job_id, revision, source, state`, day, day + DAY);
    const scheduled: Record<string, { success: number; total: number; interrupted: number }> = {};
    let success = 0, failures = 0;
    for (const row of rows) {
      if (row.state === 'success') success += row.total;
      else failures += row.total;
      if (row.source !== 'scheduled') continue;
      const key = `${row.job_id}:${row.revision}`;
      const summary = scheduled[key] ??= { success: 0, total: 0, interrupted: 0 };
      if (row.state === 'interrupted') summary.interrupted += row.total;
      else {
        summary.total += row.total;
        if (row.state === 'success') summary.success += row.total;
      }
    }
    this.write('INSERT OR IGNORE INTO run_day_rollups VALUES (?, ?, ?, ?)', day, success, failures, JSON.stringify(scheduled));
    this.write('DELETE FROM run_day_rollups WHERE day < ?', today - 30 * DAY);
  }

  scheduledRunHistory(id: string, revision: number, since: number, now: number) {
    type Counts = { day: number; total: number; success: number; interrupted: number };
    const grouped = new Map<number, Counts>();
    const key = JSON.stringify(`${id}:${revision}`);
    for (const row of this.rows<Counts>(`SELECT day,
        COALESCE(json_extract(scheduled, ?), 0) AS total,
        COALESCE(json_extract(scheduled, ?), 0) AS success,
        COALESCE(json_extract(scheduled, ?), 0) AS interrupted
        FROM run_day_rollups WHERE day >= ? AND day < ?`,
      `$.${key}.total`, `$.${key}.success`, `$.${key}.interrupted`, since, utcDay(now))) grouped.set(row.day, row);
    for (let day = utcDay(since); day <= utcDay(now); day += DAY) {
      if (grouped.has(day)) continue;
      const values = this.one<Omit<Counts, 'day'>>(`SELECT
          COALESCE(SUM(state IN ('success', 'failure')), 0) AS total,
          COALESCE(SUM(state = 'success'), 0) AS success,
          COALESCE(SUM(state = 'interrupted'), 0) AS interrupted FROM runs
        WHERE job_id = ? AND revision = ? AND source = 'scheduled' AND finished >= ? AND finished < ?
          AND finished <= ? AND state IN ('success', 'failure', 'interrupted')`, id, revision, Math.max(since, day), day + DAY, now);
      if (values) grouped.set(day, { day, ...values });
    }
    return grouped;
  }
  invalidateCleanup(eligibleSince = -Infinity) {
    for (const [scope, { retention, deadline }] of this.cleanupDeadlines) {
      if (eligibleSince + retention * DAY < deadline) this.cleanupDeadlines.delete(scope);
    }
  }
  cleanupDue(retention: number, scope: 'all' | 'logs' = 'all') {
    const cached = this.cleanupDeadlines.get(scope);
    if (cached?.retention === retention) return cached.deadline;
    // Completed attempts: one indexed lookup on attempts_finished instead of aggregating every row.
    const attempt = this.preserveArchivedAttempts ? null : this.one<{ finished: number }>(`SELECT a.finished FROM attempts a
      WHERE a.finished IS NOT NULL
        AND EXISTS (SELECT 1 FROM runs r WHERE r.id = a.run_id AND r.finished IS NOT NULL)
      ORDER BY a.finished LIMIT 1`)?.finished;
    // Orphan attempts (unfinished under a finished run) count at their earliest evidence timestamp so
    // they cannot pin the deadline at Infinity. The partial index touches only unfinished rows and
    // the run is joined by primary key.
    const unfinished = this.one<{ at: number | null }>(`SELECT MIN(CASE WHEN r.finished < a.started
        THEN r.finished ELSE a.started END) AS at
      FROM attempts a INDEXED BY attempts_unfinished JOIN runs r ON r.id = a.run_id
      WHERE a.finished IS NULL AND r.finished IS NOT NULL`)?.at;
    const delivery = this.one<{ at: number | null }>('SELECT MIN(finished) AS at FROM deliveries')?.at;
    const monitorHistory = scope === 'all' ? this.one<{ at: number | null }>(`SELECT MIN(at) AS at FROM (
      SELECT MIN(resolved) AS at FROM incidents UNION ALL SELECT MIN(ends) FROM maintenance
      UNION ALL SELECT MIN(at) FROM monitor_transitions
    )`)?.at : null;
    const child = Math.min(attempt ?? Infinity, unfinished ?? Infinity, delivery ?? Infinity);
    // A childless run can only move the deadline earlier than the first expiring attempt or delivery.
    const childless = this.one<{ finished: number }>(`SELECT r.finished FROM runs r
      WHERE r.finished IS NOT NULL AND r.finished < ?
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = r.id)
      ORDER BY r.finished LIMIT 1`, Number.isFinite(child) ? child : Number.MAX_SAFE_INTEGER)?.finished;
    const oldest = Math.min(child, childless ?? Infinity, monitorHistory ?? Infinity);
    const deleted = this.one(`SELECT 1 FROM jobs j WHERE deleted = 1
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id) LIMIT 1`);
    const deadline = deleted ? 0 : oldest + retention * DAY;
    const configured = this.get<unknown>('cleanupAt', 0);
    const due = Math.max(deadline, typeof configured === 'number' && Number.isFinite(configured) ? configured : 0);
    this.cleanupDeadlines.set(scope, { retention, deadline: due });
    return due;
  }
  cleanup(now: number, retention: number, scope: 'all' | 'logs' = 'all') {
    if (this.cleanupDue(retention, scope) > now) return;
    const cutoff = now - retention * DAY;
    let removed = 0;
    if (scope === 'all') {
      removed += this.write('DELETE FROM incidents WHERE id IN (SELECT id FROM incidents WHERE resolved <= ? LIMIT 100)', cutoff);
      removed += this.write('DELETE FROM maintenance WHERE id IN (SELECT id FROM maintenance WHERE ends <= ? LIMIT 100)', cutoff);
    }
    // Finalize orphan attempts as interrupted evidence instead of silently deleting them: an
    // unfinished attempt under a finished run can never complete and would pin its run forever.
    this.write(`UPDATE attempts SET
      finished = MAX((SELECT r.finished FROM runs r WHERE r.id = attempts.run_id), started),
      outcome = 'interrupted',
      error = COALESCE(error, 'Interrupted: the run finished before this attempt was finalized')
      WHERE id IN (SELECT a.id FROM attempts a JOIN runs r ON r.id = a.run_id
        WHERE a.finished IS NULL AND r.finished IS NOT NULL ORDER BY a.started LIMIT 100)`);
    if (!this.preserveArchivedAttempts) removed += this.write(`DELETE FROM attempts WHERE id IN (SELECT a.id FROM attempts a
      JOIN runs r ON r.id = a.run_id WHERE a.finished <= ? AND r.finished IS NOT NULL ORDER BY a.finished LIMIT 100)`, cutoff);
    removed += this.write('DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries WHERE finished <= ? ORDER BY finished LIMIT 100)', cutoff);
    // Orphan queue rows for the same run batch would otherwise trip the pending -> runs foreign key.
    // Both subqueries use the same predicate and order so they always address one batch.
    removed += this.write(`DELETE FROM pending WHERE run_id IN (SELECT id FROM runs r WHERE finished <= ?
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = r.id)
      ORDER BY finished, id LIMIT 100)`, cutoff);
    removed += this.write(`DELETE FROM runs WHERE id IN (SELECT id FROM runs r WHERE finished <= ?
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.run_id = r.id)
      ORDER BY finished, id LIMIT 100)`, cutoff);
    removed += this.write(`DELETE FROM monitor_transitions WHERE id IN (SELECT t.id FROM monitor_transitions t
      WHERE t.at <= ? AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = t.id AND d.finished IS NULL)
        AND NOT EXISTS (SELECT 1 FROM heartbeats h WHERE h.pending_failure_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.pending_failure_id = t.id)
      ORDER BY t.at LIMIT 100)`, cutoff);
    // Dependent rows of the same bounded job batch must go first (requests/job_monitors -> jobs).
    const removableJobs = `SELECT id FROM jobs j WHERE deleted = 1
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.job_id = j.id) ORDER BY id LIMIT 100`;
    removed += this.write(`DELETE FROM requests WHERE job_id IN (${removableJobs})`);
    removed += this.write(`DELETE FROM job_monitors WHERE job_id IN (${removableJobs})`);
    removed += this.write(`DELETE FROM jobs WHERE id IN (${removableJobs})`);
    this.write('DELETE FROM daily_attempts WHERE day < ?', utcDay(now) - 30 * DAY);
    this.write('DELETE FROM sessions WHERE expires <= ?', now);
    this.write('DELETE FROM heartbeat_failures WHERE minute < ?', Math.floor(now / 60000) - 5);
    // Failed login rows are otherwise only pruned by the next login attempt (L17).
    this.write('DELETE FROM login_failures WHERE minute < ?', Math.floor(now / 60000));
    this.set('cleanupAt', removed >= 100 ? now + 300000 : 0);
  }
  logs(filters: URLSearchParams, now: number, retention = Infinity) {
    const rawCursor = filters.get('cursor');
    const [startedText, cursorId] = rawCursor?.split('.', 2) ?? [];
    const cursorStarted = startedText ? Number(startedText) : NaN;
    const job = filters.get('job');
    const attempt = filters.get('attempt');
    if (attempt !== null && (!attempt || attempt.length > 64)) return { rows: [], next: null };
    const outcome = filters.get('outcome');
    const method = filters.get('method');
    const range = filters.get('range');
    // Search is ASCII-only case-insensitive: SQLite lower() does not fold non-ASCII characters,
    // so 'éclair' does not match 'ÉCLAIR'. Normalizing at write time would need extra storage.
    const search = (filters.get('q') ?? '').slice(0, 100).toLowerCase();
    const where: string[] = [];
    const values: SqlStorageValue[] = [];
    const cutoff = now - retention * DAY;
    if (Number.isFinite(retention)) { where.push('a.started >= ?'); values.push(cutoff); }
    if (job) { where.push('a.job_id = ?'); values.push(job); }
    if (attempt !== null) { where.push('a.id = ?'); values.push(attempt); }
    if (outcome === 'unsuccessful') { /* Handled as one bounded index range per unsuccessful outcome below. */ }
    else if (outcome) { where.push('a.outcome = ?'); values.push(outcome); }
    if (method === 'unknown') where.push('a.method IS NULL');
    else if (methods.includes(method as RequestConfig['method'])) { where.push('a.method = ?'); values.push(method); }
    if (range === '24h' || range === '7d') { where.push('a.started >= ?'); values.push(now - (range === '24h' ? DAY : 7 * DAY)); }
    if (search) { where.push("instr(lower(a.job_name || ' ' || coalesce(a.error, '')), ?) > 0"); values.push(search); }
    if (Number.isSafeInteger(cursorStarted) && cursorId && cursorId.length <= 64) {
      where.push('(a.started, a.id) < (?, ?)');
      values.push(cursorStarted, cursorId);
    }
    const rows = outcome === 'unsuccessful'
      ? this.rows<Attempt>(['failure', 'interrupted'].map(kind => `SELECT * FROM (
          SELECT a.*, r.state AS run_state, r.triggered_by AS triggeredBy FROM attempts a LEFT JOIN runs r ON r.id = a.run_id
          WHERE ${[...where, 'a.outcome = ?'].join(' AND ')} ORDER BY a.started DESC, a.id DESC LIMIT 26)`)
        .join(' UNION ALL ') + ' ORDER BY started DESC, id DESC LIMIT 26',
        ...['failure', 'interrupted'].flatMap(kind => [...values, kind]))
      : this.rows<Attempt>(`SELECT a.*, r.state AS run_state, r.triggered_by AS triggeredBy FROM attempts a LEFT JOIN runs r ON r.id = a.run_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY a.started DESC, a.id DESC LIMIT 26`, ...values);
    const page = rows.slice(0, 25);
    const last = page.at(-1);
    return { rows: page, next: rows.length > 25 && last ? `${last.started}.${last.id}` : null };
  }
  runHistory(job: string, since: number, filters: URLSearchParams): RunHistoryPage {
    const source = filters.get('source');
    const [finished, id] = (filters.get('cursor') ?? '').split('.', 2);
    const previous = Number(finished);
    const scoped = source === 'scheduled' || source === 'manual';
    const paged = !!id && id.length <= 64 && Number.isSafeInteger(previous);
    const query = `SELECT id, source, scheduled, finished, CASE WHEN state = 'missed' THEN 'cancelled' ELSE state END AS state,
      CASE WHEN state = 'missed' OR (state = 'cancelled' AND reason = 'Missed while the scheduler was inactive')
        THEN 'missed' END AS scheduleOutcome, reason, response_ms AS responseMs, attempts, readiness, triggered_by AS triggeredBy FROM runs
      WHERE job_id = ? AND source = ? AND finished >= ?${paged ? ' AND (finished, id) < (?, ?)' : ''}
      ORDER BY finished DESC, id DESC LIMIT 26`;
    const args = (kind: string) => [job, kind, since, ...(paged ? [previous, id] : [])];
    const rows = scoped ? this.rows<RunOutcome>(query, ...args(source)) :
      this.rows<RunOutcome>(`SELECT * FROM (${query}) UNION ALL SELECT * FROM (${query})
        ORDER BY finished DESC, id DESC LIMIT 26`, ...args('scheduled'), ...args('manual'));
    const page = rows.slice(0, 25);
    const last = page.at(-1);
    return { rows: page, next: rows.length > 25 && last ? `${last.finished}.${last.id}` : null };
  }
  runEvidence(job: string, run: string, since: number): RunEvidence | undefined {
    const summary = this.one<{ state: RunOutcome['state']; scheduleOutcome: 'missed' | null; finished: number; response_ms: number | null; attempts: number | null; readiness: 'ready' | 'retrying' | 'not_ready' | null }>(
      `SELECT CASE WHEN state = 'missed' THEN 'cancelled' ELSE state END AS state,
      CASE WHEN state = 'missed' OR (state = 'cancelled' AND reason = 'Missed while the scheduler was inactive')
        THEN 'missed' END AS scheduleOutcome, finished, response_ms, attempts, readiness
      FROM runs WHERE id = ? AND job_id = ? AND finished >= ?`, run, job, since);
    if (!summary) return;
    const attempts = this.rows<RunEvidence['attempts'][number]>(`SELECT id, started, attempt, status, outcome, duration, drift, error, readiness
      FROM attempts WHERE run_id = ? ORDER BY attempt ASC`, run);
    const first = attempts[0];
    // Save Write Mode keeps the run and failed attempts, even when it omits the successful attempt.
    const readyElapsedMs = summary.readiness !== 'ready' ? null : first?.attempt === 1
      ? Math.max(0, summary.finished - first.started) : summary.attempts === 1 ? summary.response_ms : null;
    return {
      attempts,
      deliveries: this.rows(`SELECT d.id, n.name, d.event, d.tries, d.finished, d.error, d.event_id AS eventId
        FROM deliveries d LEFT JOIN notifications n ON d.target = n.id WHERE d.run_id = ? ORDER BY d.id`, run),
      run: { state: summary.state, finished: summary.finished, responseMs: summary.response_ms,
        ...(summary.scheduleOutcome ? { scheduleOutcome: summary.scheduleOutcome } : {}),
        attempts: summary.attempts ?? null, readiness: summary.readiness ?? null,
        ...(readyElapsedMs != null ? { readyElapsedMs } : {}) },
    };
  }
  /**
   * Paginated delivery history (R04). Resolved deliveries respect retention at read time;
   * pending deliveries stay visible until they complete. Cursors use due + id descending.
   */
  notificationDeliveries(now: number, retention: number, cursor: string | undefined, limit: number): DeliveryPage {
    const bound = Math.min(Math.max(Math.floor(limit) || 25, 1), 100);
    const cutoff = now - retention * DAY;
    const [dueText, cursorId] = cursor?.split('.', 2) ?? [];
    const due = dueText !== undefined && dueText !== '' ? Number(dueText) : NaN;
    const paged = Number.isSafeInteger(due) && !!cursorId && cursorId.length <= DELIVERY_ID_MAX;
    const where = ['(d.finished IS NULL OR d.finished >= ?)'];
    const args: SqlStorageValue[] = [cutoff];
    if (paged) { where.push('(d.due, d.id) < (?, ?)'); args.push(due, cursorId); }
    const rows = this.rows<Delivery & { due: number }>(`SELECT d.id, d.target, n.name, d.event, d.tries, d.finished, d.error,
      d.event_id AS eventId, d.due FROM deliveries d LEFT JOIN notifications n ON n.id = d.target
      WHERE ${where.join(' AND ')} ORDER BY d.due DESC, d.id DESC LIMIT ?`, ...args, bound + 1);
    const page = rows.slice(0, bound);
    const last = page.at(-1);
    return { deliveries: page, next: rows.length > bound && last ? `${last.due}.${last.id}` : null };
  }
  timings(job: string, since: number) {
    return this.rows<TimingSample>(`SELECT id, started, source, attempt, outcome, duration, drift
      FROM attempts WHERE job_id = ? AND started >= ? ORDER BY started DESC, id DESC LIMIT 30`, job, since);
  }
  timingTrend(job: string, now: number, range: HistoryRange, retention: number): TimingTrend {
    const { start, width, buckets } = historyWindow(now, range);
    const since = Math.max(start, now - retention * DAY);
    const rows = this.rows<{ at: number; samples: number; average: number }>(`
      SELECT (started / ${width}) * ${width} AS at, COUNT(*) AS samples, AVG(duration) AS average
      FROM attempts WHERE job_id = ? AND started >= ? AND duration IS NOT NULL AND status IS NOT NULL GROUP BY at`, job, since);
    const byTime = new Map(rows.map(row => [row.at, row]));
    // Run-level HTTP latency is retained for every finished run, including successful Save Write Mode runs.
    const runRows = this.rows<{ at: number; samples: number; average: number }>(`
      SELECT (finished / ${width}) * ${width} AS at, COUNT(*) AS samples, AVG(response_ms) AS average
      FROM runs WHERE job_id = ? AND finished >= ? AND finished IS NOT NULL AND response_ms IS NOT NULL GROUP BY at`, job, since);
    const runsByTime = new Map(runRows.map(row => [row.at, row]));
    const rangeBuckets = (map: Map<number, { at: number; samples: number; average: number }>): TimingBucket[] =>
      Array.from({ length: buckets }, (_, i) => {
        const at = start + i * width;
        return map.get(at) ?? { at, samples: 0, average: null };
      });
    return { since, buckets: rangeBuckets(byTime), runs: rangeBuckets(runsByTime), at: now };
  }
  analyticsHistory(now: number, job?: string, range: HistoryRange = '7d', retention?: number, includeLatency = true): { history: AnalyticsHistory; reads: number } {
    const { start, width, buckets } = historyWindow(now, range);
    const since = retention === undefined ? start : Math.max(start, now - retention * DAY);
    const scope = job ? ' AND job_id = ?' : '';
    const args = job ? [job] : [];
    let reads = 0;
    const read = <T,>(query: string, ...parameters: (number | string)[]) => {
      const cursor = this.storage.sql.exec(query, ...parameters);
      const rows = cursor.toArray() as T[];
      reads += cursor.rowsRead;
      return rows;
    };
    type Counts = { success: number | null; failures: number | null };
    const countRuns = "SUM(state = 'success') AS success, SUM(state IN ('failure','interrupted')) AS failures";
    const useRollups = job === undefined && width === DAY;
    const grouped = useRollups ? read<Counts & { day: number }>(`
      SELECT day, success, failures FROM run_day_rollups WHERE day >= ? AND day < ?`, since, utcDay(now))
      : includeLatency ? read<Counts & { day: number }>(`
      SELECT (finished / ${width}) * ${width} AS day, ${countRuns}
      FROM runs WHERE finished >= ?${scope} GROUP BY day`, since, ...args) : [];
    const activity = Array.from({ length: buckets }, (_, i) => {
      const date = start + i * width;
      let data: Counts | undefined = grouped.find(item => item.day === date);
      if (!data && (useRollups || !includeLatency) && date + width > since) {
        // Bounded index ranges avoid SQLite's temporary GROUP BY table for the dashboard chart.
        [data] = read<Counts>(`SELECT ${countRuns} FROM runs WHERE finished >= ? AND finished < ?${scope}`,
          Math.max(date, since), date + width, ...args);
      }
      const iso = new Date(date).toISOString();
      return { day: range === '24h' ? iso : iso.slice(0, 10), success: data?.success ?? 0, failures: data?.failures ?? 0 };
    });
    const latency = includeLatency ? read<{ latency: number | null }>(
      'SELECT AVG(duration) AS latency FROM attempts WHERE started >= ? AND status IS NOT NULL' + scope, since, ...args)[0].latency : null;
    return { reads, history: { latency, activity, success: activity.reduce((sum, row) => sum + row.success, 0),
      failures: activity.reduce((sum, row) => sum + row.failures, 0) } };
  }
  analyticsCurrent(job?: string, dashboard = false, now = Date.now(), retention = Infinity): Omit<Analytics, keyof AnalyticsHistory> {
    const args = job ? [job] : [];
    const scope = job ? ' AND job_id = ?' : '';
    const cutoff = now - retention * DAY;
    const counts = this.one<{ total: number; active: number; paused: number }>(`
      SELECT COUNT(*) AS total, COALESCE(SUM(enabled = 1 AND completed = 0 AND
        (next IS NOT NULL OR EXISTS (SELECT 1 FROM runs WHERE job_id = jobs.id AND finished IS NULL))), 0) AS active,
        COALESCE(SUM(enabled = 0 AND completed = 0), 0) AS paused FROM jobs WHERE deleted = 0${job ? ' AND id = ?' : ''}`, ...args)!;
    // Recent failures read the outcome indexes directly so an all-success workspace scans no successes (R02).
    const recent = dashboard
      ? this.rows<Attempt>(`SELECT * FROM attempts WHERE started >= ?${job ? ' AND job_id = ?' : ''}
          AND outcome IN ('failure','interrupted') ORDER BY started DESC, id DESC LIMIT 6`, cutoff, ...args)
      : this.rows<Attempt>("SELECT * FROM attempts WHERE outcome IN ('failure','interrupted') AND started >= ?" + scope + ' ORDER BY started DESC, id DESC LIMIT 6', cutoff, ...args);
    const upcoming = this.rows<Analytics['upcoming'][number] & { config?: string }>(
      `SELECT id, name, next${dashboard ? ', config' : ''} FROM jobs WHERE enabled = 1 AND deleted = 0 AND next IS NOT NULL` +
        (job ? ' AND id = ?' : '') + ' ORDER BY next LIMIT 6', ...args);
    return { ...counts, recent, upcoming: upcoming.map(({ config, ...row }) => {
      if (config === undefined) return row;
      const { schedule, tags, monitor } = this.config({ config });
      const monitored = monitor ? monitor.enabled : tags.some(tag => tag.toLowerCase() === 'monitor') ||
        !!this.one('SELECT 1 FROM job_monitors WHERE job_id = ? LIMIT 1', row.id);
      return { ...row, kind: monitored ? 'monitor' : schedule.kind.type };
    }) };
  }
  analytics(now: number, job?: string, retention = Infinity): Analytics {
    return { ...this.analyticsCurrent(job, false, now, retention), ...this.analyticsHistory(now, job, '7d', Number.isFinite(retention) ? retention : undefined).history };
  }
  jobUsage(jobId: string, now: number, retention: number): JobUsage {
    const cutoff = now - retention * DAY;
    const runs = this.one<{ total: number; successes: number; failures: number; avgDurationMs: number | null; dispatched: number | null }>(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(state = 'success'), 0) AS successes,
        COALESCE(SUM(state IN ('failure', 'interrupted')), 0) AS failures,
        CASE WHEN COUNT(attempts) = COUNT(*) THEN COALESCE(SUM(attempts), 0) END AS dispatched,
        AVG(response_ms) AS avgDurationMs
      FROM runs WHERE job_id = ? AND finished IS NOT NULL AND finished >= ?`, jobId, cutoff)!;
    const attempts = this.value('SELECT COUNT(*) AS value FROM attempts WHERE job_id = ? AND started >= ?', jobId, cutoff);
    return {
      jobId,
      runsInRetention: runs.total,
      attemptsInRetention: attempts,
      // Older runs may not have a reliable dispatch count. Report a total only when it is complete.
      ...(runs.dispatched !== null ? { dispatchedAttemptsInRetention: runs.dispatched } : {}),
      successesInRetention: runs.successes,
      failuresInRetention: runs.failures,
      avgDurationMs: runs.avgDurationMs === null ? null : Math.round(runs.avgDurationMs),
    };
  }
  schedulerUsage(now: number, settings: Settings, budget: QueueBudget): SchedulerUsage {
    const cutoff = now - settings.retention * DAY;
    return {
      jobs: this.value('SELECT COUNT(*) AS value FROM jobs WHERE deleted = 0'),
      maxJobs: settings.maxJobs,
      activeJobs: this.value('SELECT COUNT(*) AS value FROM jobs WHERE deleted = 0 AND enabled = 1 AND completed = 0'),
      heartbeats: this.value('SELECT COUNT(*) AS value FROM heartbeats'),
      maxHeartbeats: 20,
      statusPages: this.value('SELECT COUNT(*) AS value FROM status_pages'),
      maxStatusPages: MAX_STATUS_PAGES,
      retentionDays: settings.retention,
      retainedRuns: this.value('SELECT COUNT(*) AS value FROM runs WHERE finished IS NULL OR finished >= ?', cutoff),
      retainedAttempts: this.value('SELECT COUNT(*) AS value FROM attempts WHERE started >= ?', cutoff),
      retainedDeliveries: this.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NULL OR finished >= ?', cutoff),
      budget,
    };
  }
}
