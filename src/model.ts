export type ScheduleKind =
  | { type: 'interval'; minutes: number; anchor: number }
  | { type: 'random'; minMinutes: number; maxMinutes: number }
  | { type: 'cron'; expression: string }
  | { type: 'once'; at: number };
export interface Schedule {
  kind: ScheduleKind;
  timezone: string;
  start: number | null;
  end: number | null;
}
export type Assertion = { type: 'contains'; text: string } | { type: 'exists'; pointer: string }
  | { type: 'equals'; pointer: string; value: unknown };
export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export const historyRanges = ['24h', '7d', '30d'] as const;
export type HistoryRange = typeof historyRanges[number];
export const requestBodyLimit = 24_000;
export const requestTimeoutBounds = { min: 100, max: 180_000 } as const;
export const requestRetryCountBounds = { min: 0, max: 3 } as const;
export const requestRetryDelayBounds = { min: 1_000, max: 3_600_000 } as const;
export function requestTimingInRange(value: unknown, { min, max }: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
export const maxScheduleIntervalMinutes = 525_600;
export function acceptsBody(method: typeof methods[number]) { return method !== 'GET' && method !== 'HEAD'; }
export interface RequestConfig {
  wake?: { readyText: string | null } | null;
  proxy?: string | null;
  method: typeof methods[number];
  url: string;
  headers: [string, string][];
  query: [string, string][];
  body: { type: 'none' | 'json' | 'text' | 'form'; value: string };
  auth: { type: 'none' | 'bearer' | 'basic'; token: string; username: string; password: string };
  timeout: number;
  follow: boolean;
  waitForBody?: boolean;
  expected: string;
  assertions: Assertion[];
  retries: number;
  delay: number;
  exponential: boolean;
  idempotency: boolean;
  preview: boolean;
  retryWrites: boolean;
  /** Accepted on updates to explicitly allow carrying hidden request fields to a new destination. */
  confirmDestinationChange?: boolean;
}
export const defaultRequest: RequestConfig = {
  method: 'GET', url: '', headers: [], query: [], body: { type: 'none', value: '' },
  auth: { type: 'none', token: '', username: '', password: '' }, timeout: 10000,
  follow: false, expected: '200-299', assertions: [], retries: 0, delay: 30000,
  exponential: true, idempotency: false, preview: false, retryWrites: false,
};
export const wakeDefaults = { retries: 3, delay: 20000, timeout: 20000, exponential: false };
export function writeRequestMethod(method: RequestConfig['method']) {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}
export function effectiveRetryWrites(config: Pick<RequestConfig, 'method' | 'retries' | 'retryWrites'>): boolean {
  // Legacy configurations with explicit write retries keep their existing behavior; new ones are opt-in.
  return config.retryWrites ?? (writeRequestMethod(config.method) && config.retries > 0);
}
export const defaultSettings = {
  timezone: 'Asia/Kolkata', allowlist: [] as string[], retention: 7, maxJobs: 100,
  concurrency: 5, dailyAttempts: 4000, minInterval: 1, saveWriteMode: true, notifyErrorLogs: false,
};
export interface Settings {
  timezone: string; allowlist: string[]; retention: number; maxJobs: number;
  concurrency: number; dailyAttempts: number; minInterval: number; saveWriteMode: boolean; notifyErrorLogs: boolean;
  revision?: number;
}
export interface Notification {
  id: string;
  name: string;
  type: 'discord' | 'telegram' | 'webhook';
  url?: string;
  token?: string;
  chat?: string;
  topicId?: number | null;
}
export type NotificationMode = 'default' | 'custom' | 'off';
export interface NotificationPolicy {
  notificationIds: string[];
  events: ('failure' | 'repeated' | 'recovery')[];
  threshold: number;
}
export const emptyNotificationDefaults: NotificationPolicy = { notificationIds: [], events: ['failure'], threshold: 3 };
export interface Delivery {
  id: string;
  name: string | null;
  event: string;
  tries: number;
  finished: number | null;
  error: string | null;
  eventId?: string | null;
  due?: number;
}
export interface DeliveryPage {
  deliveries: Delivery[];
  next: string | null;
}
export interface DeliverySummary {
  pending: number;
  delivered: number;
  failed: number;
  recent: Delivery[];
}
export type HeartbeatAlertEvent = 'failure' | 'recovery';
export interface JobMonitorSettings {
  enabled: boolean;
  failureThreshold: number;
  recoveryThreshold: number;
}
export interface JobMonitor extends JobMonitorSettings {
  source: 'explicit' | 'tag' | 'legacy' | 'none';
}
export interface QueueBudget {
  dailyAttempts: number;
  attemptsToday: number;
  remaining: number;
  resetsAt: number;
  reservedWrites?: number;
  writeLimit?: number;
}
export interface QueueStatus {
  state: 'idle' | 'queued' | 'running' | 'retry_wait' | 'budget_wait';
  deferReason: 'daily_attempts' | 'daily_retries' | 'daily_writes' | 'retry_backoff' | null;
  nextEligibleAt: number | null;
  budget: QueueBudget;
}
export interface QueueSummary {
  budget: QueueBudget;
  queued: number;
  deferred: number;
  nextEligibleAt: number | null;
}
export interface JobInput extends NotificationPolicy {
  name: string;
  description: string;
  tags: string[];
  enabled: boolean;
  schedule: Schedule;
  missed: 'skip' | 'latest';
  monitor?: JobMonitorSettings;
  request?: Partial<RequestConfig>;
  notificationMode: NotificationMode;
  revision?: number;
}
export interface JobUsage {
  jobId: string;
  runsInRetention: number;
  attemptsInRetention: number;
  dispatchedAttemptsInRetention?: number;
  successesInRetention: number;
  failuresInRetention: number;
  avgDurationMs: number | null;
}
export interface SchedulerUsage {
  jobs: number;
  maxJobs: number;
  activeJobs: number;
  heartbeats: number;
  maxHeartbeats: number;
  statusPages: number;
  maxStatusPages: number;
  retentionDays: number;
  retainedRuns: number;
  retainedAttempts: number;
  retainedDeliveries: number;
  budget: QueueBudget;
}
export interface ReadinessReport {
  ready: boolean;
  encryptionKeyValid: boolean;
  storedCredentialsReadable?: boolean;
  storageOk: boolean;
  schemaVersion: number;
  encryptedRequestsChecked: number;
  encryptedNotificationsChecked: number;
  jobsCount: number;
  heartbeatsCount: number;
  overdueHeartbeats: number;
  pendingRuns: number;
  pendingDeliveries: number;
  checkedAt: number;
}
export interface WebhookEventPayload {
  event: string;
  eventId: string | null;
  subject: string | null;
  subjectType: 'job' | 'heartbeat' | 'test';
  subjectName: string | null;
  timestamp: number;
}
export interface Job extends Omit<JobInput, 'request' | 'revision' | 'monitor'> {
  id: string;
  revision: number;
  monitor: JobMonitor;
  next: number | null;
  failures: number;
  state: 'active' | 'paused' | 'completed' | 'expired' | 'blocked';
  scheduleOutcome?: 'missed';
  request: Partial<Omit<RequestConfig, 'wake'>> & {
    method: RequestConfig['method']; origin: string; hasAuth: boolean; wakeCheck?: 'text' | 'status';
  };
  scheduleDescription: string;
  last: string | null;
  queue?: QueueStatus;
  usage?: JobUsage;
  hasTriggerToken?: boolean;
}
/** A completed one-time schedule can still have a failed last execution; show both, never rerun it. */
export function completedWithFailedRun(job: Pick<Job, 'state' | 'last'>): boolean {
  return job.state === 'completed' && job.last !== null && job.last !== 'success';
}
export interface Attempt {
  triggeredBy?: 'webhook' | null;
  method?: RequestConfig['method'] | null;
  id: string;
  run_id: string;
  job_id: string;
  job_name: string;
  source: 'scheduled' | 'manual';
  scheduled: number;
  started: number;
  finished: number | null;
  drift: number;
  duration: number | null;
  attempt: number;
  status: number | null;
  outcome: string;
  preview: string | null;
  error: string | null;
  readiness: 'ready' | 'retrying' | 'not_ready' | null;
  ready_elapsed: number | null;
  run_state?: 'queued' | 'success' | 'failure' | 'interrupted' | 'cancelled' | 'missed' | null;
}
export interface RunOutcome {
  triggeredBy?: 'webhook' | null;
  id: string;
  source: 'scheduled' | 'manual';
  scheduled: number;
  finished: number;
  state: 'success' | 'failure' | 'interrupted' | 'cancelled';
  scheduleOutcome?: 'missed';
  reason?: string | null;
  responseMs?: number | null;
  attempts?: number | null;
  readiness?: 'ready' | 'retrying' | 'not_ready' | null;
}
export interface RunHistoryPage { rows: RunOutcome[]; next: string | null }
export interface RunEvidence {
  attempts: Pick<Attempt, 'id' | 'started' | 'attempt' | 'status' | 'outcome' | 'duration' | 'drift' | 'error' | 'readiness'>[];
  deliveries: Delivery[];
  run?: {
    state: RunOutcome['state'];
    scheduleOutcome?: RunOutcome['scheduleOutcome'];
    finished: number;
    responseMs: number | null;
    attempts: number | null;
    readiness: 'ready' | 'retrying' | 'not_ready' | null;
    readyElapsedMs?: number;
  };
}
export type TimingSample = Pick<Attempt, 'id' | 'started' | 'source' | 'attempt' | 'outcome' | 'duration' | 'drift'>;
export interface TimingBucket { at: number; samples: number; average: number | null }
export interface TimingTrend {
  since: number;
  buckets: TimingBucket[];
  runs?: TimingBucket[];
  at?: number;
}
export interface Incident {
  id: string;
  subject: string;
  name: string;
  opened: number;
  acknowledged: number | null;
  resolved: number | null;
  /** Why a non-recovery resolution happened (for example a monitoring generation change). */
  reason?: string | null;
}
export interface MaintenanceWindow { id: string; name: string; subjects: string[]; starts: number; ends: number }
export interface HeartbeatMonitor {
  id: string;
  name: string;
  interval: number;
  grace: number;
  lastPing: number | null;
  lastStart?: number | null;
  deadline: number | null;
  lastMissed: number | null;
  lastRecovered: number | null;
  state: 'waiting' | 'healthy' | 'overdue' | 'disabled' | 'paused';
  notificationMode?: NotificationMode;
  notificationIds?: string[];
  notificationEvents?: HeartbeatAlertEvent[];
  effectiveEvents?: HeartbeatAlertEvent[];
  notificationWarning?: string | null;
  revision?: number;
  /** A failure alert is pending until the active maintenance window ends. */
  pendingRecovery?: boolean;
}
export interface HeartbeatEvent { at: number; event: 'received' | 'started' | 'failed' | 'missed' | 'recovered' | 'paused' | 'resumed'; id?: string; sequence?: number }
export interface StatusPage { slug: string; title: string; entries: { id: string; label: string }[] }
export type PublicHealth = 'Operational' | 'Degraded Performance' | 'Partial Outage' | 'Major Outage' | 'Under Maintenance' | 'Unknown';
export interface StatusComponent {
  id: string; sourceId: string; sourceType: 'job' | 'heartbeat'; label: string; description: string;
  group: string; visible: boolean; failureThreshold: number; recoveryThreshold: number;
  successThreshold: number | null; latencyThreshold: number | null; latencyPercentile: 90 | 95;
  staleMinutes: number | null;
}
export const incidentStates = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export const incidentSeverities = ['minor', 'major', 'critical'] as const;
export interface StatusIncident {
  id: string; title: string; description: string; componentIds: string[];
  severity: typeof incidentSeverities[number]; state: typeof incidentStates[number];
  startedAt: number; resolvedAt: number | null;
  revision?: number; componentLabels?: Record<string, string>;
  updates: { at: number; state: typeof incidentStates[number]; message: string }[];
}
export interface StatusPageSettings {
  title: string; slug: string; description: string; logo: string;
  theme: 'system' | 'light' | 'dark'; published: boolean;
  layout: 'expanded' | 'compact';
  historyDays: 0 | 7 | 30; showLatency: boolean; timezone: string;
}
export interface StatusPageSummary extends StatusPageSettings {
  id: string; revision: number; updatedAt: number; health: PublicHealth; componentCount: number;
}
export interface ManagedStatusPage extends StatusPageSummary {
  components: StatusComponent[]; groups: string[]; incidents: StatusIncident[];
  componentHealth: Record<string, PublicHealth>; incidentNext?: string | null;
}
export interface MonitoringIncidentPage {
  rows: Incident[];
  next: string | null;
  state: 'open' | 'resolved';
  counts: { open: number; resolved: number };
}
export interface MonitorTransition {
  id: string;
  subject: string;
  kind: 'job' | 'heartbeat';
  sequence?: number;
  event: 'failure' | 'recovery';
  at: number;
  detail?: string | null;
}
export interface MonitoringSummary {
  monitoredJobs: number;
  openIncidents: number;
  overdueHeartbeats: number;
  totalHeartbeats: number;
  activeMaintenance: number;
  pendingAlerts: number;
}
export interface MonitoringState {
  incidents: Incident[];
  maintenance: MaintenanceWindow[];
  heartbeats: HeartbeatMonitor[];
  transitions?: MonitorTransition[];
  openCount?: number;
  resolvedCount?: number;
  incidentNext?: string | null;
  deliveries?: DeliverySummary;
}
export interface Analytics {
  total: number;
  active: number;
  paused: number;
  success: number;
  failures: number;
  latency: number | null;
  activity: { day: string; success: number; failures: number }[];
  upcoming: { id: string; name: string; next: number; kind?: ScheduleKind['type'] | 'monitor' }[];
  recent: Attempt[];
  historyAt?: number;
  queue?: QueueSummary;
  monitoring?: MonitoringSummary;
  usage?: SchedulerUsage;
}
export type AnalyticsHistory = Pick<Analytics, 'success' | 'failures' | 'latency' | 'activity'>;
