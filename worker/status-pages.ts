import { incidentSeverities, incidentStates, type ManagedStatusPage, type PublicHealth, type StatusComponent,
  type StatusIncident, type StatusPage, type StatusPageSettings, type StatusPageSummary } from '../src/model';
import { randomToken } from './crypto';
import { Monitoring, objectId } from './monitoring';
import { DAY, Store } from './storage';
import { ApiError, integer, invalid, object, string } from './validation';

export const publicSlug = /^[A-Za-z0-9_-]{3,64}$/;
const legacyId = '00000000-0000-4000-8000-000000000001';
const healthOrder: PublicHealth[] = ['Major Outage', 'Partial Outage', 'Degraded Performance', 'Under Maintenance', 'Unknown', 'Operational'];
type PageConfig = Omit<ManagedStatusPage, 'id' | 'slug' | 'revision' | 'updatedAt' | 'health' | 'componentCount' | 'componentHealth' | 'incidents'>;
type PageRow = { id: string; slug: string; revision: number; updated: number; config: string };
type Sample = { at: number; state: string };
type Latency = { duration: number };
type CurrentEvidence = Map<string, { scheduled: Sample[]; manual: Sample[] }>;
type ProjectionScope = 'list' | 'detail' | 'public';
const HISTORY_TTL = 5 * 60_000;
const HEALTH_TTL = 30_000;
type Evidence = { state: PublicHealth; reason?: string; uptime: number | null; latency: number | null; bars: { day: number; total: number; success: number }[] };
export type PublicStatusView = {
  title: string; description: string; logo: string; theme: StatusPageSettings['theme']; layout: StatusPageSettings['layout']; timezone: string;
  health: PublicHealth; updatedAt: number;
  components: (Evidence & { label: string; description: string; group: string })[];
  incidents: { title: string; description: string; severity: string; state: string; startedAt: number; resolvedAt: number | null;
    components: string[]; updates: StatusIncident['updates'] }[];
  maintenance: { starts: number; ends: number; components: string[] }[];
};

function choice<T>(value: unknown, choices: readonly T[], field: string): T {
  if (!choices.includes(value as T)) invalid(field + ' is invalid');
  return value as T;
}
function array(value: unknown, max: number, field: string): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid(field + ' allows up to ' + max + ' entries');
  return value;
}
function required(value: unknown, field: string, max: number) {
  return string(value, field, max, 1).trim() || invalid(field + ' is required');
}
const notFound = (): never => { throw new ApiError(404, 'not_found', 'Status page or incident not found'); };

function settings(input: Record<string, unknown>): Omit<StatusPageSettings, 'slug'> {
  const theme = choice(input.theme ?? 'system', ['system', 'light', 'dark'] as const, 'Theme');
  const timezone = string(input.timezone ?? 'UTC', 'Timezone', 64, 1);
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(0); }
  catch { invalid('Choose a valid timezone'); }
  const logo = string(input.logo ?? '', 'Logo', 2048);
  if (logo) {
    let url: URL;
    try { url = new URL(logo); } catch { invalid('Enter an HTTPS image URL'); }
    if (url.protocol !== 'https:' || url.username || url.password) invalid('Enter an HTTPS image URL');
  }
  return { title: required(input.title, 'Page title', 100), description: string(input.description ?? '', 'Description', 1000),
    logo, theme, timezone, layout: choice(input.layout ?? 'expanded', ['expanded', 'compact'] as const, 'Component layout'),
    published: input.published === true, showLatency: input.showLatency === true,
    historyDays: choice(input.historyDays ?? 7, [0, 7, 30] as const, 'History window') };
}
function component(input: Record<string, unknown>, id: string, label: string): StatusComponent {
  const optional = (value: unknown, field: string, low: number, high: number) => value == null ? null : integer(value, field, low, high);
  return { id, label, sourceId: string(input.sourceId, 'Source', 36, 36),
    sourceType: choice(input.sourceType, ['job', 'heartbeat'] as const, 'Source type'),
    description: string(input.description ?? '', 'Description', 500), group: string(input.group ?? '', 'Group', 100),
    visible: input.visible !== false, failureThreshold: integer(input.failureThreshold ?? 2, 'Consecutive failures', 1, 20),
    recoveryThreshold: integer(input.recoveryThreshold ?? 1, 'Consecutive successes', 1, 20),
    successThreshold: optional(input.successThreshold, 'Minimum success rate', 1, 100),
    latencyThreshold: optional(input.latencyThreshold, 'Latency threshold in milliseconds', 1, 30_000),
    latencyPercentile: choice(input.latencyPercentile ?? 95, [90, 95] as const, 'Latency percentile'),
    staleMinutes: optional(input.staleMinutes, 'Staleness in minutes', 1, 43_200) };
}

export class StatusPages {
  private cache = new Map<string, { expires: number; page: PublicStatusView }>();
  private samples = new Map<string, { at: number; rows: Sample[] }>();
  private latencies = new Map<string, { at: number; rows: Latency[] }>();
  constructor(private db: Store, private monitoring: Monitoring) {}

  migrateLegacy(now: number) {
    const old = this.db.get<StatusPage | null>('publicStatusPage', null);
    if (!old || this.db.one('SELECT 1 FROM status_pages WHERE id = ? OR slug = ?', legacyId, old.slug)) return;
    const components = old.entries.map(({ id, label }) => {
      const alias = this.db.one<{ job_id: string }>('SELECT job_id FROM job_monitors WHERE id = ?', id);
      const sourceId = alias?.job_id ?? id;
      return component({ sourceId, sourceType: this.db.job(sourceId) || alias ? 'job' : 'heartbeat' }, crypto.randomUUID(), label);
    });
    const config: PageConfig = { ...settings({ title: old.title, published: true, timezone: this.db.settings().timezone }), groups: [], components };
    this.db.write('INSERT INTO status_pages VALUES (?, ?, 1, ?, ?)', legacyId, old.slug, now, JSON.stringify(config));
    this.db.write("DELETE FROM settings WHERE key = 'publicStatusPage'");
  }

  private row(id: string) { return this.db.one<PageRow>('SELECT * FROM status_pages WHERE id = ?', id) ?? notFound(); }
  private incidents(id: string) {
    return this.db.rows<{ config: string }>('SELECT config FROM status_incidents WHERE page_id = ? ORDER BY resolved IS NOT NULL, started DESC LIMIT 50', id)
      .map(row => JSON.parse(row.config) as StatusIncident);
  }
  private summary(row: PageRow, config: PageConfig, health: PublicHealth): StatusPageSummary {
    const { components, groups: _, ...fields } = config;
    return { ...fields, id: row.id, slug: row.slug, revision: row.revision, updatedAt: row.updated, componentCount: components.length, health };
  }
  list(now: number) {
    const evidence: CurrentEvidence = new Map();
    const windows = this.monitoring.maintenanceWindows(now);
    const minimum = this.db.settings().minInterval;
    return this.db.rows<PageRow>('SELECT * FROM status_pages ORDER BY updated DESC, id').map(row => {
      const config = JSON.parse(row.config) as PageConfig;
      const projected = this.projection(row, config, now, 'list', windows, minimum, evidence);
      return this.summary(row, config, projected.health);
    });
  }
  detail(id: string, now: number): ManagedStatusPage {
    const row = this.row(id);
    const config = JSON.parse(row.config) as PageConfig;
    const { health, componentHealth, incidents } = this.projection(row, config, now, 'detail');
    return { ...this.summary(row, config, health), components: config.components, groups: config.groups, componentHealth, incidents };
  }
  save(input: Record<string, unknown>, now: number, id?: string) {
    const before = id ? this.row(id) : undefined;
    if (before && input.revision !== before.revision) throw new ApiError(409, 'conflict', 'This page changed. Reload it before saving.');
    if (!before && this.db.value('SELECT COUNT(*) AS value FROM status_pages') >= 20) invalid('Remove a status page first');
    const slug = string(input.slug ?? before?.slug ?? '', 'Public URL slug', 64).trim() || randomToken().slice(0, 22);
    if (!publicSlug.test(slug)) invalid('Use 3–64 letters, numbers, hyphens or underscores in the public URL');
    if (this.db.one('SELECT 1 FROM status_pages WHERE slug = ? AND id <> ?', slug, id ?? '')) {
      throw new ApiError(409, 'conflict', 'That public URL is already in use');
    }
    const old = before ? JSON.parse(before.config) as PageConfig : undefined;
    const groups = array(input.groups ?? old?.groups ?? [], 20, 'Groups').map(group => required(group, 'Group name', 100));
    if (new Set(groups).size !== groups.length) invalid('Group names must be distinct');
    const seen = new Set<string>();
    const components = array(input.components ?? old?.components ?? [], 30, 'Components').map(value => {
      const entry = object(value);
      const previous = old?.components.find(item => item.id === entry.id);
      const sourceId = string(entry.sourceId, 'Source', 36, 36);
      if (!objectId.test(sourceId)) invalid('Choose an existing source');
      const sourceType = choice(entry.sourceType, ['job', 'heartbeat'] as const, 'Source type');
      const source = sourceType === 'job' ? this.db.job(sourceId) :
        this.db.one<{ name: string }>('SELECT name FROM heartbeats WHERE id = ?', sourceId);
      if (!source && (previous?.sourceId !== sourceId || previous.sourceType !== sourceType)) invalid('Choose an existing source');
      const componentId = previous?.id ?? crypto.randomUUID();
      if (seen.has(componentId)) invalid('Components must be distinct');
      seen.add(componentId);
      const result = component(entry, componentId, string(entry.label ?? '', 'Display name', 100).trim() || source?.name || 'Unavailable check');
      if (result.group && !groups.includes(result.group)) invalid('Choose an existing component group');
      return result;
    });
    const config = JSON.stringify({ ...settings(input), groups, components });
    const pageId = id ?? crypto.randomUUID();
    if (before) this.db.write('UPDATE status_pages SET slug = ?, revision = revision + 1, updated = ?, config = ? WHERE id = ?', slug, now, config, pageId);
    else this.db.write('INSERT INTO status_pages VALUES (?, ?, 1, ?, ?)', pageId, slug, now, config);
    this.cache.delete(slug);
    if (before) this.cache.delete(before.slug);
    return { pageId, slugs: before && before.slug !== slug ? [before.slug, slug] : [slug] };
  }
  remove(id: string) {
    const row = this.row(id);
    this.db.write('DELETE FROM status_incidents WHERE page_id = ?', id);
    this.db.write('DELETE FROM status_pages WHERE id = ?', id);
    this.cache.delete(row.slug);
    return row.slug;
  }
  saveIncident(pageId: string, input: Record<string, unknown>, now: number, edit: boolean) {
    const page = this.row(pageId);
    const config = JSON.parse(page.config) as PageConfig;
    const id = edit ? string(input.id, 'Incident ID', 36, 36) : crypto.randomUUID();
    const existing = edit ? this.db.one<{ config: string }>('SELECT config FROM status_incidents WHERE id = ? AND page_id = ?', id, pageId) ?? notFound() : null;
    const before = existing ? JSON.parse(existing.config) as StatusIncident : null;
    if (!edit && this.db.value('SELECT COUNT(*) AS value FROM status_incidents WHERE page_id = ?', pageId) >= 200) invalid('This page has reached its incident history limit');
    const startedAt = integer(input.startedAt ?? before?.startedAt ?? now, 'Start time', 0, now);
    const state = choice(input.state ?? before?.state ?? 'investigating', incidentStates, 'Incident state');
    const severity = choice(input.severity ?? before?.severity ?? 'minor', incidentSeverities, 'Incident severity');
    const componentIds = [...new Set(array(input.componentIds ?? before?.componentIds ?? [], 30, 'Affected components')
      .map(value => string(value, 'Component ID', 36, 36)))];
    if (!componentIds.every(componentId => config.components.some(item => item.id === componentId))) invalid('Choose components on this page');
    const updates = before?.updates ?? [];
    const message = string(input.message ?? '', 'Update', 1000).trim();
    if (message || before && before.state !== state) updates.push({ at: now, state, message });
    const incident: StatusIncident = { id, severity, state, startedAt, componentIds,
      title: required(input.title ?? before?.title, 'Incident title', 100),
      description: string(input.description ?? before?.description ?? '', 'Description', 2000),
      resolvedAt: state === 'resolved' ? before?.resolvedAt ?? now : null, updates: updates.slice(-30) };
    this.db.write(`INSERT INTO status_incidents VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET started = excluded.started, resolved = excluded.resolved, config = excluded.config`,
      id, pageId, startedAt, incident.resolvedAt, JSON.stringify(incident));
    this.db.write('UPDATE status_pages SET updated = ?, revision = revision + 1 WHERE id = ?', now, pageId);
    this.cache.delete(page.slug);
    return page.slug;
  }

  invalidateHistory() {
    this.cache.clear();
    this.samples.clear();
    this.latencies.clear();
  }

  private projection(row: PageRow, config: PageConfig, now: number, scope: ProjectionScope,
    windows = this.monitoring.maintenanceWindows(now), minimum = this.db.settings().minInterval, evidence: CurrentEvidence = new Map()) {
    const incidents = this.incidents(row.id);
    const componentHealth: Record<string, PublicHealth> = {};
    const mapped = config.components.filter(item => scope === 'detail' || item.visible).map(item => {
      const report = this.health(item, now, minimum, scope === 'public' ? config.historyDays : 0,
        config.showLatency && scope === 'public', windows, evidence);
      const overrides = incidents.filter(incident => incident.state !== 'resolved' && incident.startedAt <= now &&
        (!incident.componentIds.length || incident.componentIds.includes(item.id)));
      if (overrides.length) {
        const severity = overrides.some(incident => incident.severity === 'critical') ? 'Major Outage' :
          overrides.some(incident => incident.severity === 'major') ? 'Partial Outage' : 'Degraded Performance';
        report.state = healthOrder.indexOf(severity) < healthOrder.indexOf(report.state) ? severity : report.state;
      }
      componentHealth[item.id] = report.state;
      return { item, report };
    });
    const visible = mapped.filter(({ item }) => item.visible);
    const publicLabels = new Map(visible.map(({ item }) => [item.id, item.label]));
    const publicIncidents = incidents.filter(entry => !entry.componentIds.length || entry.componentIds.some(id => publicLabels.has(id)));
    const active = publicIncidents.filter(entry => entry.state !== 'resolved');
    const worst = healthOrder.find(value => visible.some(({ report }) => report.state === value) ||
      value === 'Major Outage' && active.some(entry => entry.severity === 'critical') ||
      value === 'Partial Outage' && active.some(entry => entry.severity === 'major') ||
      value === 'Degraded Performance' && active.some(entry => entry.severity === 'minor')) ?? 'Unknown';
    const health = worst === 'Major Outage' && !active.some(entry => entry.severity === 'critical' && !entry.componentIds.length) &&
      visible.some(({ report }) => report.state === 'Operational') ? 'Partial Outage' : worst;
    return { incidents, publicIncidents, health, componentHealth, visible, windows, publicLabels };
  }

  private cachedRows<T>(cache: Map<string, { at: number; rows: T[] }>, id: string, now: number, ttl: number, read: () => T[]) {
    const entry = cache.get(id);
    if (entry && now < entry.at + ttl) return entry.rows;
    const rows = read();
    cache.delete(id);
    if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    cache.set(id, { at: now, rows });
    return rows;
  }

  private scheduledSamples(id: string, since: number, limit: number) {
    return this.db.rows<Sample>(`SELECT finished AS at, state FROM runs
      WHERE job_id = ? AND source = 'scheduled' AND finished >= ? AND state IN ('success', 'failure')
      ORDER BY finished DESC LIMIT ?`, id, since, limit);
  }

  private latencySamples(id: string, since: number) {
    const latency = this.db.rows<{ duration: number | null }>(`SELECT response_ms AS duration FROM runs
      WHERE job_id = ? AND source = 'scheduled' AND finished >= ?
      ORDER BY finished DESC LIMIT 100`, id, since).filter((row): row is Latency => row.duration !== null);
    if (!latency.length) latency.push(...this.db.rows<{ duration: number | null; source: string; status: number | null }>(
      'SELECT duration, source, status FROM attempts WHERE job_id = ? AND started >= ? ORDER BY started DESC LIMIT 100', id, since)
      .filter((row): row is Latency & typeof row => row.source === 'scheduled' && row.status !== null && row.duration !== null));
    return latency;
  }

  private health(item: StatusComponent, now: number, minimum: number, days: number, showLatency: boolean,
    windows: ReturnType<Monitoring['maintenanceWindows']>, evidence: CurrentEvidence): Evidence {
    const empty: Evidence = { state: 'Unknown', uptime: null, latency: null, bars: [] };
    const maintenance = windows.some(window => window.starts <= now && window.subjects.includes(item.sourceId));
    if (item.sourceType === 'heartbeat') {
      const heartbeat = this.monitoring.getHeartbeat(item.sourceId);
      if (!heartbeat) return { ...empty, reason: 'Source unavailable' };
      if (maintenance) return { ...empty, state: 'Under Maintenance' };
      if (heartbeat.state === 'paused' || heartbeat.state === 'disabled') return { ...empty, reason: 'Heartbeat paused' };
      if (heartbeat.state === 'overdue' || heartbeat.deadline !== null && heartbeat.deadline <= now) return { ...empty, state: 'Major Outage', reason: 'Heartbeat overdue' };
      return heartbeat.lastPing === null ? { ...empty, reason: 'Awaiting first heartbeat' } : { ...empty, state: 'Operational' };
    }
    const job = this.db.job(item.sourceId);
    if (!job) return { ...empty, reason: 'Source unavailable' };
    const schedule = this.db.config(job).schedule;
    const scheduleState = this.db.jobState(job, schedule, minimum, now);
    const inactive = maintenance || scheduleState !== 'active';
    const inactiveReport = maintenance ? { ...empty, state: 'Under Maintenance' as const } :
      { ...empty, reason: 'Schedule ' + scheduleState };
    if (inactive && !days && !showLatency) return inactiveReport;
    const since = now - 7 * DAY;
    const withLatency = showLatency || item.latencyThreshold !== null;
    const samples = days || !inactive && item.successThreshold !== null
      ? this.cachedRows(this.samples, job.id, now, !inactive && item.successThreshold !== null ? HEALTH_TTL : HISTORY_TTL,
        () => this.scheduledSamples(job.id, now - 30 * DAY, 512)) : [];
    const displayed = days ? samples.filter(sample => sample.at >= (Math.floor(now / DAY) - days + 1) * DAY) : [];
    const observedSuccess = (results: Sample[]) => results.length
      ? results.filter(sample => sample.state === 'success').length / results.length * 100 : null;
    const uptime = observedSuccess(displayed);
    const recentSuccess = item.successThreshold === null ? null : observedSuccess(samples.filter(sample => sample.at >= since));
    const latency = withLatency ? this.cachedRows(this.latencies, job.id, now,
      !inactive && item.latencyThreshold !== null ? HEALTH_TTL : HISTORY_TTL, () => this.latencySamples(job.id, since)) : [];
    const latencyValues = latency.map(sample => sample.duration).sort((a, b) => a - b);
    const metric = latencyValues.length ? latencyValues[Math.ceil(latencyValues.length * item.latencyPercentile / 100) - 1] : null;
    const bars = days ? Array.from({ length: days }, (_, index) => {
      const day = Math.floor(now / DAY) * DAY - (days - index - 1) * DAY;
      return { day, total: 0, success: 0 };
    }) : [];
    for (const sample of displayed) {
      const bucket = bars[Math.floor(sample.at / DAY) - bars[0].day / DAY];
      if (bucket) { bucket.total++; if (sample.state === 'success') bucket.success++; }
    }
    const report: Evidence = { ...empty, uptime: days ? uptime : null, latency: showLatency ? metric : null, bars };
    if (inactive) return { ...report, state: inactiveReport.state, reason: inactiveReport.reason };
    let current = evidence.get(job.id);
    if (!current) {
      // A history sample loaded by this projection already contains the latest checks.
      const cached = this.samples.get(job.id);
      const scheduled = cached?.at === now
        ? cached.rows.slice(0, 20).filter(sample => sample.at >= since)
        : this.scheduledSamples(job.id, since, 20);
      const manual = scheduled.length ? this.db.rows<Sample>(`SELECT finished AS at, state FROM runs
        WHERE job_id = ? AND revision = ? AND source = 'manual' AND finished >= ?
          AND state IN ('success', 'failure')
        ORDER BY finished DESC LIMIT 20`, job.id, job.execution_revision, since) : [];
      current = { scheduled, manual };
      evidence.set(job.id, current);
    }
    if (item.staleMinutes != null && (!current.scheduled[0] || now - current.scheduled[0].at > item.staleMinutes * 60_000) ||
        job.next !== null && now - job.next > 15 * 60_000) return { ...report, reason: 'Scheduled results are stale' };
    if (!current.scheduled.length) return { ...report, reason: 'No recent scheduled results' };
    const checks = current.manual.length ? [...current.scheduled, ...current.manual].sort((a, b) => b.at - a.at) : current.scheduled;
    const firstSuccess = checks.findIndex(sample => sample.state === 'success');
    if (checks[0].state === 'failure') return { ...report, state: (firstSuccess < 0 ? checks.length : firstSuccess) >= item.failureThreshold ? 'Major Outage' : 'Degraded Performance' };
    const firstFailure = checks.findIndex(sample => sample.state === 'failure');
    if (firstFailure > 0 && firstFailure < item.recoveryThreshold) return { ...report, state: 'Degraded Performance', reason: 'Awaiting recovery checks' };
    if (item.successThreshold !== null && recentSuccess !== null && recentSuccess < item.successThreshold) return { ...report, state: 'Degraded Performance', reason: 'Success rate below threshold' };
    if (item.latencyThreshold !== null && metric !== null && metric > item.latencyThreshold) return { ...report, state: 'Degraded Performance', reason: 'Latency above threshold' };
    return { ...report, state: 'Operational' };
  }

  private publishedPage(slug: string) {
    const row = this.db.one<PageRow>('SELECT * FROM status_pages WHERE slug = ?', slug);
    if (!row) return null;
    const config = JSON.parse(row.config) as PageConfig;
    return config.published ? { row, config } : null;
  }

  isPublished(slug: string) { return this.publishedPage(slug) !== null; }

  publicView(slug: string, now: number): PublicStatusView | null {
    const cached = this.cache.get(slug);
    if (cached && cached.expires > now) return cached.page;
    const published = this.publishedPage(slug);
    if (!published) return null;
    const { row, config } = published;
    const { health, publicIncidents, visible, windows, publicLabels } = this.projection(row, config, now, 'public');
    const components = visible.map(({ item, report }) => ({ ...report, label: item.label, group: item.group, description: item.description }));
    const incidents = publicIncidents.map(({ title, description, severity, state, startedAt, resolvedAt, updates, componentIds }) =>
      ({ title, description, severity, state, startedAt, resolvedAt, updates,
        components: componentIds.flatMap(id => publicLabels.has(id) ? [publicLabels.get(id)!] : []) }));
    const maintenance = windows.flatMap(window => {
      const labels = visible.filter(({ item }) => window.subjects.includes(item.sourceId)).map(({ item }) => item.label);
      return labels.length ? [{ starts: window.starts, ends: window.ends, components: labels }] : [];
    });
    const { title, description, logo, theme, layout, timezone } = config;
    const page = { title, description, logo, theme, layout, timezone, health, updatedAt: now, components, incidents, maintenance };
    this.cache.delete(slug);
    if (this.cache.size >= 20) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(slug, { expires: now + HEALTH_TTL, page });
    return page;
  }
}
