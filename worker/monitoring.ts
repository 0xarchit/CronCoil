import ipaddr from 'ipaddr.js';
import type { Delivery, DeliverySummary, HeartbeatAlertEvent, HeartbeatEvent, HeartbeatMonitor, Incident, JobMonitor, JobMonitorSettings,
  MaintenanceWindow, MonitorTransition, MonitoringIncidentPage, MonitoringState, MonitoringSummary, NotificationPolicy } from '../src/model';
import { hash, validToken } from './crypto';
import { MAX_HEARTBEATS, MAX_MAINTENANCE_WINDOWS } from './limits';
import { DAY, Store, type JobRow } from './storage';
import { ApiError, integer, invalid, string } from './validation';

const minute = 60_000;
export const objectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type HeartbeatRow = Omit<HeartbeatMonitor, 'lastPing' | 'lastStart' | 'lastMissed' | 'lastRecovered'> & {
  history: string; notification_policy: string | null; pending_failure_id: string | null;
  token_digest: string | null; last_ping: number | null; last_start?: number | null; last_missed: number | null; last_recovered: number | null;
};
type WindowRow = Omit<MaintenanceWindow, 'subjects'> & { subjects: string };
type Transition = { id: string; sequence: number };
type HeartbeatCustomPolicy = { mode: 'off' | 'custom'; notificationIds: string[]; events?: HeartbeatAlertEvent[] };
/** History entries carry the monitor revision that produced them so a rotate or edit is not mistaken for a duplicate ping. */
type StoredHeartbeatEvent = HeartbeatEvent & { revision?: number };
type MaintenanceWindowNow = { subjects: string[]; ends: number };

export function monitorTags(tags: string[]) { return tags.some(tag => tag.toLowerCase() === 'monitor'); }
/**
 * The maintenance reevaluation's repeated predicate (R10). It keeps `>=` because it runs once at
 * window end and dedupes deliveries per transition event id; the live queue path uses `===` so a
 * failure episode emits `repeated` exactly once.
 */
export function repeatedFailure(failures: number, threshold: number) { return failures >= threshold; }

export class Monitoring {
  constructor(private db: Store) {}

  hasJobMonitor(jobId: string) {
    return !!this.db.one('SELECT 1 FROM job_monitors WHERE job_id = ? LIMIT 1', jobId);
  }
  /** Effective monitor enrollment: explicit settings win, then the tag and legacy alias fallbacks. */
  jobMonitor(jobId: string, config: { tags?: string[]; monitor?: JobMonitorSettings }): JobMonitor {
    const legacy: JobMonitorSettings = { enabled: true, failureThreshold: 2, recoveryThreshold: 1 };
    if (config.monitor) return { ...config.monitor, source: 'explicit' };
    if (monitorTags(config.tags ?? [])) return { ...legacy, source: 'tag' };
    if (this.hasJobMonitor(jobId)) return { ...legacy, source: 'legacy' };
    return { ...legacy, enabled: false, source: 'none' };
  }
  state(now = Date.now()): MonitoringState {
    const cutoff = now - this.db.settings().retention * DAY;
    const open = this.db.rows<Incident>('SELECT * FROM incidents WHERE resolved IS NULL ORDER BY opened DESC, id DESC LIMIT 50');
    const resolved = open.length < 50 ? this.db.rows<Incident>(
      'SELECT * FROM incidents WHERE resolved IS NOT NULL AND resolved >= ? ORDER BY resolved DESC, id DESC LIMIT ?',
      cutoff, 50 - open.length) : [];
    return {
      incidents: [...open, ...resolved],
      maintenance: this.maintenanceWindows(now),
      heartbeats: this.heartbeats(),
      transitions: this.transitions(20, cutoff),
      openCount: this.db.value('SELECT COUNT(*) AS value FROM incidents WHERE resolved IS NULL'),
      resolvedCount: this.db.value('SELECT COUNT(*) AS value FROM incidents WHERE resolved IS NOT NULL AND resolved >= ?', cutoff),
      incidentNext: open.length >= 50 ? open[open.length - 1].opened + ':' + open[open.length - 1].id : null,
      deliveries: this.deliverySummary(now),
    };
  }
  maintenanceWindows(now: number) {
    return this.db.rows<WindowRow>('SELECT * FROM maintenance WHERE ends > ? ORDER BY starts, id', now)
      .map(row => ({ ...row, subjects: this.windowSubjects(row.subjects) }));
  }
  /** Tolerate malformed legacy window subjects: a bad row must never throw from a read or the alarm. */
  private windowSubjects(value: string): string[] {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch { return []; }
  }
  private windowsNow(now: number): MaintenanceWindowNow[] {
    return this.db.rows<{ subjects: string; ends: number }>(
      'SELECT subjects, ends FROM maintenance WHERE starts <= ? AND ends > ? ORDER BY starts, id', now, now)
      .map(row => ({ subjects: this.windowSubjects(row.subjects), ends: row.ends }));
  }
  /** Latest end of the windows covering a subject, or null when it is uncovered. */
  private windowEnd(subject: string, windows: MaintenanceWindowNow[]): number | null {
    let ends: number | null = null;
    for (const window of windows) {
      if (!window.subjects.includes(subject)) continue;
      ends = ends === null ? window.ends : Math.max(ends, window.ends);
    }
    return ends;
  }
  transitions(limit: number, cutoff?: number): MonitorTransition[] {
    return cutoff === undefined
      ? this.db.rows<MonitorTransition>(
        'SELECT id, subject, kind, sequence, event, at, detail FROM monitor_transitions ORDER BY at DESC, sequence DESC, id DESC LIMIT ?', limit)
      : this.db.rows<MonitorTransition>(
        'SELECT id, subject, kind, sequence, event, at, detail FROM monitor_transitions WHERE at >= ? ORDER BY at DESC, sequence DESC, id DESC LIMIT ?',
        cutoff, limit);
  }
  /** Bounded rollout summary for the Overview dashboard (CB26). */
  summary(now: number): MonitoringSummary {
    const heartbeats = this.heartbeats();
    return {
      monitoredJobs: 0,
      openIncidents: this.db.value('SELECT COUNT(*) AS value FROM incidents WHERE resolved IS NULL'),
      overdueHeartbeats: heartbeats.filter(item => item.state === 'overdue').length,
      totalHeartbeats: heartbeats.length,
      activeMaintenance: this.db.value('SELECT COUNT(*) AS value FROM maintenance WHERE starts <= ? AND ends > ?', now, now),
      pendingAlerts: this.db.value('SELECT COUNT(*) AS value FROM heartbeats WHERE pending_failure_id IS NOT NULL') +
        this.db.value('SELECT COUNT(*) AS value FROM jobs WHERE pending_failure_id IS NOT NULL AND deleted = 0'),
    };
  }
  /** Recent alert delivery states for Operations (CB27); retained rows respect retention at read time. */
  deliverySummary(now: number): DeliverySummary {
    const cutoff = now - this.db.settings().retention * DAY;
    return {
      pending: this.db.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NULL'),
      delivered: this.db.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NOT NULL AND finished >= ? AND error IS NULL', cutoff),
      failed: this.db.value('SELECT COUNT(*) AS value FROM deliveries WHERE finished IS NOT NULL AND finished >= ? AND error IS NOT NULL', cutoff),
      recent: this.db.rows<Delivery>(`SELECT d.id, d.target, n.name, d.event, d.tries, d.finished, d.error, d.event_id AS eventId, d.due
        FROM deliveries d LEFT JOIN notifications n ON n.id = d.target
        WHERE d.finished IS NULL OR d.finished >= ? ORDER BY d.due DESC, d.id DESC LIMIT 10`, cutoff),
    };
  }
  incidentPage(cursor: string | undefined, state: 'open' | 'resolved', limit = 50, now = Date.now()): MonitoringIncidentPage {
    const bound = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
    const anchor = cursor ? /^(\d+):([0-9a-f-]{36})$/i.exec(cursor) : null;
    if (cursor && !anchor) invalid('Invalid incident cursor');
    const at = anchor ? Number(anchor[1]) : null;
    const id = anchor ? anchor[2] : null;
    const column = state === 'open' ? 'opened' : 'resolved';
    const cutoff = now - this.db.settings().retention * DAY;
    const where = [state === 'open' ? 'resolved IS NULL' : 'resolved IS NOT NULL AND resolved >= ?'];
    const values: (number | string)[] = state === 'open' ? [] : [cutoff];
    if (at !== null && id !== null) {
      where.push(`(${column} < ? OR ${column} = ? AND id < ?)`);
      values.push(at, at, id);
    }
    const rows = this.db.rows<Incident>(`SELECT * FROM incidents WHERE ${where.join(' AND ')}
      ORDER BY ${column} DESC, id DESC LIMIT ?`, ...values, bound + 1);
    const last = rows[bound - 1];
    return { rows: rows.slice(0, bound), next: rows.length > bound ? last[column] + ':' + last.id : null, state,
      counts: { open: this.db.value('SELECT COUNT(*) AS value FROM incidents WHERE resolved IS NULL'),
        resolved: this.db.value('SELECT COUNT(*) AS value FROM incidents WHERE resolved IS NOT NULL AND resolved >= ?', cutoff) } };
  }
  private openIncident(subject: string, name: string, now: number) {
    if (!this.db.one('SELECT 1 FROM incidents WHERE subject = ? AND resolved IS NULL LIMIT 1', subject)) {
      this.db.write('INSERT INTO incidents (id, subject, name, opened) VALUES (?, ?, ?, ?)', crypto.randomUUID(), subject, name, now);
    }
  }
  /** Older or pruned runs fall back to the current generation's persisted failure streak. */
  jobFailurePending(job: JobRow) {
    const latest = this.db.one<{ event: string; revision: number | null }>(`
      SELECT t.event, r.revision FROM monitor_transitions t
      LEFT JOIN runs r ON r.id = t.batch AND r.job_id = t.subject
      WHERE t.subject = ? ORDER BY t.sequence DESC LIMIT 1`, job.id);
    if (latest && latest.event !== 'failure') return false;
    return latest?.revision != null ? latest.revision === job.execution_revision : job.failures > 0;
  }
  /** Whether an open private incident exists for a subject. */
  hasOpenIncident(subject: string) {
    return !!this.db.one('SELECT 1 FROM incidents WHERE subject = ? AND resolved IS NULL LIMIT 1', subject);
  }
  incident(subject: string, name: string, failures: number, now: number,
      thresholds: Pick<JobMonitorSettings, 'failureThreshold' | 'recoveryThreshold'>, successes: number) {
    if (failures >= thresholds.failureThreshold) this.openIncident(subject, name, now);
    if (failures === 0 && successes >= thresholds.recoveryThreshold &&
      this.db.one('SELECT 1 FROM incidents WHERE subject = ? AND resolved IS NULL LIMIT 1', subject)) {
      this.closeIncident(subject, now);
      return true;
    }
    return false;
  }
  closeIncident(subject: string, now: number) {
    this.db.write('UPDATE incidents SET resolved = ? WHERE subject = ? AND resolved IS NULL', now, subject);
    this.db.invalidateCleanup(now);
  }
  /**
   * Resolve an open incident because the monitoring generation that opened it no longer applies.
   * This is administrative, not observed recovery: no recovery transition or notification is sent,
   * and the reason records why the episode ended.
   */
  supersedeIncident(subject: string, now: number, reason: string) {
    this.db.write('UPDATE incidents SET resolved = ?, reason = ? WHERE subject = ? AND resolved IS NULL',
      now, reason, subject);
    this.db.invalidateCleanup(now);
  }
  acknowledge(id: string, now: number): Incident {
    this.db.write('UPDATE incidents SET acknowledged = ? WHERE id = ? AND acknowledged IS NULL', now, id);
    const incident = this.db.one<Incident>('SELECT * FROM incidents WHERE id = ?', id);
    if (!incident) throw new ApiError(404, 'not_found', 'Incident not found');
    return incident;
  }

  inMaintenance(subject: string, now: number) {
    return this.db.rows<{ subjects: string }>('SELECT subjects FROM maintenance WHERE starts <= ? AND ends > ?', now, now)
      .some(row => this.windowSubjects(row.subjects).includes(subject));
  }
  activeMaintenanceSubjects(now: number) {
    return new Set(this.db.rows<{ subjects: string }>('SELECT subjects FROM maintenance WHERE starts <= ? AND ends > ?', now, now)
      .flatMap(row => this.windowSubjects(row.subjects)));
  }
  private isMonitor(id: string) {
    const job = this.db.job(id);
    return !!job || !!this.heartbeat(id);
  }
  scheduleMaintenance(input: Record<string, unknown>, now: number) {
    const name = string(input.name, 'Name', 100, 1);
    const starts = integer(input.starts, 'Start', 0, 8.64e15);
    const ends = integer(input.ends, 'End', 0, 8.64e15);
    if (ends <= Math.max(now, starts)) invalid('End must be after the start and in the future');
    if (!Array.isArray(input.subjects) || !input.subjects.length || input.subjects.length > 20) invalid('Choose 1–20 monitors');
    const subjects = [...new Set(input.subjects.map(id => string(id, 'Monitor', 36, 36)))];
    if (!subjects.every(id => this.isMonitor(id))) invalid('Choose existing monitors');
    if (this.db.value('SELECT COUNT(*) AS value FROM maintenance WHERE ends > ?', now) >= MAX_MAINTENANCE_WINDOWS) {
      invalid('Remove a maintenance window first');
    }
    const id = crypto.randomUUID();
    this.db.write('INSERT INTO maintenance VALUES (?, ?, ?, ?, ?)', id, name, JSON.stringify(subjects), starts, ends);
    this.db.invalidateCleanup(ends);
    return { id, name, subjects, starts, ends } satisfies MaintenanceWindow;
  }
  cancelMaintenance(id: string, now = Date.now()) {
    const row = this.db.one<Pick<WindowRow, 'subjects' | 'starts' | 'ends'>>(
      'SELECT subjects, starts, ends FROM maintenance WHERE id = ?', id);
    this.db.write('DELETE FROM maintenance WHERE id = ?', id);
    if (row && row.starts <= now && row.ends > now) {
      const stillCovered = this.activeMaintenanceSubjects(now);
      for (const subject of this.windowSubjects(row.subjects)) {
        if (stillCovered.has(subject)) continue;
        // Only cancelling active coverage drops its suppressed alerts. An expired window is
        // still eligible for normal reassessment, and a future window never suppressed anything.
        this.db.write('UPDATE heartbeats SET pending_failure_id = NULL WHERE id = ?', subject);
        this.db.write('UPDATE jobs SET pending_failure_id = NULL WHERE id = ?', subject);
      }
    }
    this.db.invalidateCleanup();
  }

  /**
   * One transition evaluator for every monitor state change. The transition id becomes the
   * event generation bound to queued deliveries, so a late recovery supersedes an earlier failure.
   */
  recordTransition(subject: string, kind: 'job' | 'heartbeat', event: HeartbeatAlertEvent, detail: string,
      now: number, batch: string | null = null): Transition {
    const sequence = this.db.one<{ sequence: number }>(
      'SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM monitor_transitions WHERE subject = ?', subject)!.sequence;
    const id = crypto.randomUUID();
    this.db.write('INSERT INTO monitor_transitions (id, subject, kind, sequence, event, at, batch, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, subject, kind, sequence, event, now, batch, detail);
    if (kind === 'heartbeat' && event === 'recovery') {
      this.db.write('UPDATE heartbeats SET pending_failure_id = NULL WHERE id = ?', subject);
    }
    return { id, sequence };
  }

  private heartbeat(id: string) { return this.db.one<HeartbeatRow>('SELECT * FROM heartbeats WHERE id = ?', id); }
  heartbeats() {
    const defaults = this.db.notificationDefaults();
    return this.db.rows<HeartbeatRow>('SELECT * FROM heartbeats ORDER BY name, id').map(row => this.heartbeatView(row, defaults));
  }
  getHeartbeat(id: string) {
    const row = this.heartbeat(id);
    return row ? this.heartbeatView(row) : null;
  }
  heartbeatDetails(id: string) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    return { monitor: this.heartbeatView(row), history: this.history(row) };
  }
  private history(row: HeartbeatRow, entries: HeartbeatEvent[] = []): HeartbeatEvent[] {
    let stored: HeartbeatEvent[] = [];
    try {
      const parsed = JSON.parse(row.history) as unknown;
      if (Array.isArray(parsed)) stored = parsed.filter(
        (entry): entry is HeartbeatEvent => !!entry && typeof entry === 'object' && !Array.isArray(entry));
    } catch { /* Tolerate malformed legacy history instead of failing a ping or the alarm. */ }
    return [...entries, ...stored].slice(0, 40);
  }
  private customPolicy(row: Pick<HeartbeatRow, 'notification_policy'>): HeartbeatCustomPolicy | null {
    if (!row.notification_policy) return null;
    try {
      const value = JSON.parse(row.notification_policy) as { mode?: unknown; notificationIds?: unknown; events?: unknown } | null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const mode = value.mode === 'off' ? 'off' : 'custom';
      const notificationIds = Array.isArray(value.notificationIds)
        ? value.notificationIds.filter((id): id is string => typeof id === 'string') : [];
      const events = Array.isArray(value.events)
        ? value.events.filter((event): event is HeartbeatAlertEvent => event === 'failure' || event === 'recovery') : undefined;
      return { mode, notificationIds, ...(events?.length ? { events } : {}) };
    } catch {
      return null;
    }
  }
  private heartbeatPolicy(input: Record<string, unknown>, previous: string | null = null) {
    if (input.notificationMode === undefined) return previous;
    const mode = input.notificationMode;
    if (mode === 'default') return null;
    if (mode === 'off') return JSON.stringify({ mode, notificationIds: [] });
    if (mode !== 'custom' || !Array.isArray(input.notificationIds) || input.notificationIds.length > 8) invalid('Choose up to eight notification destinations');
    const notificationIds = [...new Set(input.notificationIds.map(id => string(id, 'Notification ID', 36, 36)))];
    if (!notificationIds.every(id => this.db.one('SELECT 1 FROM notifications WHERE id = ?', id))) invalid('Choose existing notification destinations');
    let events: HeartbeatAlertEvent[] | undefined;
    if (input.notificationEvents !== undefined) {
      if (!Array.isArray(input.notificationEvents)) invalid('Select valid alert events');
      events = [...new Set(input.notificationEvents.filter((event): event is HeartbeatAlertEvent =>
        event === 'failure' || event === 'recovery'))];
      if (!events.length) invalid('Select at least one alert event');
    } else if (previous) {
      try {
        const saved = JSON.parse(previous) as HeartbeatCustomPolicy;
        if (saved.mode === 'custom' && Array.isArray(saved.events) && saved.events.length) events = saved.events;
      } catch { /* Preserve malformed legacy policies through the runtime fallback. */ }
    }
    return JSON.stringify({ mode, notificationIds, ...(events ? { events } : {}) });
  }
  /** The alert policy a heartbeat effectively uses, including default-event gaps (M07). */
  private heartbeatDeliveryPolicy(row: Pick<HeartbeatRow, 'notification_policy'>,
      defaults = this.db.notificationDefaults(), existingTarget?: string): NotificationPolicy {
    const custom = this.customPolicy(row);
    const source = defaults && typeof defaults === 'object' ? defaults : {} as NotificationPolicy;
    const defaultIds = Array.isArray(source.notificationIds) ? source.notificationIds : [];
    const defaultEvents = Array.isArray(source.events) ? source.events : [];
    const threshold = typeof source.threshold === 'number' ? source.threshold : 3;
    if (custom?.mode === 'off') return { notificationIds: [], events: [], threshold };
    if (custom) {
      const events = (custom.events ?? []).filter((event): event is HeartbeatAlertEvent => event === 'failure' || event === 'recovery');
      return {
        notificationIds: custom.notificationIds.filter(id => existingTarget === undefined
          ? !!this.db.one('SELECT 1 FROM notifications WHERE id = ?', id) : id === existingTarget),
        events: events.length ? events : ['failure', 'recovery'], threshold };
    }
    return { notificationIds: defaultIds,
      events: defaultEvents.filter((event): event is HeartbeatAlertEvent => event === 'failure' || event === 'recovery'),
      threshold };
  }
  heartbeatDeliveryAllowed(id: string, target: string, event: string, defaults: NotificationPolicy) {
    const row = this.db.one<Pick<HeartbeatRow, 'state' | 'notification_policy'>>(
      'SELECT state, notification_policy FROM heartbeats WHERE id = ?', id);
    if (!row || row.state === 'paused' || row.state === 'disabled') return null;
    const policy = this.heartbeatDeliveryPolicy(row, defaults, target);
    return policy.notificationIds.includes(target) && policy.events.some(selected => selected === event);
  }
  editHeartbeat(id: string, input: Record<string, unknown>, now: number) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    if (input.revision !== undefined && input.revision !== row.revision) {
      throw new ApiError(409, 'conflict', 'Monitor changed. Reload before saving.');
    }
    const name = string(input.name, 'Name', 100, 1).trim() || invalid('Enter a monitor name');
    const interval = integer(input.interval, 'Interval minutes', 5, 1440);
    const grace = integer(input.grace, 'Grace minutes', 0, interval);
    const deadline = row.deadline === null || row.interval === interval && row.grace === grace
      ? row.deadline : (row.last_ping ?? now) + (interval + grace) * minute;
    // A timing-policy edit is not recovery evidence: an overdue monitor stays overdue until it pings.
    this.db.write('UPDATE heartbeats SET name = ?, interval = ?, grace = ?, deadline = ?, state = ?, ' +
      'notification_policy = ?, revision = revision + 1 WHERE id = ?',
      name, interval, grace, deadline, row.state, this.heartbeatPolicy(input, row.notification_policy), id);
    return this.heartbeatView(this.heartbeat(id)!);
  }
  pauseHeartbeat(id: string, paused: boolean, now: number) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    if (row.state === 'disabled') invalid('Generate a new token before resuming this monitor');
    if (paused && row.state !== 'paused' || !paused && row.state === 'paused') {
      // Pause/resume never fabricate a recovery: the incident and any suppressed failure stay until a ping or a window end decides them.
      this.db.write('UPDATE heartbeats SET state = ?, deadline = ?, last_ping = ?, history = ?, revision = revision + 1 WHERE id = ?',
        paused ? 'paused' : 'waiting', paused ? null : now + (row.interval + row.grace) * minute, paused ? row.last_ping : null,
        JSON.stringify(this.history(row, [{ event: paused ? 'paused' : 'resumed', at: now }])), id);
    }
    return this.heartbeatView(this.heartbeat(id)!);
  }
  private heartbeatView(row: HeartbeatRow, defaults = this.db.notificationDefaults()): HeartbeatMonitor {
    const { id, name, interval, grace, last_ping: lastPing, last_start: lastStart = null, deadline, state, last_missed: lastMissed,
      last_recovered: lastRecovered, revision, pending_failure_id: pendingFailureId } = row;
    const custom = this.customPolicy(row);
    const mode = custom?.mode ?? 'default';
    const storedIds = custom?.notificationIds ?? [];
    const notificationIds = mode === 'custom'
      ? storedIds.filter(id => !!this.db.one('SELECT 1 FROM notifications WHERE id = ?', id)) : storedIds;
    const customEvents = [...(custom?.events ?? [])];
    const source = defaults && typeof defaults === 'object' ? defaults : {} as NotificationPolicy;
    const defaultIds = Array.isArray(source.notificationIds) ? source.notificationIds : [];
    const defaultEvents = Array.isArray(source.events) ? source.events : [];
    const configured: HeartbeatAlertEvent[] = mode === 'off' ? [] : mode === 'custom'
      ? (customEvents.length ? customEvents : ['failure', 'recovery'])
      : defaultEvents.filter((event): event is HeartbeatAlertEvent => event === 'failure' || event === 'recovery');
    const destinationIds = mode === 'default' ? defaultIds : notificationIds;
    const warning = mode === 'off' ? null
      : !destinationIds.length ? (mode === 'custom' ? 'No destinations are selected, so this monitor stays silent.'
        : 'Workspace defaults have no notification destinations yet.')
      : !configured.includes('failure') ? (mode === 'default'
        ? 'Workspace defaults never send failure alerts, so this monitor stays silent when its deadline passes.'
        : 'Failure alerts are not selected, so this monitor stays silent when its deadline passes.') : null;
    return { id, name, interval, grace, lastPing, lastStart, deadline, state, lastMissed, lastRecovered, revision,
      notificationMode: mode, notificationIds, notificationEvents: configured,
      effectiveEvents: mode === 'off' ? [] : configured, notificationWarning: warning,
      pendingRecovery: pendingFailureId ? true : undefined };
  }
  createHeartbeat(input: Record<string, unknown>, digest: string | null, now: number, own: string) {
    if (this.db.value('SELECT COUNT(*) AS value FROM heartbeats') >= MAX_HEARTBEATS) invalid('Remove a heartbeat monitor first');
    const id = crypto.randomUUID();
    const name = string(input.name, 'Name', 100, 1).trim() || invalid('Enter a monitor name');
    const interval = integer(input.interval, 'Interval minutes', 5, 1440);
    const grace = integer(input.grace, 'Grace minutes', 0, interval);
    this.db.write(`INSERT INTO heartbeats (id, name, interval, grace, token_digest, deadline, state, notification_policy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, name, interval, grace, digest,
      digest ? now + (interval + grace) * minute : null, digest ? 'waiting' : 'disabled', this.heartbeatPolicy(input));
    if (this.db.get('hostname', '') !== own) this.db.set('hostname', own);
    return this.heartbeatView(this.heartbeat(id)!);
  }
  changeHeartbeat(id: string, action: 'rotate' | 'revoke' | 'delete', digest: string | null, now: number) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    if (action !== 'rotate') {
      this.db.write(`UPDATE deliveries SET finished = ?, error = 'Heartbeat disabled'
        WHERE lease IS NULL AND finished IS NULL AND run_id IN (SELECT id FROM runs WHERE job_id = ?)`, now, id);
      this.db.invalidateCleanup(now);
    }
    if (action === 'delete') {
      this.closeIncident(id, now);
      this.db.write('DELETE FROM heartbeats WHERE id = ?', id);
    }
    else if (action === 'revoke') {
      this.closeIncident(id, now);
      this.db.write("UPDATE heartbeats SET token_digest = NULL, deadline = NULL, state = 'disabled', pending_failure_id = NULL, revision = revision + 1 WHERE id = ?", id);
    }
    else if (row.state === 'disabled') {
      this.db.write("UPDATE heartbeats SET token_digest = ?, deadline = ?, last_ping = NULL, state = 'waiting', pending_failure_id = NULL, revision = revision + 1 WHERE id = ?",
        digest, now + (row.interval + row.grace) * minute, id);
    } else this.db.write('UPDATE heartbeats SET token_digest = ?, revision = revision + 1 WHERE id = ?', digest, id);
    return { ok: true };
  }
  async pingDigest(req: Request) {
    const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1];
    if (!validToken(token)) throw new ApiError(401, 'heartbeat_credentials', 'Invalid heartbeat credentials');
    return hash(token);
  }
  /** Reserve one of a client's per-minute failed heartbeat attempts before credentials are checked. */
  async guard(address: string | null, now: number) {
    const client = address && ipaddr.isValid(address) ? ipaddr.process(address).toString() : null;
    const key = client ? await hash('croncoil-heartbeat:' + client) : 'unavailable';
    const at = Math.floor(now / 60000);
    this.db.write('DELETE FROM heartbeat_failures WHERE minute < ?', at);
    const reserved = this.db.write(`INSERT INTO heartbeat_failures VALUES (?, ?, 1)
      ON CONFLICT(client) DO UPDATE SET count = count + 1 WHERE count < 30`, key, at);
    if (!reserved) throw new ApiError(429, 'rate_limit', 'Too many heartbeat attempts. Try again in one minute.');
    return { key, minute: at };
  }
  release(slot: { key: string; minute: number }) {
    this.db.write('UPDATE heartbeat_failures SET count = MAX(count - 1, 0) WHERE client = ? AND minute = ?', slot.key, slot.minute);
  }
  /** The duplicate-success debounce only applies while healthy, with no episode, and on the same monitor revision. */
  private duplicateSuccess(row: HeartbeatRow, now: number) {
    if (row.last_ping === null || now - row.last_ping >= row.interval * minute / 2) return false;
    if (row.state !== 'healthy' || this.hasOpenIncident(row.id)) return false;
    const [last] = this.history(row);
    // A start marks a fresh execution, so accept its first completion even within the debounce window.
    if (last?.event !== 'received' && last?.event !== 'recovered') return false;
    // Rotating a token, editing timing or any monitor save bumps the revision, so the next ping is fresh.
    // Entries written before revisions were recorded are not proof of a duplicate.
    const revision = (last as StoredHeartbeatEvent).revision;
    return revision !== undefined && revision === row.revision;
  }
  private pingTarget(id: string, digest: string, now: number, status: 'start' | 'success' | 'fail' = 'success') {
    const row = this.heartbeat(id);
    if (!row?.token_digest || row.token_digest !== digest) throw new ApiError(401, 'heartbeat_credentials', 'Invalid heartbeat credentials');
    if (row.state === 'paused') return undefined;
    if (status === 'success' && this.duplicateSuccess(row, now)) return undefined;
    // A second /fail for the same overdue episode is an idempotent no-op: one failed entry, one transition, one alert (R9).
    if (status === 'fail' && row.state === 'overdue') return undefined;
    return row;
  }
  canPing(id: string, digest: string, now: number, status: 'start' | 'success' | 'fail' = 'success') {
    return !!this.pingTarget(id, digest, now, status);
  }
  ping(id: string, digest: string, now: number, report: { status?: 'start' | 'success' | 'fail'; message?: string } = {}) {
    const status = report.status ?? 'success';
    const row = this.pingTarget(id, digest, now, status);
    if (!row) return;
    if (status === 'start') {
      this.db.write('UPDATE heartbeats SET last_start = ?, history = ? WHERE id = ?',
        now, JSON.stringify(this.history(row, [{ event: 'started', at: now, revision: row.revision } as StoredHeartbeatEvent])), id);
      return;
    }
    if (status === 'fail') {
      const detail = report.message?.trim() ? row.name + ' reported failure: ' + report.message.trim().slice(0, 120)
        : row.name + ' reported failure';
      const failure = this.recordTransition(row.id, 'heartbeat', 'failure', detail, now, 'ping-fail');
      this.openIncident(row.id, row.name, now);
      this.heartbeatAlert({ ...row, state: 'overdue' }, 'failure', now, failure);
      this.db.write(`UPDATE heartbeats SET state = 'overdue', last_missed = ?, history = ? WHERE id = ?`,
        now, JSON.stringify(this.history(row,
          [{ event: 'failed', at: now, id: failure.id, sequence: failure.sequence, revision: row.revision } as StoredHeartbeatEvent])), id);
      return;
    }
    const missed = row.state !== 'overdue' && row.deadline !== null && row.deadline <= now;
    const episode = row.state === 'overdue' || this.hasOpenIncident(row.id);
    const entries: HeartbeatEvent[] = [];
    let recovery: Transition | undefined;
    if (missed && !episode) {
      // A late ping that answers the deadline before the alarm records the miss but never opens an incident
      // or pages anyone for a failure that the same ping recovers (R4/S5).
      entries.push({ event: 'received', at: now, revision: row.revision } as StoredHeartbeatEvent);
      entries.push({ event: 'missed', at: row.deadline! });
    } else if (episode) {
      recovery = this.recordTransition(row.id, 'heartbeat', 'recovery', row.name + ' heartbeat recovered', now, 'ping');
      entries.push({ event: 'recovered', at: now, id: recovery.id, sequence: recovery.sequence, revision: row.revision } as StoredHeartbeatEvent);
      if (missed) entries.push({ event: 'missed', at: row.deadline! });
      this.closeIncident(row.id, now);
    } else {
      entries.push({ event: 'received', at: now, revision: row.revision } as StoredHeartbeatEvent);
    }
    if (recovery) this.heartbeatAlert(row, 'recovery', now, recovery);
    this.db.write(`UPDATE heartbeats SET last_ping = ?, deadline = ?, state = 'healthy',
      last_missed = ?, last_recovered = ?, history = ? WHERE id = ?`, now, now + (row.interval + row.grace) * minute,
      missed ? row.deadline : row.last_missed, recovery ? now : row.last_recovered,
      JSON.stringify(this.history(row, entries)), id);
  }
  heartbeatDue() {
    return this.db.one<{ at: number | null }>("SELECT MIN(deadline) AS at FROM heartbeats WHERE state IN ('waiting', 'healthy')")?.at ?? Infinity;
  }
  /** When a failure alert is waiting for its maintenance window to end, wake at the earliest end. */
  maintenanceDue(now: number) {
    const pending = new Set<string>([
      // A paused monitor keeps its pending failure but cannot act on it, so it must not keep
      // re-arming the alarm (M8); resuming re-arms the reevaluation.
      ...this.db.rows<{ id: string }>("SELECT id FROM heartbeats WHERE pending_failure_id IS NOT NULL AND state <> 'paused'"),
      ...this.db.rows<{ id: string }>('SELECT id FROM jobs WHERE pending_failure_id IS NOT NULL AND deleted = 0'),
    ].map(row => row.id));
    if (!pending.size) return Infinity;
    const windows = this.windowsNow(now);
    let wait: number | null = null;
    for (const subject of pending) {
      const ends = this.windowEnd(subject, windows);
      // An uncovered row is processed by the alarm that asked, so it is due now. Everything else
      // waits for the earliest window end instead of re-arming a no-progress 5 ms alarm (M8).
      if (ends === null) return 0;
      wait = wait === null ? ends : Math.min(wait, ends);
    }
    return wait ?? Infinity;
  }
  /** Reevaluate failure alerts that maintenance suppressed once the window is over (M02). */
  reevaluateMaintenance(now: number) {
    let changed = false;
    const windows = this.windowsNow(now);
    const clearHeartbeat = (id: string) => {
      this.db.write('UPDATE heartbeats SET pending_failure_id = NULL WHERE id = ?', id);
      changed = true;
    };
    // Every uncovered row is processed in this alarm; covered rows stay in one bounded batch (M8).
    const heartbeatPlan = this.db.rows<HeartbeatRow>('SELECT * FROM heartbeats WHERE pending_failure_id IS NOT NULL')
      .map(row => ({ row, ends: this.windowEnd(row.id, windows) }))
      .sort((a, b) => Number(a.ends !== null) - Number(b.ends !== null));
    let coveredHeartbeats = 0;
    for (const { row, ends } of heartbeatPlan) {
      // Pause suspends monitoring without fabricating recovery: keep the suppressed failure and
      // the open incident, and never let it consume the bounded batch.
      if (row.state === 'paused') continue;
      if (ends !== null && coveredHeartbeats++ >= 20) continue;
      const pending = row.pending_failure_id;
      if (!pending) {
        clearHeartbeat(row.id);
        continue;
      }
      // Disabled and genuinely recovered monitors settle the pending alert. A resumed monitor is
      // 'waiting' but its incident is still open, so it is not a recovery.
      if (row.state === 'disabled' || row.state === 'healthy' || row.state === 'waiting' && !this.hasOpenIncident(row.id)) {
        clearHeartbeat(row.id);
        continue;
      }
      if (ends !== null) continue;
      const transition = this.db.one<{ detail: string | null; sequence: number }>(
        'SELECT detail, sequence FROM monitor_transitions WHERE id = ?', pending);
      const newer = transition && this.db.one(
        'SELECT 1 FROM monitor_transitions WHERE subject = ? AND sequence > ? LIMIT 1', row.id, transition.sequence);
      const policy = this.heartbeatDeliveryPolicy(row);
      if (!transition || newer ||
          this.db.one("SELECT 1 FROM deliveries WHERE event_id = ? AND (error IS NULL OR error <> 'Suppressed by maintenance') LIMIT 1", pending) ||
          !policy.notificationIds.length || !policy.events.includes('failure')) {
        clearHeartbeat(row.id);
        continue;
      }
      // Suppressed deliveries never reached a recipient; replace them with the reevaluated delivery.
      this.db.write("DELETE FROM deliveries WHERE event_id = ? AND error = 'Suppressed by maintenance' AND finished IS NOT NULL AND lease IS NULL", pending);
      const run = this.alertRun(row.id, row.name, 'heartbeat-failure', now);
      this.deliver(run, policy, 'failure', transition.detail ?? row.name + ' missed its heartbeat deadline', now, pending);
      clearHeartbeat(row.id);
    }
    const clearJob = (id: string) => {
      this.db.write('UPDATE jobs SET pending_failure_id = NULL WHERE id = ?', id);
      changed = true;
    };
    const jobPlan = this.db.rows<JobRow>('SELECT * FROM jobs WHERE pending_failure_id IS NOT NULL')
      .map(job => ({ job, ends: this.windowEnd(job.id, windows) }))
      .sort((a, b) => Number(a.ends !== null) - Number(b.ends !== null));
    let coveredJobs = 0;
    for (const { job, ends } of jobPlan) {
      if (ends !== null && coveredJobs++ >= 20) continue;
      const pending = job.pending_failure_id;
      if (!pending) {
        clearJob(job.id);
        continue;
      }
      if (job.deleted || job.failures === 0 || job.last === 'success') {
        clearJob(job.id);
        continue;
      }
      if (ends !== null) continue;
      const transition = this.db.one<{ detail: string | null; sequence: number; batch: string | null }>(
        'SELECT detail, sequence, batch FROM monitor_transitions WHERE id = ?', pending);
      const newer = transition && this.db.one(
        'SELECT 1 FROM monitor_transitions WHERE subject = ? AND sequence > ? LIMIT 1', job.id, transition.sequence);
      const config = this.db.config(job);
      const policy = config.notificationMode === 'default' ? this.db.notificationDefaults() : config;
      const targets = Array.isArray(policy.notificationIds) ? policy.notificationIds : [];
      const selected = Array.isArray(policy.events) ? policy.events : [];
      const threshold = typeof policy.threshold === 'number' ? policy.threshold : 3;
      const events = (['failure', ...(repeatedFailure(job.failures, threshold) ? ['repeated'] : [])] as ('failure' | 'repeated')[])
        .filter(event => selected.includes(event));
      if (!transition || newer || config.notificationMode === 'off' || !targets.length || !events.length) {
        clearJob(job.id);
        continue;
      }
      let run = transition.batch && this.db.one('SELECT 1 FROM runs WHERE id = ?', transition.batch) ? transition.batch : null;
      if (!run) {
        run = crypto.randomUUID();
        this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
          VALUES (?, ?, ?, ?, 'maintenance', ?, 'failure', ?)`, run, job.id, job.name,
          job.execution_revision, now, now);
      }
      // Suppressed queued deliveries never reached a recipient; replace them with the reevaluated delivery.
      this.db.write("DELETE FROM deliveries WHERE event_id = ? AND error = 'Suppressed by maintenance' AND finished IS NOT NULL AND lease IS NULL", pending);
      for (const event of events) {
        if (this.db.one(`SELECT 1 FROM deliveries WHERE event_id = ? AND event = ?
          AND (error IS NULL OR error <> 'Suppressed by maintenance') LIMIT 1`, pending, event)) continue;
        const message = event === 'repeated' ? job.name + ' has failed ' + job.failures + ' times in a row'
          : job.name + ' failed';
        this.deliver(run, { ...policy, notificationIds: targets }, event, message, now, pending);
      }
      clearJob(job.id);
    }
    if (changed) this.db.invalidateCleanup(now);
  }
  expireHeartbeats(now: number) {
    for (const row of this.db.rows<HeartbeatRow>("SELECT * FROM heartbeats WHERE state IN ('waiting', 'healthy') AND deadline <= ? LIMIT 20", now)) {
      const transition = this.recordTransition(row.id, 'heartbeat', 'failure', row.name + ' missed its heartbeat deadline', now, 'alarm');
      this.db.write("UPDATE heartbeats SET state = 'overdue', last_missed = ?, history = ? WHERE id = ?",
        row.deadline ?? now, JSON.stringify(this.history(row,
          [{ event: 'missed', at: row.deadline ?? now, id: transition.id, sequence: transition.sequence }])), row.id);
      this.openIncident(row.id, row.name, now);
      this.heartbeatAlert({ ...row, state: 'overdue' }, 'failure', now, transition);
    }
  }
  /** Insert a finished run for a heartbeat alert without aborting on the runs unique key (R18). */
  private alertRun(subject: string, name: string, source: string, now: number) {
    const run = crypto.randomUUID();
    for (let offset = 0; offset < 5; offset++) {
      const inserted = this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
        VALUES (?, ?, ?, 0, ?, ?, 'heartbeat', ?) ON CONFLICT(job_id, revision, source, scheduled) DO NOTHING`,
        run, subject, name, source, now + offset, now);
      if (inserted) return run;
    }
    // Pathological density: give the source a suffix instead of throwing from the alarm transaction.
    this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, 0, ?, ?, 'heartbeat', ?)`, run, subject, name, source + ':' + run.slice(0, 8), now, now);
    return run;
  }
  private heartbeatAlert(row: HeartbeatRow, event: HeartbeatAlertEvent, now: number, transition?: Transition) {
    const policy = this.heartbeatDeliveryPolicy(row);
    if (!transition || !policy.notificationIds.length || !policy.events.includes(event)) return;
    if (this.inMaintenance(row.id, now)) {
      // Keep the failure pending so the alarm reevaluates it when the window ends,
      // unless a newer transition already superseded it (for example a same-ping recovery).
      if (event === 'failure' && !this.db.one(
        'SELECT 1 FROM monitor_transitions WHERE subject = ? AND sequence > ? LIMIT 1', row.id, transition.sequence)) {
        this.db.write('UPDATE heartbeats SET pending_failure_id = ? WHERE id = ?', transition.id, row.id);
      }
      return;
    }
    // Attach queued deliveries to a finished transition so existing delivery retention applies.
    const run = this.alertRun(row.id, row.name, 'heartbeat-' + event, now);
    this.db.invalidateCleanup(now);
    this.deliver(run, policy, event,
      row.name + (event === 'failure' ? ' missed its heartbeat deadline' : ' heartbeat recovered'), now, transition.id);
  }
  deliver(run: string, policy: NotificationPolicy, event: NotificationPolicy['events'][number], message: string, now: number,
      eventId?: string | null) {
    const transition = event === 'failure' && eventId
      ? this.db.one<{ subject: string; sequence: number }>('SELECT subject, sequence FROM monitor_transitions WHERE id = ?', eventId)
      : undefined;
    for (const target of policy.notificationIds) {
      if (eventId && this.db.one('SELECT 1 FROM deliveries WHERE target = ? AND event_id = ? AND event = ? LIMIT 1',
          target, eventId, event)) continue;
      const revision = this.db.one<{ revision: number }>('SELECT revision FROM notifications WHERE id = ?', target)?.revision ?? 1;
      if (transition) {
        // The dispatcher already suppresses these older, unsent events. Reuse their pending row
        // when a quota hold lets a monitor record several failures before it can send an alert.
        const earlier = this.db.one<{ id: string }>(`SELECT d.id FROM deliveries d
          JOIN monitor_transitions t ON t.id = d.event_id
          WHERE d.target = ? AND d.event = ? AND d.finished IS NULL AND d.lease IS NULL AND d.tries = 0
            AND d.event_id IS NOT NULL AND t.subject = ? AND t.sequence < ?
          ORDER BY t.sequence DESC LIMIT 1`, target, event, transition.subject, transition.sequence);
        if (earlier) {
          this.db.write('UPDATE deliveries SET run_id = ?, message = ?, due = ?, event_id = ?, target_revision = ? WHERE id = ?',
            run, message, now, eventId!, revision, earlier.id);
          continue;
        }
      }
      this.db.write('INSERT OR IGNORE INTO deliveries (id, run_id, target, event, message, due, event_id, target_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        run + ':' + target + ':' + event, run, target, event, message, now, eventId ?? null, revision);
    }
  }
}
