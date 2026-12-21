import { incidentSeverities, incidentStates, type ManagedStatusPage, type PublicHealth, type StatusComponent,
  type StatusIncident, type StatusPage, type StatusPageSettings, type StatusPageSummary } from '../src/model';
import { randomToken } from './crypto';
import { Monitoring, objectId } from './monitoring';
import { MAX_STATUS_PAGES } from './limits';
import { DAY, Store } from './storage';
import { ApiError, integer, invalid, object, string } from './validation';

export const publicSlug = /^[A-Za-z0-9_-]{3,64}$/;
const legacyId = '00000000-0000-4000-8000-000000000001';
const healthOrder: PublicHealth[] = ['Major Outage', 'Partial Outage', 'Degraded Performance', 'Under Maintenance', 'Unknown', 'Operational'];
type PageConfig = Omit<StatusPageSettings, 'slug'> & {
  groups: string[]; components: StatusComponent[]; removedComponents?: Record<string, string>;
};
type PageRow = { id: string; slug: string; revision: number; updated: number; config: string };
type IncidentRow = { id: string; started: number; resolved: number | null; config: string };
type Sample = { at: number; state: string };
type Latency = { duration: number };
type CurrentEvidence = Map<string, { scheduled: Sample[]; manual: Sample[] }>;
type HistorySummary = {
  bars: { day: number; total: number; success: number; interrupted: number }[];
  completed: number; interrupted: number; uptime: number | null;
};
type Evidence = {
  state: PublicHealth; reason?: string; uptime: number | null; latency: number | null;
  bars: HistorySummary['bars']; completed: number; interrupted: number; windowDays: number;
};
type ProjectionScope = 'list' | 'detail' | 'public';
const HISTORY_TTL = 5 * 60_000;
const HEALTH_TTL = 30_000;
const INCIDENT_LIMIT = 200;
// Archived incidents are an audit-adjacent trail kept separately from execution-log retention.
// Each page keeps at most this many; the oldest archive rows are pruned as new ones are archived.
export const INCIDENT_ARCHIVE_LIMIT = 500;
const INCIDENT_PAGE = 50;
const OPEN_BATCH = 100;
const OPEN_BATCHES = 20;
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
const finite = (value: unknown, fallback: number, low: number, high: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? Math.floor(value) : fallback;
const optionalFinite = (value: unknown, low: number, high: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? Math.floor(value) : null;
function validTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 64) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); return true; }
  catch { return false; }
}
const settingFields = ['title', 'description', 'logo', 'theme', 'timezone', 'layout', 'published', 'showLatency', 'historyDays'] as const;

function settings(input: Record<string, unknown>, full = false): Omit<StatusPageSettings, 'slug'> {
  // Updates are full replacements: an omitted field would otherwise silently reset to its default.
  if (full) {
    for (const field of settingFields) if (input[field] == null) invalid(field + ' is required');
    if (typeof input.published !== 'boolean') invalid('published is invalid');
    if (typeof input.showLatency !== 'boolean') invalid('showLatency is invalid');
  }
  const theme = choice(input.theme ?? 'system', ['system', 'light', 'dark'] as const, 'Theme');
  const timezone = string(input.timezone ?? 'UTC', 'Timezone', 64, 1);
  if (!validTimezone(timezone)) invalid('Choose a valid timezone');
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
function parseComponent(value: unknown, fallbackId: string): StatusComponent {
  const input = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Partial<StatusComponent>;
  return {
    id: typeof input.id === 'string' && input.id ? input.id.slice(0, 64) : fallbackId,
    sourceId: typeof input.sourceId === 'string' ? input.sourceId.slice(0, 64) : '',
    sourceType: input.sourceType === 'heartbeat' ? 'heartbeat' : 'job',
    label: typeof input.label === 'string' ? input.label.slice(0, 100) : '',
    description: typeof input.description === 'string' ? input.description.slice(0, 500) : '',
    group: typeof input.group === 'string' ? input.group.slice(0, 100) : '',
    visible: input.visible !== false,
    failureThreshold: finite(input.failureThreshold, 2, 1, 20),
    recoveryThreshold: finite(input.recoveryThreshold, 1, 1, 20),
    successThreshold: optionalFinite(input.successThreshold, 1, 100),
    latencyThreshold: optionalFinite(input.latencyThreshold, 1, 30_000),
    latencyPercentile: input.latencyPercentile === 90 ? 90 : 95,
    staleMinutes: optionalFinite(input.staleMinutes, 1, 43_200),
  };
}
function parseConfig(value: string): PageConfig {
  let raw: Partial<PageConfig> = {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Partial<PageConfig>;
  } catch { /* Tolerate malformed persisted state; defaults keep the page readable. */ }
  const removed = raw.removedComponents && typeof raw.removedComponents === 'object' && !Array.isArray(raw.removedComponents)
    ? Object.fromEntries(Object.entries(raw.removedComponents)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)
      .map(([id, label]) => [id.slice(0, 64), label.slice(0, 100)]))
    : undefined;
  const groups = Array.isArray(raw.groups) ? raw.groups.filter((group): group is string => typeof group === 'string')
    .slice(0, 20).map(group => group.slice(0, 100)) : [];
  const components = Array.isArray(raw.components) ? raw.components.slice(0, 30).flatMap((item, index) => {
    try {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      return [parseComponent(item, 'legacy-' + index)];
    } catch { return []; }
  }) : [];
  return {
    title: typeof raw.title === 'string' ? raw.title.slice(0, 100) : '',
    description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : '',
    logo: typeof raw.logo === 'string' ? raw.logo.slice(0, 2048) : '',
    theme: raw.theme === 'light' || raw.theme === 'dark' ? raw.theme : 'system',
    layout: raw.layout === 'compact' ? 'compact' : 'expanded',
    published: raw.published === true,
    showLatency: raw.showLatency === true,
    historyDays: raw.historyDays === 0 || raw.historyDays === 7 || raw.historyDays === 30 ? raw.historyDays : 7,
    timezone: validTimezone(raw.timezone) ? raw.timezone : 'UTC',
    groups, components,
    ...(removed && Object.keys(removed).length ? { removedComponents: removed } : {}),
  };
}
function parseIncident(value: string): StatusIncident {
  let raw: Partial<StatusIncident> = {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Partial<StatusIncident>;
  } catch { /* A malformed incident row must not take down the page. */ }
  const componentIds = Array.isArray(raw.componentIds) ? raw.componentIds.filter((id): id is string => typeof id === 'string') : [];
  const componentLabels = raw.componentLabels && typeof raw.componentLabels === 'object' && !Array.isArray(raw.componentLabels)
    ? Object.fromEntries(Object.entries(raw.componentLabels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined;
  const updates = Array.isArray(raw.updates) ? raw.updates.filter(update => update && typeof update === 'object')
    .map(update => ({
      at: finite(update.at, 0, 0, 8.64e15),
      state: incidentStates.includes(update.state) ? update.state : 'investigating',
      message: typeof update.message === 'string' ? update.message : '',
    })) : [];
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    componentIds,
    severity: incidentSeverities.find(item => item === raw.severity) ?? 'minor',
    state: incidentStates.find(item => item === raw.state) ?? 'investigating',
    startedAt: finite(raw.startedAt, 0, 0, 8.64e15),
    resolvedAt: raw.resolvedAt == null ? null : finite(raw.resolvedAt, 0, 0, 8.64e15),
    revision: finite(raw.revision, 0, 0, Number.MAX_SAFE_INTEGER),
    ...(componentLabels && Object.keys(componentLabels).length ? { componentLabels } : {}),
    updates,
  };
}

export class StatusPages {
  private cache = new Map<string, { expires: number; page: PublicStatusView }>();
  private histories = new Map<string, { at: number; rows: HistorySummary[] }>();
  private latencies = new Map<string, { at: number; rows: Latency[] }>();
  private rates = new Map<string, { at: number; rows: { success: number; total: number }[] }>();
  constructor(private db: Store, private monitoring: Monitoring) {}

  migrateLegacy(now: number) {
    let legacy: unknown;
    try { legacy = this.db.get<unknown>('publicStatusPage', null); }
    catch { return; } // Malformed JSON: leave the legacy row untouched instead of failing startup.
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) return;
    const old = legacy as Partial<StatusPage>;
    try {
      const slug = typeof old.slug === 'string' && publicSlug.test(old.slug) ? old.slug : randomToken().slice(0, 22);
      if (this.db.one('SELECT 1 FROM status_pages WHERE id = ? OR slug = ?', legacyId, slug)) return;
      const components: StatusComponent[] = [];
      for (const entry of (Array.isArray(old.entries) ? old.entries.slice(0, 30) : [])) {
        try {
          if (!entry || typeof entry !== 'object') continue;
          const id = typeof entry.id === 'string' ? entry.id : '';
          if (!id) continue;
          const alias = this.db.one<{ job_id: string }>('SELECT job_id FROM job_monitors WHERE id = ?', id);
          const sourceId = alias?.job_id ?? id;
          const sourceType = this.db.job(sourceId) || alias ? 'job' as const : 'heartbeat' as const;
          const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 100) : 'Service';
          components.push({
            id: crypto.randomUUID(), sourceId: sourceId.slice(0, 64), sourceType, label,
            description: '', group: '', visible: true, failureThreshold: 2, recoveryThreshold: 1, successThreshold: null,
            latencyThreshold: null, latencyPercentile: 95 as const, staleMinutes: null,
          });
        } catch { /* Skip one unreadable legacy entry. */ }
      }
      let timezone = 'UTC';
      try { const stored = this.db.settings().timezone; if (validTimezone(stored)) timezone = stored; }
      catch { /* Fall back to UTC when preferences are unreadable. */ }
      const title = typeof old.title === 'string' && old.title.trim() ? old.title.trim().slice(0, 100) : 'Service status';
      const config: PageConfig = { ...settings({ title, published: true, timezone }), groups: [], components };
      this.db.write('INSERT INTO status_pages VALUES (?, ?, 1, ?, ?)', legacyId, slug, now, JSON.stringify(config));
      this.db.write("DELETE FROM settings WHERE key = 'publicStatusPage'");
    } catch { /* Never abort Durable Object startup because a legacy singleton is malformed. */ }
  }

  private row(id: string) { return this.db.one<PageRow>('SELECT * FROM status_pages WHERE id = ?', id) ?? notFound(); }
  private withLabels(incident: StatusIncident, config: PageConfig): StatusIncident {
    const componentLabels: Record<string, string> = { ...(incident.componentLabels ?? {}) };
    for (const id of incident.componentIds) {
      if (componentLabels[id]) continue;
      const current = config.components.find(item => item.id === id);
      const label = current?.label ?? config.removedComponents?.[id];
      if (label) componentLabels[id] = label;
    }
    return { ...incident, revision: incident.revision ?? 0,
      ...(Object.keys(componentLabels).length ? { componentLabels } : {}) };
  }
  private openIncidents(pageId: string) {
    const incidents: StatusIncident[] = [];
    let lastStarted: number | null = null;
    let lastId = '';
    for (let batch = 0; batch < OPEN_BATCHES; batch++) {
      const rows: IncidentRow[] = lastStarted === null
        ? this.db.rows<IncidentRow>(`SELECT id, started, resolved, config FROM status_incidents
            WHERE page_id = ? AND resolved IS NULL ORDER BY started DESC, id DESC LIMIT ?`, pageId, OPEN_BATCH)
        : this.db.rows<IncidentRow>(`SELECT id, started, resolved, config FROM status_incidents
            WHERE page_id = ? AND resolved IS NULL AND (started, id) < (?, ?) ORDER BY started DESC, id DESC LIMIT ?`,
          pageId, lastStarted, lastId, OPEN_BATCH);
      incidents.push(...rows.map(row => parseIncident(row.config)));
      if (rows.length < OPEN_BATCH) break;
      const last = rows[rows.length - 1];
      if (!last) break;
      lastStarted = last.started;
      lastId = last.id;
    }
    return incidents;
  }
  private incidentRowsPage(pageId: string, cursor: string | null | undefined, limit: number, archived: boolean) {
    const table = archived ? 'status_incident_archive' : 'status_incidents';
    const [startedText, cursorId] = (cursor ?? '').split('.', 2);
    const started = Number(startedText);
    const paged = !!cursorId && cursorId.length <= 64 && /^\d+$/.test(startedText ?? '') && Number.isSafeInteger(started);
    const rows = paged
      ? this.db.rows<IncidentRow>(`SELECT id, started, resolved, config FROM ${table}
          WHERE page_id = ? AND resolved IS NOT NULL AND (started, id) < (?, ?)
          ORDER BY started DESC, id DESC LIMIT ?`, pageId, started, cursorId, limit + 1)
      : this.db.rows<IncidentRow>(`SELECT id, started, resolved, config FROM ${table}
          WHERE page_id = ? AND resolved IS NOT NULL ORDER BY started DESC, id DESC LIMIT ?`, pageId, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { rows: page, next: rows.length > limit && last ? `${last.started}.${last.id}` : null };
  }
  incidentPage(pageId: string, cursor: string | null | undefined, limit = 25, archived = false) {
    const config = parseConfig(this.row(pageId).config);
    const page = this.incidentRowsPage(pageId, cursor, Math.min(Math.max(1, limit), 100), archived);
    return { rows: page.rows.map(row => this.withLabels(parseIncident(row.config), config)), next: page.next };
  }
  private archiveResolved(pageId: string, limit: number, now: number) {
    const rows = this.db.rows<IncidentRow>(`SELECT id, started, resolved, config FROM status_incidents
      WHERE page_id = ? AND resolved IS NOT NULL ORDER BY resolved ASC, started ASC, id ASC LIMIT ?`, pageId, limit);
    for (const row of rows) {
      this.db.write(`INSERT OR REPLACE INTO status_incident_archive (id, page_id, started, resolved, archived_at, config)
        VALUES (?, ?, ?, ?, ?, ?)`, row.id, pageId, row.started, row.resolved, now, row.config);
      this.db.write('DELETE FROM status_incidents WHERE id = ?', row.id);
    }
    this.pruneArchive(pageId);
    return rows.length;
  }
  private pruneArchive(pageId: string) {
    // Independent of execution-log retention: keep the newest INCIDENT_ARCHIVE_LIMIT rows per page.
    this.db.write(`DELETE FROM status_incident_archive WHERE page_id = ? AND id NOT IN (
      SELECT id FROM status_incident_archive WHERE page_id = ? ORDER BY started DESC, id DESC LIMIT ?)`,
      pageId, pageId, INCIDENT_ARCHIVE_LIMIT);
  }
  private incidentComponentIds(pageId: string) {
    const ids = new Set<string>();
    for (const table of ['status_incidents', 'status_incident_archive'] as const) {
      for (const row of this.db.rows<{ config: string }>(`SELECT config FROM ${table} WHERE page_id = ?`, pageId)) {
        try { for (const id of parseIncident(row.config).componentIds) ids.add(id); }
        catch { /* Ignore one malformed history row. */ }
      }
    }
    return ids;
  }
  private summary(row: PageRow, config: PageConfig, health: PublicHealth): StatusPageSummary {
    const { components, groups: _, removedComponents: __, ...fields } = config;
    return { ...fields, id: row.id, slug: row.slug, revision: row.revision, updatedAt: row.updated, componentCount: components.length, health };
  }
  list(now: number) {
    const evidence: CurrentEvidence = new Map();
    const windows = this.monitoring.maintenanceWindows(now);
    const current = this.db.settings();
    const minimum = current.minInterval;
    const retention = current.retention;
    return this.db.rows<PageRow>('SELECT * FROM status_pages ORDER BY updated DESC, id').map(row => {
      const config = parseConfig(row.config);
      const projected = this.projection(row, config, now, 'list', windows, minimum, evidence, retention);
      return this.summary(row, config, projected.health);
    });
  }
  detail(id: string, now: number): ManagedStatusPage {
    const row = this.row(id);
    const config = parseConfig(row.config);
    const projected = this.projection(row, config, now, 'detail');
    const incidents = projected.incidents.map(incident => this.withLabels(incident, config));
    return { ...this.summary(row, config, projected.health), components: config.components, groups: config.groups,
      componentHealth: projected.componentHealth, incidents, incidentNext: projected.incidentNext };
  }
  save(input: Record<string, unknown>, now: number, id?: string) {
    const before = id ? this.row(id) : undefined;
    if (before && input.revision !== before.revision) throw new ApiError(409, 'conflict', 'This page changed. Reload it before saving.');
    if (!before && this.db.value('SELECT COUNT(*) AS value FROM status_pages') >= MAX_STATUS_PAGES) invalid('Remove a status page first');
    // An empty slug keeps the current public URL on update; only creation generates one.
    const requestedSlug = string(input.slug ?? '', 'Public URL slug', 64).trim();
    const slug = requestedSlug || (before ? before.slug : randomToken().slice(0, 22));
    if (!publicSlug.test(slug)) invalid('Use 3–64 letters, numbers, hyphens or underscores in the public URL');
    if (this.db.one('SELECT 1 FROM status_pages WHERE slug = ? AND id <> ?', slug, id ?? '')) {
      throw new ApiError(409, 'conflict', 'That public URL is already in use');
    }
    const old = before ? parseConfig(before.config) : undefined;
    // PUT is a full replacement: every settings field and both collections must be explicit.
    if (before && input.groups == null) invalid('groups is required');
    if (before && input.components == null) invalid('components is required');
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
      const label = entry.label === undefined ? previous?.label : string(entry.label, 'Public display label', 100).trim();
      if (!label) invalid('Enter an explicit public display label');
      const result = component(entry, componentId, label);
      if (result.group && !groups.includes(result.group)) invalid('Choose an existing component group');
      return result;
    });
    const removed: Record<string, string> = { ...(old?.removedComponents ?? {}) };
    if (old) for (const previous of old.components) {
      if (previous.visible && !components.some(item => item.id === previous.id)) removed[previous.id] = previous.label;
    }
    if (before) {
      // Keep only labels that live or archived incident history still needs, and prune the rest.
      const referenced = this.incidentComponentIds(before.id);
      for (const componentId of Object.keys(removed)) if (!referenced.has(componentId)) delete removed[componentId];
    }
    const config = JSON.stringify({ ...settings(input, !!before), groups, components,
      ...(Object.keys(removed).length ? { removedComponents: removed } : {}) });
    const pageId = id ?? crypto.randomUUID();
    if (before) this.db.write('UPDATE status_pages SET slug = ?, revision = revision + 1, updated = ?, config = ? WHERE id = ?', slug, now, config, pageId);
    else this.db.write('INSERT INTO status_pages VALUES (?, ?, 1, ?, ?)', pageId, slug, now, config);
    this.invalidatePublic(slug);
    if (before) this.invalidatePublic(before.slug);
    return { pageId, slugs: before && before.slug !== slug ? [before.slug, slug] : [slug] };
  }
  remove(id: string) {
    const row = this.row(id);
    this.db.write('DELETE FROM status_incident_archive WHERE page_id = ?', id);
    this.db.write('DELETE FROM status_incidents WHERE page_id = ?', id);
    this.db.write('DELETE FROM status_pages WHERE id = ?', id);
    this.invalidatePublic(row.slug);
    return row.slug;
  }
  saveIncident(pageId: string, input: Record<string, unknown>, now: number, edit: boolean) {
    const page = this.row(pageId);
    const config = parseConfig(page.config);
    const id = edit ? string(input.id, 'Incident ID', 36, 36) : crypto.randomUUID();
    const existing = edit ? this.db.one<{ config: string }>('SELECT config FROM status_incidents WHERE id = ? AND page_id = ?', id, pageId) ?? notFound() : null;
    const before = existing ? parseIncident(existing.config) : null;
    const expectedRevision = before?.revision ?? 0;
    if (edit && input.revision !== undefined) {
      if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) {
        invalid('Invalid incident revision');
      }
      if (input.revision !== expectedRevision) throw new ApiError(409, 'conflict', 'Incident changed. Reload before saving.');
    }
    if (!edit) {
      const count = this.db.value('SELECT COUNT(*) AS value FROM status_incidents WHERE page_id = ?', pageId);
      if (count >= INCIDENT_LIMIT) {
        this.archiveResolved(pageId, count - (INCIDENT_LIMIT - 1), now);
        if (this.db.value('SELECT COUNT(*) AS value FROM status_incidents WHERE page_id = ?', pageId) >= INCIDENT_LIMIT) {
          invalid('This page has reached its active incident limit. Resolve active incidents first.');
        }
      }
    }
    const startedAt = integer(input.startedAt ?? before?.startedAt ?? now, 'Start time', 0, now);
    const state = choice(input.state ?? before?.state ?? 'investigating', incidentStates, 'Incident state');
    const severity = choice(input.severity ?? before?.severity ?? 'minor', incidentSeverities, 'Incident severity');
    let resolvedAt: number | null = null;
    if (state === 'resolved') {
      resolvedAt = before?.resolvedAt ?? now;
      if (startedAt > resolvedAt) invalid('Start time must not be after the resolution time');
    }
    const componentIds = [...new Set(array(input.componentIds ?? before?.componentIds ?? [], 30, 'Affected components')
      .map(value => string(value, 'Component ID', 36, 36)))];
    const allowed = new Set(config.components.map(item => item.id));
    if (before) for (const componentId of before.componentIds) allowed.add(componentId);
    if (!componentIds.every(componentId => allowed.has(componentId))) invalid('Choose components on this page');
    const updates = (before?.updates ?? []).map(update => ({ ...update }));
    // Clients that omit the revision may carry a stale updates array: merge it instead of replacing
    // the newer history already stored. Omitted updates (legacy clients) are still accepted.
    const incoming = Array.isArray(input.updates) ? array(input.updates, 30, 'Updates') : [];
    for (const value of incoming) {
      const entry = object(value);
      const update = {
        at: integer(entry.at, 'Update time', 0, Number.MAX_SAFE_INTEGER),
        state: choice(entry.state, incidentStates, 'Incident state'),
        message: string(entry.message ?? '', 'Update', 1000),
      };
      if (!updates.some(item => item.at === update.at && item.state === update.state && item.message === update.message)) {
        updates.push(update);
      }
    }
    updates.sort((a, b) => a.at - b.at);
    if (updates.length && updates[updates.length - 1].at > now) invalid('Incident updates must be in chronological order');
    if (updates.length && startedAt > updates[updates.length - 1].at) {
      invalid('Start time must not be after the latest recorded update');
    }
    const message = string(input.message ?? '', 'Update', 1000).trim();
    if (message || before && before.state !== state) updates.push({ at: now, state, message });
    const componentLabels: Record<string, string> = { ...(before?.componentLabels ?? {}) };
    for (const componentId of componentIds) {
      if (componentLabels[componentId]) continue;
      const current = config.components.find(item => item.id === componentId);
      const label = current?.label ?? config.removedComponents?.[componentId];
      if (label) componentLabels[componentId] = label;
    }
    const revision = expectedRevision + 1;
    const incident: StatusIncident = { id, title: required(input.title ?? before?.title, 'Incident title', 100),
      description: string(input.description ?? before?.description ?? '', 'Public description', 2000), componentIds,
      severity, state, startedAt, resolvedAt, updates: updates.slice(-30), revision,
      ...(Object.keys(componentLabels).length ? { componentLabels } : {}) };
    this.db.write(`INSERT INTO status_incidents VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET started = excluded.started, resolved = excluded.resolved, config = excluded.config`,
      id, pageId, startedAt, resolvedAt, JSON.stringify(incident));
    this.db.write('UPDATE status_pages SET updated = ?, revision = revision + 1 WHERE id = ?', now, pageId);
    this.invalidatePublic(page.slug);
    return page.slug;
  }

  /** Drop cached public views. Pass a slug to invalidate one page; omit it to clear every page. */
  invalidatePublic(slug?: string) {
    if (slug === undefined) this.cache.clear();
    else this.cache.delete(slug);
  }

  /**
   * Selectively drop cached views for pages whose components reference any of these job or
   * heartbeat ids, plus that page's history/latency/rate entries keyed by the matched source.
   * The scan is bounded to the 20 most recently updated pages; an empty list is a no-op.
   */
  invalidateSources(ids: string[]) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && id.length > 0));
    if (!wanted.size) return;
    const pages = this.db.rows<Pick<PageRow, 'slug' | 'config'>>(
      'SELECT slug, config FROM status_pages ORDER BY updated DESC, id LIMIT ?', 20);
    for (const page of pages) {
      const config = parseConfig(page.config);
      const matched = new Set(config.components.map(item => item.sourceId).filter(sourceId => wanted.has(sourceId)));
      if (!matched.size) continue;
      this.invalidatePublic(page.slug);
      for (const sourceId of matched) {
        const prefix = sourceId + ':';
        const clear = <T>(cache: Map<string, T>) => {
          for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
        };
        clear(this.histories);
        clear(this.latencies);
        clear(this.rates);
      }
    }
  }

  invalidateHistory() {
    this.invalidatePublic();
    this.histories.clear();
    this.latencies.clear();
    this.rates.clear();
  }

  private projection(row: PageRow, config: PageConfig, now: number, scope: ProjectionScope,
    windows = this.monitoring.maintenanceWindows(now), minimum = this.db.settings().minInterval,
    evidence: CurrentEvidence = new Map(), retention = this.db.settings().retention) {
    const open = this.openIncidents(row.id);
    const resolved = scope === 'list' ? { rows: [], next: null } : this.incidentRowsPage(row.id, null, INCIDENT_PAGE, false);
    const incidents = [...open, ...resolved.rows.map(raw => parseIncident(raw.config))];
    const componentHealth: Record<string, PublicHealth> = {};
    const mapped = config.components.filter(item => scope === 'detail' || item.visible).map(item => {
      const report = this.health(item, now, minimum, scope === 'public' ? config.historyDays : 0,
        config.showLatency && scope === 'public', windows, evidence, retention);
      const overrides = open.filter(incident => incident.state !== 'resolved' && incident.startedAt <= now &&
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
    for (const [id, label] of Object.entries(config.removedComponents ?? {})) if (!publicLabels.has(id)) publicLabels.set(id, label);
    const publicIncidents = incidents.filter(entry => !entry.componentIds.length || entry.componentIds.some(id => publicLabels.has(id)));
    const active = publicIncidents.filter(entry => entry.state !== 'resolved' && entry.startedAt <= now);
    // One component outage is partial when another visible component is healthy; otherwise keep it major.
    const worst = healthOrder.find(value => visible.some(({ report }) => report.state === value) ||
      value === 'Major Outage' && active.some(entry => entry.severity === 'critical') ||
      value === 'Partial Outage' && active.some(entry => entry.severity === 'major') ||
      value === 'Degraded Performance' && active.some(entry => entry.severity === 'minor')) ?? 'Unknown';
    const health = worst === 'Major Outage' && !active.some(entry => entry.severity === 'critical' && !entry.componentIds.length) &&
      visible.some(({ report }) => report.state === 'Operational') ? 'Partial Outage' : worst;
    return { incidents, publicIncidents, health, componentHealth, visible, windows, publicLabels, incidentNext: resolved.next };
  }

  private cachedRows<T>(cache: Map<string, { at: number; rows: T[] }>, key: string, now: number, ttl: number, read: () => T[]) {
    const entry = cache.get(key);
    if (entry && now < entry.at + ttl) return entry.rows;
    const rows = read();
    cache.delete(key);
    if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: now, rows });
    return rows;
  }

  private scheduledSamples(id: string, revision: number, since: number, now: number, limit: number) {
    return this.db.rows<Sample>(`SELECT finished AS at, state FROM runs
      WHERE job_id = ? AND revision = ? AND source = 'scheduled' AND finished >= ? AND finished <= ?
        AND state IN ('success', 'failure', 'interrupted')
      ORDER BY finished DESC, id DESC LIMIT ?`, id, revision, since, now, limit);
  }

  private history(id: string, revision: number, days: number, now: number, retention: number): HistorySummary {
    const anchor = Math.floor(now / DAY) * DAY;
    const start = anchor - (days - 1) * DAY;
    const since = Math.max(start, now - retention * DAY);
    const [summary] = this.cachedRows(this.histories, `${id}:${revision}:${days}:${retention}:${anchor}`, now,
      HISTORY_TTL, () => {
        const rows = this.db.rows<{ day: number; total: number; success: number; interrupted: number }>(`
          SELECT CAST(finished / ${DAY} AS INTEGER) * ${DAY} AS day,
            COALESCE(SUM(CASE WHEN state IN ('success', 'failure') THEN 1 ELSE 0 END), 0) AS total,
            COALESCE(SUM(CASE WHEN state = 'success' THEN 1 ELSE 0 END), 0) AS success,
            COALESCE(SUM(CASE WHEN state = 'interrupted' THEN 1 ELSE 0 END), 0) AS interrupted
          FROM runs WHERE job_id = ? AND revision = ? AND source = 'scheduled'
            AND finished >= ? AND finished <= ? AND state IN ('success', 'failure', 'interrupted')
          GROUP BY CAST(finished / ${DAY} AS INTEGER)`, id, revision, since, now);
        const byDay = new Map(rows.map(row => [row.day, row]));
        const bars = Array.from({ length: days }, (_, index) => {
          const day = start + index * DAY;
          const row = byDay.get(day);
          return { day, total: row?.total ?? 0, success: row?.success ?? 0, interrupted: row?.interrupted ?? 0 };
        });
        let completed = 0, success = 0, interrupted = 0;
        for (const bar of bars) { completed += bar.total; success += bar.success; interrupted += bar.interrupted; }
        return [{ bars, completed, interrupted, uptime: completed ? success / completed * 100 : null }];
      });
    return summary;
  }

  private successRate(id: string, revision: number, now: number, retention: number) {
    const since = Math.max(now - 7 * DAY, now - retention * DAY);
    const [row] = this.cachedRows(this.rates, `${id}:${revision}:${retention}`, now, HEALTH_TTL, () => [
      this.db.one<{ success: number; total: number }>(`SELECT COALESCE(SUM(CASE WHEN state = 'success' THEN 1 ELSE 0 END), 0) AS success,
        COUNT(*) AS total FROM runs WHERE job_id = ? AND revision = ? AND source = 'scheduled'
        AND finished >= ? AND finished <= ? AND state IN ('success', 'failure')`, id, revision, since, now) ?? { success: 0, total: 0 },
    ]);
    return row.total ? row.success / row.total * 100 : null;
  }

  private latencySamples(id: string, revision: number, since: number, now: number) {
    const latency = this.db.rows<{ duration: number | null }>(`SELECT response_ms AS duration FROM runs
      WHERE job_id = ? AND revision = ? AND source = 'scheduled' AND finished >= ? AND finished <= ?
      ORDER BY finished DESC LIMIT 100`, id, revision, since, now).filter((row): row is Latency => row.duration !== null);
    if (!latency.length) latency.push(...this.db.rows<{ duration: number | null }>(`SELECT a.duration AS duration
      FROM attempts a JOIN runs r ON r.id = a.run_id WHERE a.job_id = ? AND r.revision = ? AND a.source = 'scheduled'
      AND a.started >= ? AND a.started <= ? AND a.status IS NOT NULL AND a.duration IS NOT NULL
      ORDER BY a.started DESC LIMIT 100`, id, revision, since, now).filter((row): row is Latency => row.duration !== null));
    return latency;
  }

  private health(item: StatusComponent, now: number, minimum: number, days: number, showLatency: boolean,
    windows: ReturnType<Monitoring['maintenanceWindows']>, evidence: CurrentEvidence, retention: number): Evidence {
    const empty: Evidence = { state: 'Unknown', uptime: null, latency: null, bars: [], completed: 0, interrupted: 0, windowDays: days };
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
    const history = days ? this.history(job.id, job.execution_revision, days, now, retention) : null;
    const report: Evidence = { ...empty, uptime: history?.uptime ?? null, bars: history?.bars ?? [],
      completed: history?.completed ?? 0, interrupted: history?.interrupted ?? 0, windowDays: days };
    const withLatency = showLatency || item.latencyThreshold !== null;
    let metric: number | null = null;
    if (withLatency) {
      const since = Math.max(now - 7 * DAY, now - retention * DAY);
      const ttl = !inactive && item.latencyThreshold !== null ? HEALTH_TTL : HISTORY_TTL;
      const latency = this.cachedRows(this.latencies, `${job.id}:${job.execution_revision}:${retention}`, now, ttl,
        () => this.latencySamples(job.id, job.execution_revision, since, now));
      const values = latency.map(sample => sample.duration).sort((a, b) => a - b);
      metric = values.length ? values[Math.ceil(values.length * item.latencyPercentile / 100) - 1] : null;
      if (showLatency) report.latency = metric;
    }
    if (inactive) return { ...report, state: inactiveReport.state, reason: inactiveReport.reason };
    const key = `${job.id}:${job.execution_revision}`;
    let current = evidence.get(key);
    if (!current) {
      const since = now - retention * DAY;
      const scheduled = this.scheduledSamples(job.id, job.execution_revision, since, now, 20);
      const manual = scheduled.length ? this.db.rows<Sample>(`SELECT finished AS at, state FROM runs
        WHERE job_id = ? AND revision = ? AND source = 'manual' AND finished >= ? AND finished <= ?
          AND state IN ('success', 'failure', 'interrupted')
        ORDER BY finished DESC, id DESC LIMIT 20`, job.id, job.execution_revision, since, now) : [];
      current = { scheduled, manual };
      evidence.set(key, current);
    }
    const latest = current.scheduled[0];
    if (!latest) return { ...report, reason: 'No recent scheduled results' };
    if (item.staleMinutes !== null) {
      if (now - latest.at > item.staleMinutes * 60_000) return { ...report, reason: 'Scheduled results are stale' };
    } else if (job.next !== null && now - job.next > 15 * 60_000) {
      return { ...report, reason: 'Scheduled results are stale' };
    }
    const checks = current.manual.length ? [...current.scheduled, ...current.manual].sort((a, b) => b.at - a.at) : current.scheduled;
    if (checks[0].state === 'interrupted') return { ...report, state: 'Unknown', reason: 'Latest check was interrupted' };
    if (checks[0].state === 'failure') {
      let streak = 0;
      while (streak < checks.length && checks[streak].state === 'failure') streak++;
      return { ...report, state: streak >= item.failureThreshold ? 'Major Outage' : 'Degraded Performance' };
    }
    let successes = 0;
    while (successes < checks.length && checks[successes].state === 'success') successes++;
    if (checks.some(sample => sample.state === 'failure') && successes < item.recoveryThreshold) {
      return { ...report, state: 'Degraded Performance', reason: 'Awaiting recovery checks' };
    }
    if (item.successThreshold !== null) {
      const recentSuccess = this.successRate(job.id, job.execution_revision, now, retention);
      if (recentSuccess !== null && recentSuccess < item.successThreshold) {
        return { ...report, state: 'Degraded Performance', reason: 'Success rate below threshold' };
      }
    }
    if (item.latencyThreshold !== null && metric !== null && metric > item.latencyThreshold) {
      return { ...report, state: 'Degraded Performance', reason: 'Latency above threshold' };
    }
    return { ...report, state: 'Operational' };
  }

  private publishedPage(slug: string) {
    const row = this.db.one<PageRow>('SELECT * FROM status_pages WHERE slug = ?', slug);
    if (!row) return null;
    const config = parseConfig(row.config);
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
    const incidents = publicIncidents.map(({ title, description, severity, state, startedAt, resolvedAt, updates, componentIds, componentLabels }) =>
      ({ title, description, severity, state, startedAt, resolvedAt, updates,
        components: componentIds.flatMap(id => {
          if (!publicLabels.has(id)) return [];
          const label = componentLabels?.[id] ?? publicLabels.get(id);
          return label ? [label] : [];
        }) }));
    const maintenance = windows.flatMap(window => {
      const labels = visible.filter(({ item }) => window.subjects.includes(item.sourceId)).map(({ item }) => item.label);
      return labels.length ? [{ starts: window.starts, ends: window.ends, components: labels }] : [];
    });
    const { title, description, logo, theme, layout, timezone } = config;
    // The footer reports when the underlying page data changed, not when this view was rendered.
    const page = { title, description, logo, theme, layout, timezone, health, updatedAt: row.updated, components, incidents, maintenance };
    this.cache.delete(slug);
    if (this.cache.size >= 20) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(slug, { expires: now + HEALTH_TTL, page });
    return page;
  }
}
