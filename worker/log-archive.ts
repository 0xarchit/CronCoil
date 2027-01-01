import type { Attempt } from '../src/model';
import { hash } from './crypto';
import { DAY, type Store } from './storage';

const interval = 15 * 60_000;
const lifetime = 30 * DAY;
const sizeLimit = 128 * 1024;
const batchId = /^[\w-]{43}$/;
type Batch = { id: string; created: number; expires: number; first_started: number; last_started: number; entries: number };

export class LogArchive {
  constructor(private db: Store, private kv: KVNamespace, private prefix: string) {}

  private workDue(retention: number) {
    const row = this.db.one<{ finished: number }>(`SELECT a.finished FROM attempts a
      JOIN runs r ON r.id = a.run_id WHERE a.finished IS NOT NULL AND r.finished IS NOT NULL
      ORDER BY a.finished LIMIT 1`);
    const next = this.db.get<unknown>('logArchiveNext', 0);
    return row ? Math.max(row.finished + retention * DAY, typeof next === 'number' && Number.isFinite(next) ? next : 0) : Infinity;
  }

  private cleanupDue() {
    return this.db.one<{ at: number | null }>('SELECT MIN(expires) AS at FROM log_archive_batches')?.at ?? Infinity;
  }

  due(retention: number) {
    return Math.min(this.workDue(retention), this.cleanupDue());
  }

  reserve(now: number, retention: number) {
    if (this.due(retention) > now) return [];
    const rows = this.workDue(retention) <= now ? this.db.rows<Attempt>(`SELECT a.id, a.run_id, a.job_id, substr(a.job_name, 1, 100) AS job_name,
      a.source, a.scheduled, a.started, a.finished, a.drift, a.duration, a.attempt, a.status, a.outcome,
      substr(a.preview, 1, 1024) AS preview, substr(a.error, 1, 1024) AS error,
      a.readiness, a.ready_elapsed, a.method, r.state AS run_state, r.triggered_by AS triggeredBy
      FROM attempts a JOIN runs r ON r.id = a.run_id
      WHERE a.finished <= ? AND r.finished IS NOT NULL ORDER BY a.finished, a.id LIMIT 100`, now - retention * DAY) : [];
    if (rows.length) this.db.set('logArchiveNext', now + interval);
    this.db.write(`DELETE FROM log_archive_batches WHERE id IN (
      SELECT id FROM log_archive_batches WHERE expires <= ? ORDER BY expires LIMIT 100)`, now);
    return rows;
  }

  async put(input: Attempt[], now: number) {
    const encoder = new TextEncoder();
    const rows: Attempt[] = [];
    const encoded: string[] = [];
    let size = 2;
    for (const row of input) {
      const serialized = JSON.stringify(row);
      size += encoder.encode(serialized).byteLength + Number(rows.length !== 0);
      if (size > sizeLimit) break;
      rows.push(row);
      encoded.push(serialized);
    }
    if (!rows.length) throw new Error('An attempt exceeded the archive batch limit');
    const body = '[' + encoded.join(',') + ']';
    const id = (await hash(body)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await this.kv.put(`${this.prefix}/${id}`, body, { expirationTtl: lifetime / 1000 });
    return { id, created: now, expires: now + lifetime, rows };
  }

  finish(batch: Awaited<ReturnType<LogArchive['put']>>, cutoff: number) {
    const { id, created, expires, rows } = batch;
    if (rows.some(row => row.finished == null || row.finished > cutoff)) return;
    this.db.write('INSERT OR IGNORE INTO log_archive_batches VALUES (?, ?, ?, ?, ?, ?)',
      id, created, expires, Math.min(...rows.map(row => row.started)), Math.max(...rows.map(row => row.started)), rows.length);
    const ids = rows.map(row => row.id);
    this.db.write(`DELETE FROM attempts WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
    this.db.invalidateCleanup();
  }

  batches(now: number, cursor: string | null) {
    const [created, id] = cursor?.split('.', 2) ?? [];
    const before = created && Number.isSafeInteger(Number(created)) && batchId.test(id ?? '');
    const rows = this.db.rows<Batch>(`SELECT * FROM log_archive_batches WHERE expires > ?
      ${before ? 'AND (created, id) < (?, ?)' : ''} ORDER BY created DESC, id DESC LIMIT 26`,
      now, ...(before ? [Number(created), id] : []));
    const last = rows[24];
    return { rows: rows.slice(0, 25), next: rows.length > 25 ? `${last.created}.${last.id}` : null };
  }

  async download(id: string, now: number) {
    if (!batchId.test(id) || !this.db.one('SELECT 1 FROM log_archive_batches WHERE id = ? AND expires > ?', id, now)) return null;
    return this.kv.get(`${this.prefix}/${id}`, { type: 'text', cacheTtl: 30 });
  }
}
