import type { HeartbeatEvent, HeartbeatMonitor, Incident, MaintenanceWindow, MonitoringState, NotificationPolicy } from '../src/model';
import { hash, randomToken, validToken } from './crypto';
import { type JobRow, Store } from './storage';
import { ApiError, integer, invalid, object, string } from './validation';

const minute = 60_000;
export const objectId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type HeartbeatRow = Omit<HeartbeatMonitor, 'lastPing' | 'lastMissed' | 'lastRecovered'> & {
  history: string; notification_policy: string | null;
  token_digest: string | null; last_ping: number | null; last_missed: number | null; last_recovered: number | null;
};
type WindowRow = Omit<MaintenanceWindow, 'subjects'> & { subjects: string };

export function monitorTags(tags: string[]) { return tags.some(tag => tag.toLowerCase() === 'monitor'); }

export class Monitoring {
  constructor(private db: Store) {}

  hasJobMonitor(jobId: string) {
    return !!this.db.one('SELECT 1 FROM job_monitors WHERE job_id = ? LIMIT 1', jobId);
  }
  state(now: number): MonitoringState {
    const open = this.db.rows<Incident>('SELECT * FROM incidents WHERE resolved IS NULL ORDER BY opened DESC LIMIT 50');
    const resolved = open.length < 50 ? this.db.rows<Incident>(
      'SELECT * FROM incidents WHERE resolved IS NOT NULL ORDER BY resolved DESC LIMIT ?', 50 - open.length) : [];
    return {
      incidents: [...open, ...resolved],
      maintenance: this.maintenanceWindows(now),
      heartbeats: this.heartbeats(),
    };
  }
  maintenanceWindows(now: number) {
    return this.db.rows<WindowRow>('SELECT * FROM maintenance WHERE ends > ? ORDER BY starts, id', now)
      .map(row => ({ ...row, subjects: JSON.parse(row.subjects) as string[] }));
  }
  incident(subject: string, name: string, failures: number, previous: number, now: number) {
    if (failures >= 2) {
      if (!this.db.one('SELECT 1 FROM incidents WHERE subject = ? AND resolved IS NULL', subject)) {
        this.db.write('INSERT INTO incidents (id, subject, name, opened) VALUES (?, ?, ?, ?)', crypto.randomUUID(), subject, name, now);
      }
    } else if (failures === 0 && previous >= 2) this.closeIncident(subject, now);
  }
  closeIncident(subject: string, now: number) {
    this.db.write('UPDATE incidents SET resolved = ? WHERE subject = ? AND resolved IS NULL', now, subject);
    this.db.invalidateCleanup(now);
  }
  acknowledge(id: string, now: number): Incident {
    this.db.write('UPDATE incidents SET acknowledged = ? WHERE id = ? AND acknowledged IS NULL', now, id);
    const incident = this.db.one<Incident>('SELECT * FROM incidents WHERE id = ?', id);
    if (!incident) throw new ApiError(404, 'not_found', 'Incident not found');
    return incident;
  }

  inMaintenance(subject: string, now: number) {
    return !!this.db.one(`SELECT 1 FROM maintenance WHERE starts <= ? AND ends > ?
      AND EXISTS (SELECT 1 FROM json_each(subjects) WHERE value = ?) LIMIT 1`, now, now, subject);
  }
  activeMaintenanceSubjects(now: number) {
    return new Set(this.db.rows<{ subjects: string }>('SELECT subjects FROM maintenance WHERE starts <= ? AND ends > ?', now, now)
      .flatMap(row => JSON.parse(row.subjects) as string[]));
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
    if (this.db.value('SELECT COUNT(*) AS value FROM maintenance WHERE ends > ?', now) >= 20) invalid('Remove a maintenance window first');
    const id = crypto.randomUUID();
    this.db.write('INSERT INTO maintenance VALUES (?, ?, ?, ?, ?)', id, name, JSON.stringify(subjects), starts, ends);
    this.db.invalidateCleanup(ends);
    return { id, name, subjects, starts, ends } satisfies MaintenanceWindow;
  }
  cancelMaintenance(id: string) {
    this.db.write('DELETE FROM maintenance WHERE id = ?', id);
    this.db.invalidateCleanup();
  }

  private heartbeat(id: string) { return this.db.one<HeartbeatRow>('SELECT * FROM heartbeats WHERE id = ?', id); }
  heartbeats() {
    return this.db.rows<HeartbeatRow>('SELECT * FROM heartbeats ORDER BY name, id').map(row => this.heartbeatView(row));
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
  private history(row: HeartbeatRow, event?: HeartbeatEvent['event'], at?: number): HeartbeatEvent[] {
    const history = JSON.parse(row.history) as HeartbeatEvent[];
    return event && at !== undefined ? [{ event, at }, ...history].slice(0, 40) : history;
  }
  private heartbeatPolicy(input: Record<string, unknown>, previous: string | null = null) {
    if (input.notificationMode === undefined) return previous;
    const mode = input.notificationMode;
    if (mode === 'default') return null;
    if (mode === 'off') return JSON.stringify({ mode, notificationIds: [] });
    if (mode !== 'custom' || !Array.isArray(input.notificationIds) || input.notificationIds.length > 8) invalid('Choose up to eight notification destinations');
    const notificationIds = [...new Set(input.notificationIds.map(id => string(id, 'Notification ID', 36, 36)))];
    if (!notificationIds.every(id => this.db.one('SELECT 1 FROM notifications WHERE id = ?', id))) invalid('Choose existing notification destinations');
    return JSON.stringify({ mode, notificationIds });
  }
  editHeartbeat(id: string, input: Record<string, unknown>, now: number) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    const name = string(input.name, 'Name', 100, 1).trim() || invalid('Enter a monitor name');
    const interval = integer(input.interval, 'Interval minutes', 5, 1440);
    const grace = integer(input.grace, 'Grace minutes', 0, interval);
    const deadline = row.deadline === null || row.interval === interval && row.grace === grace
      ? row.deadline : (row.last_ping ?? now) + (interval + grace) * minute;
    const state = row.state === 'overdue' && deadline !== null && deadline > now ? row.last_ping === null ? 'waiting' : 'healthy' : row.state;
    this.db.write('UPDATE heartbeats SET name = ?, interval = ?, grace = ?, deadline = ?, state = ?, notification_policy = ? WHERE id = ?',
      name, interval, grace, deadline, state, this.heartbeatPolicy(input, row.notification_policy), id);
    return this.heartbeatView(this.heartbeat(id)!);
  }
  pauseHeartbeat(id: string, paused: boolean, now: number) {
    const row = this.heartbeat(id);
    if (!row) throw new ApiError(404, 'not_found', 'Heartbeat monitor not found');
    if (row.state === 'disabled') invalid('Generate a new token before resuming this monitor');
    if (paused && row.state !== 'paused' || !paused && row.state === 'paused') {
      this.db.write('UPDATE heartbeats SET state = ?, deadline = ?, last_ping = ?, history = ? WHERE id = ?',
        paused ? 'paused' : 'waiting', paused ? null : now + (row.interval + row.grace) * minute, paused ? row.last_ping : null,
        JSON.stringify(this.history(row, paused ? 'paused' : 'resumed', now)), id);
    }
    return this.heartbeatView(this.heartbeat(id)!);
  }
  private heartbeatView(row: HeartbeatRow): HeartbeatMonitor {
    const { id, name, interval, grace, last_ping: lastPing, deadline, state, last_missed: lastMissed, last_recovered: lastRecovered } = row;
    const policy = row.notification_policy ? JSON.parse(row.notification_policy) as { mode: 'off' | 'custom'; notificationIds: string[] } : null;
    return { id, name, interval, grace, lastPing, deadline, state, lastMissed, lastRecovered,
      notificationMode: policy?.mode ?? 'default', notificationIds: policy?.notificationIds ?? [] };
  }
  createHeartbeat(input: Record<string, unknown>, digest: string, now: number, own: string) {
    if (this.db.value('SELECT COUNT(*) AS value FROM heartbeats') >= 20) invalid('Remove a heartbeat monitor first');
    const id = crypto.randomUUID();
    const name = string(input.name, 'Name', 100, 1).trim() || invalid('Enter a monitor name');
    const interval = integer(input.interval, 'Interval minutes', 5, 1440);
    const grace = integer(input.grace, 'Grace minutes', 0, interval);
    this.db.write(`INSERT INTO heartbeats (id, name, interval, grace, token_digest, deadline, state, notification_policy)
      VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)`, id, name, interval, grace, digest, now + (interval + grace) * minute, this.heartbeatPolicy(input));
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
    if (action === 'delete') this.db.write('DELETE FROM heartbeats WHERE id = ?', id);
    else if (action === 'revoke') this.db.write("UPDATE heartbeats SET token_digest = NULL, deadline = NULL, state = 'disabled' WHERE id = ?", id);
    else if (row.state === 'disabled') {
      this.db.write("UPDATE heartbeats SET token_digest = ?, deadline = ?, last_ping = NULL, state = 'waiting' WHERE id = ?",
        digest, now + (row.interval + row.grace) * minute, id);
    } else this.db.write('UPDATE heartbeats SET token_digest = ? WHERE id = ?', digest, id);
    return { ok: true };
  }
  async pingDigest(req: Request) {
    const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]+)$/i)?.[1];
    if (!validToken(token)) throw new ApiError(401, 'heartbeat_credentials', 'Invalid heartbeat credentials');
    return hash(token);
  }
  private pingTarget(id: string, digest: string, now: number) {
    const row = this.heartbeat(id);
    if (!row?.token_digest || row.token_digest !== digest) throw new ApiError(401, 'heartbeat_credentials', 'Invalid heartbeat credentials');
    return row.state !== 'paused' && (row.last_ping === null || now - row.last_ping >= row.interval * minute / 2) ? row : undefined;
  }
  canPing(id: string, digest: string, now: number) { return !!this.pingTarget(id, digest, now); }
  ping(id: string, digest: string, now: number) {
    const row = this.pingTarget(id, digest, now);
    if (!row) return;
    const missed = row.state !== 'overdue' && row.deadline !== null && row.deadline <= now;
    if (missed) this.heartbeatAlert(row, 'failure', now);
    if (missed || row.state === 'overdue') this.heartbeatAlert(row, 'recovery', now);
    this.db.write(`UPDATE heartbeats SET last_ping = ?, deadline = ?, state = 'healthy',
      last_missed = ?, last_recovered = ?, history = ? WHERE id = ?`, now, now + (row.interval + row.grace) * minute,
      missed ? row.deadline : row.last_missed, missed || row.state === 'overdue' ? now : row.last_recovered,
      JSON.stringify(this.history(row, missed || row.state === 'overdue' ? 'recovered' : 'received', now)), id);
  }
  heartbeatDue() {
    return this.db.one<{ at: number | null }>("SELECT MIN(deadline) AS at FROM heartbeats WHERE state IN ('waiting', 'healthy')")?.at ?? Infinity;
  }
  expireHeartbeats(now: number) {
    for (const row of this.db.rows<HeartbeatRow>("SELECT * FROM heartbeats WHERE state IN ('waiting', 'healthy') AND deadline <= ? LIMIT 20", now)) {
      this.db.write("UPDATE heartbeats SET state = 'overdue', last_missed = deadline, history = ? WHERE id = ?",
        JSON.stringify(this.history(row, 'missed', row.deadline ?? now)), row.id);
      this.heartbeatAlert(row, 'failure', now);
    }
  }
  private heartbeatAlert(row: HeartbeatRow, event: 'failure' | 'recovery', now: number) {
    const custom = row.notification_policy ? JSON.parse(row.notification_policy) as { mode: 'off' | 'custom'; notificationIds: string[] } : null;
    if (custom?.mode === 'off') return;
    const defaults = this.db.notificationDefaults();
    const policy: NotificationPolicy = custom ? { ...defaults, events: ['failure', 'recovery'],
      notificationIds: custom.notificationIds.filter(id => !!this.db.one('SELECT 1 FROM notifications WHERE id = ?', id)) } : defaults;
    if (!policy.notificationIds.length || !policy.events.includes(event) || this.inMaintenance(row.id, now)) return;
    const run = crypto.randomUUID();
    // Attach queued deliveries to a finished transition so existing delivery retention applies.
    this.db.write(`INSERT INTO runs (id, job_id, job_name, revision, source, scheduled, state, finished)
      VALUES (?, ?, ?, 0, ?, ?, 'heartbeat', ?)`, run, row.id, row.name, 'heartbeat-' + event, now, now);
    this.db.invalidateCleanup(now);
    this.deliver(run, policy, event, row.name + (event === 'failure' ? ' missed its heartbeat deadline' : ' heartbeat recovered'), now);
  }
  deliver(run: string, policy: NotificationPolicy, event: NotificationPolicy['events'][number], message: string, now: number) {
    for (const target of policy.notificationIds) {
      this.db.write('INSERT OR IGNORE INTO deliveries (id, run_id, target, event, message, due) VALUES (?, ?, ?, ?, ?, ?)',
        run + ':' + target + ':' + event, run, target, event, message, now);
    }
  }
}
