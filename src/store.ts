import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { RentalState } from './model.js';

export interface Build {
  id: string;
  rental_id: string;
  /** Empty when a ready image is copied instead. */
  git_url: string;
  git_ref: string | null;
  root_dir: string | null;
  /** A ready public image instead of a repository. */
  source_image: string | null;
  /** What was recognised: static, vite, flask, dockerfile ... null until then. */
  stack: string | null;
  state: 'queued' | 'running' | 'succeeded' | 'failed';
  message: string;
  /** Of an automatic build from the start; else known when the code was fetched. */
  commit_sha: string | null;
  automatic: boolean;
  /** Failed for a reason that says nothing about the commit. */
  transient: boolean;
  step: BuildStep | null;
  image: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
}

export type BuildStep = 'downloading' | 'building';

/** What is known about the repository of an app that updates itself. */
export interface UpdateCheck {
  rental_id: string;
  source: string;
  next_at: Date;
  checked_at: Date | null;
  seen_commit: string | null;
  seen_at: Date | null;
  errors: number;
  problem: string | null;
  problem_commit: string | null;
}

export interface Export {
  id: string;
  rental_id: string;
  owner_sub: string;
  /** empty: the app has no stored data. */
  state: 'running' | 'ready' | 'failed' | 'empty';
  message: string;
  object_key: string;
  bytes: string | null;
  created_at: Date;
}

/** A new app being filled from a copy. */
export interface Restore {
  id: string;
  rental_id: string;
  export_id: string;
  state: 'running' | 'done' | 'failed';
  message: string;
  updated_at: Date;
}

export interface Tombstone {
  rental_id: string;
  owner_sub: string;
  app: string;
  rental_created_at: Date;
  created_at: Date;
}

/** What one rental used at sampling time. Pod counters are cumulative. */
export interface Reading {
  rentalId: string;
  ownerSub: string;
  /** When the app became ready; undefined when it is not running. */
  runningSince: Date | undefined;
  storageBytes: number;
  /** What is really on the volume, when the kubelet knows it. */
  usedBytes?: number;
  pods: { uid: string; cpuNs: number; txBytes: number; memoryBytes: number }[];
}

export interface UsageRow {
  rental_id: string;
  owner_sub: string;
  seconds_running: number;
  cpu_seconds: number;
  memory_byte_seconds: number;
  storage_bytes: number;
  egress_bytes: number;
}

const BUILD_COLUMNS = 'id, rental_id, git_url, git_ref, root_dir, source_image, stack, state, message, commit_sha, automatic, transient, step, image, started_at, finished_at, created_at';
const CHECK_COLUMNS = 'rental_id, source, next_at, checked_at, seen_commit, seen_at, errors, problem, problem_commit';
const EXPORT_COLUMNS = 'id, rental_id, owner_sub, state, message, object_key, bytes, created_at';
const RESTORE_COLUMNS = 'id, rental_id, export_id, state, message, updated_at';
/** Advisory lock keys. Usage writes and reads share one, so a sample never appears behind a cursor the core already passed. */
const USAGE_LOCK = 7001;
const CONTROLLER_LOCK = 7002;

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The "hosting" database: events, usage, builds, exports and tombstones. */
export class Store {
  readonly pool: pg.Pool;
  /** Lock holders keep a connection while they query through `pool`; a shared pool could deadlock. */
  private readonly locks: pg.Pool;

  constructor(databaseUrl: string, onError: (e: Error) => void = () => undefined) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    this.locks = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    this.pool.on('error', onError);
    this.locks.on('error', onError);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.pool.end(), this.locks.end()]);
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>, pool = this.pool): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** One change at a time per rental: API calls and the controller both rewrite the record on the namespace. */
  withRental<T>(rentalId: string, fn: () => Promise<T>): Promise<T> {
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [rentalId]);
      return fn();
    }, this.locks);
  }

  /** Runs fn only when no other replica's controller is busy. */
  asController(fn: () => Promise<void>): Promise<boolean> {
    return this.tx(async (c) => {
      const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS ok', [CONTROLLER_LOCK]);
      if (!rows[0]!.ok) return false;
      await fn();
      return true;
    }, this.locks);
  }

  // --- state and events

  /** Stores the state and, when it changed, queues rental.state_changed in the same transaction. */
  recordState(r: { rentalId: string; ownerSub: string; app: string }, state: RentalState, reason: string): Promise<boolean> {
    return this.tx((c) => this.writeState(c, r, state, reason));
  }

  private async writeState(c: pg.PoolClient, r: { rentalId: string; ownerSub: string; app: string }, state: RentalState, reason: string): Promise<boolean> {
    const { rowCount } = await c.query(
      `INSERT INTO rental_states AS s (rental_id, owner_sub, app, state, reason) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (rental_id) DO UPDATE SET app = $3, state = $4, reason = $5, updated_at = now()
       WHERE s.state <> 'deleted' AND (s.state, s.reason, s.app) IS DISTINCT FROM ($4, $5, $3)`,
      [r.rentalId, r.ownerSub, r.app, state, reason],
    );
    if (!rowCount) return false;
    const id = randomUUID();
    const event = {
      id, type: 'rental.state_changed', version: 1, occurred_at: new Date().toISOString(), producer: 'hosting',
      data: { rental_id: r.rentalId, backend: 'hosting', state, reason, owner_sub: r.ownerSub },
    };
    await c.query('INSERT INTO outbox (id, type, payload) VALUES ($1, $2, $3)', [id, event.type, event]);
    return true;
  }

  async known(rentalId: string): Promise<{ owner_sub: string; app: string; created_at: Date } | undefined> {
    const { rows } = await this.pool.query<{ owner_sub: string; app: string; created_at: Date }>('SELECT owner_sub, app, created_at FROM rental_states WHERE rental_id = $1', [rentalId]);
    return rows[0];
  }

  tombstone(r: { rentalId: string; ownerSub: string; app: string; createdAt: Date }, reason: string): Promise<void> {
    return this.tx(async (c) => {
      await this.writeState(c, r, 'deleted', reason);
      await c.query('INSERT INTO tombstones (rental_id, owner_sub, app, rental_created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [r.rentalId, r.ownerSub, r.app, r.createdAt]);
      await c.query('UPDATE builds SET log = NULL, updated_at = now() WHERE rental_id = $1', [r.rentalId]);
      await c.query('DELETE FROM usage_counters WHERE rental_id = $1', [r.rentalId]);
      await c.query('DELETE FROM restores WHERE rental_id = $1', [r.rentalId]);
      await c.query('DELETE FROM update_checks WHERE rental_id = $1', [r.rentalId]);
    });
  }

  async getTombstone(rentalId: string): Promise<Tombstone | undefined> {
    return (await this.pool.query<Tombstone>('SELECT rental_id, owner_sub, app, rental_created_at, created_at FROM tombstones WHERE rental_id = $1', [rentalId])).rows[0];
  }

  // --- builds

  /** Queues a build. Older open builds of the rental are replaced; their ids are returned so their jobs can be removed. */
  queueBuild(rentalId: string, s: { git_url?: string | undefined; git_ref?: string | undefined; root_dir?: string | undefined; image?: string; commit?: string }): Promise<{ id: string; replaced: string[] }> {
    return this.tx(async (c) => {
      const replaced = await this.closeBuilds(c, rentalId, 'Replaced by a newer build.');
      const id = randomUUID();
      await c.query(`INSERT INTO builds (id, rental_id, git_url, git_ref, root_dir, source_image, stack, commit_sha, automatic, state, message) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued', 'Waiting for a free build slot.')`, [id, rentalId, s.git_url ?? '', s.git_ref ?? null, s.root_dir ?? null, s.image ?? null, s.image ? 'image' : null, s.commit ?? null, !!s.commit]);
      return { id, replaced };
    });
  }

  cancelBuilds(rentalId: string, message: string): Promise<string[]> {
    return this.tx((c) => this.closeBuilds(c, rentalId, message));
  }

  private async closeBuilds(c: pg.PoolClient, rentalId: string, message: string): Promise<string[]> {
    const { rows } = await c.query<{ id: string }>(
      `UPDATE builds SET state = 'failed', transient = true, message = $2, finished_at = now(), updated_at = now() WHERE rental_id = $1 AND state IN ('queued', 'running') RETURNING id`,
      [rentalId, message],
    );
    return rows.map((r) => r.id);
  }

  async latestBuild(rentalId: string): Promise<Build | undefined> {
    return (await this.pool.query<Build>(`SELECT ${BUILD_COLUMNS} FROM builds WHERE rental_id = $1 ORDER BY created_at DESC LIMIT 1`, [rentalId])).rows[0];
  }

  async builds(rentalId: string): Promise<Build[]> {
    return (await this.pool.query<Build>(`SELECT ${BUILD_COLUMNS} FROM builds WHERE rental_id = $1 ORDER BY created_at DESC LIMIT 50`, [rentalId])).rows;
  }

  /** Builds asked for in the last 24 hours, and when the oldest of them stops counting. */
  async recentBuilds(rentalId: string): Promise<{ count: number; nextAt: Date | null }> {
    const { rows } = await this.pool.query<{ count: number; next: Date | null }>(
      `SELECT count(*)::int AS count, min(created_at) + interval '1 day' AS next FROM builds WHERE rental_id = $1 AND created_at > now() - interval '1 day'`, [rentalId]);
    return { count: rows[0]!.count, nextAt: rows[0]!.next };
  }

  async build(rentalId: string, id: string): Promise<(Build & { log: string | null }) | undefined> {
    return (await this.pool.query<Build & { log: string | null }>(`SELECT ${BUILD_COLUMNS}, log FROM builds WHERE rental_id = $1 AND id = $2`, [rentalId, id])).rows[0];
  }

  async openBuilds(): Promise<Build[]> {
    return (await this.pool.query<Build>(`SELECT ${BUILD_COLUMNS} FROM builds WHERE state IN ('queued', 'running') ORDER BY created_at`)).rows;
  }

  async startBuild(id: string): Promise<boolean> {
    return !!(await this.pool.query(`UPDATE builds SET state = 'running', message = 'Building.', started_at = now(), updated_at = now() WHERE id = $1 AND state = 'queued'`, [id])).rowCount;
  }

  async setBuildStack(id: string, stack: string): Promise<void> {
    await this.pool.query('UPDATE builds SET stack = $2, updated_at = now() WHERE id = $1', [id, stack]);
  }

  /** false when the build was replaced or cancelled meanwhile. */
  async finishBuild(id: string, r: { state: 'succeeded' | 'failed'; message: string; commit?: string; image?: string; log: string; transient?: boolean }): Promise<boolean> {
    // Postgres text cannot hold NUL bytes, and build output is untrusted.
    return !!(await this.pool.query(
      `UPDATE builds SET state = $2, message = $3, commit_sha = coalesce($4, commit_sha), image = $5, log = $6, transient = $7, finished_at = now(), updated_at = now() WHERE id = $1 AND state IN ('queued', 'running')`,
      [id, r.state, r.message, r.commit ?? null, r.image ?? null, r.log.replaceAll('\0', ''), r.transient ?? false],
    )).rowCount;
  }

  async setBuildStep(id: string, step: BuildStep): Promise<void> {
    await this.pool.query('UPDATE builds SET step = $2, updated_at = now() WHERE id = $1', [id, step]);
  }

  /** The build whose image runs (or last ran). */
  async lastSuccess(rentalId: string): Promise<Build | undefined> {
    return (await this.pool.query<Build>(`SELECT ${BUILD_COLUMNS} FROM builds WHERE rental_id = $1 AND state = 'succeeded' ORDER BY created_at DESC LIMIT 1`, [rentalId])).rows[0];
  }

  /** It was built, but does not start: the version before runs again. */
  async startFailed(id: string, message: string, transient: boolean): Promise<void> {
    await this.pool.query(`UPDATE builds SET state = 'failed', message = $2, transient = $3, updated_at = now() WHERE id = $1 AND state = 'succeeded'`, [id, message, transient]);
  }

  /** Failed tries to build one commit of one source: through its own fault, and all. */
  async failures(b: Pick<Build, 'rental_id' | 'git_url' | 'git_ref' | 'root_dir'>, commit: string): Promise<{ own: number; all: number }> {
    return (await this.pool.query<{ own: number; all: number }>(
      `SELECT count(*) FILTER (WHERE NOT transient)::int AS own, count(*)::int AS all FROM builds
       WHERE rental_id = $1 AND commit_sha = $2 AND state = 'failed' AND git_url = $3 AND git_ref IS NOT DISTINCT FROM $4 AND root_dir IS NOT DISTINCT FROM $5`,
      [b.rental_id, commit, b.git_url, b.git_ref, b.root_dir])).rows[0]!;
  }

  // --- automatic updates

  async updateChecks(): Promise<UpdateCheck[]> {
    return (await this.pool.query<UpdateCheck>(`SELECT ${CHECK_COLUMNS} FROM update_checks`)).rows;
  }

  async updateCheck(rentalId: string): Promise<UpdateCheck | undefined> {
    return (await this.pool.query<UpdateCheck>(`SELECT ${CHECK_COLUMNS} FROM update_checks WHERE rental_id = $1`, [rentalId])).rows[0];
  }

  async newUpdateCheck(rentalId: string, source: string, nextAt: Date): Promise<UpdateCheck> {
    await this.removeUpdateCheck(rentalId);
    return (await this.pool.query<UpdateCheck>(`INSERT INTO update_checks (rental_id, source, next_at) VALUES ($1, $2, $3) RETURNING ${CHECK_COLUMNS}`, [rentalId, source, nextAt])).rows[0]!;
  }

  /** Does nothing when the source changed or the updates were switched off meanwhile. */
  async saveUpdateCheck(c: UpdateCheck): Promise<void> {
    await this.pool.query(
      `UPDATE update_checks SET next_at = $3, checked_at = $4, seen_commit = $5, seen_at = $6, errors = $7, problem = $8, problem_commit = $9, updated_at = now() WHERE rental_id = $1 AND source = $2`,
      [c.rental_id, c.source, c.next_at, c.checked_at, c.seen_commit, c.seen_at, c.errors, c.problem, c.problem_commit]);
  }

  async removeUpdateCheck(rentalId: string): Promise<void> {
    await this.pool.query('DELETE FROM update_checks WHERE rental_id = $1', [rentalId]);
  }

  // --- exports

  /** The running export of a rental if there is one (repeating the call is safe), else a new one with its one-time upload token. */
  async startExport(rentalId: string, ownerSub: string, objectKey: string, token: string): Promise<{ export: Export; created: boolean }> {
    const { rows } = await this.pool.query<Export>(
      `INSERT INTO exports (id, rental_id, owner_sub, state, message, object_key, token_hash) VALUES ($1, $2, $3, 'running', 'The export is being prepared.', $4, $5)
       ON CONFLICT (rental_id) WHERE state = 'running' DO NOTHING RETURNING ${EXPORT_COLUMNS}`,
      [randomUUID(), rentalId, ownerSub, objectKey, sha256(token)],
    );
    if (rows[0]) return { export: rows[0], created: true };
    const running = (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE rental_id = $1 AND state = 'running'`, [rentalId])).rows[0];
    return running ? { export: running, created: false } : this.startExport(rentalId, ownerSub, objectKey, token);
  }

  async emptyExport(rentalId: string, ownerSub: string, message: string): Promise<Export> {
    return (await this.pool.query<Export>(`INSERT INTO exports (id, rental_id, owner_sub, state, message, object_key) VALUES ($1, $2, $3, 'empty', $4, '') RETURNING ${EXPORT_COLUMNS}`, [randomUUID(), rentalId, ownerSub, message])).rows[0]!;
  }

  async export(rentalId: string, id: string): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE rental_id = $1 AND id = $2`, [rentalId, id])).rows[0];
  }

  async runningExports(): Promise<Export[]> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE state = 'running'`)).rows;
  }

  async oldExports(days: number): Promise<Export[]> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE state <> 'running' AND updated_at < now() - make_interval(days => $1) AND NOT EXISTS (SELECT 1 FROM restores r WHERE r.export_id = exports.id AND r.state = 'running')`, [days])).rows;
  }

  async exportsOf(rentalId: string): Promise<Export[]> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE rental_id = $1`, [rentalId])).rows;
  }

  async hasCopies(rentalId: string): Promise<boolean> {
    return (await this.exportsOf(rentalId)).some((x) => x.object_key);
  }

  async removeExport(id: string): Promise<void> {
    await this.pool.query('DELETE FROM exports WHERE id = $1', [id]);
  }

  /** Spends the upload token. undefined: unknown, used, or no longer running. */
  async claimUpload(id: string, token: string): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`UPDATE exports SET token_hash = NULL, updated_at = now() WHERE id = $1 AND token_hash = $2 AND state = 'running' RETURNING ${EXPORT_COLUMNS}`, [id, sha256(token)])).rows[0];
  }

  /** false: the export was removed or given up meanwhile. */
  async uploaded(id: string, bytes: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE exports SET bytes = $2, updated_at = now() WHERE id = $1 AND state = 'running'`, [id, bytes]);
    return !!rowCount;
  }

  async finishExport(id: string, state: 'ready' | 'failed', message: string): Promise<void> {
    await this.pool.query(`UPDATE exports SET state = $2, message = $3, token_hash = NULL, updated_at = now() WHERE id = $1 AND state = 'running'`, [id, state, message]);
  }

  /** Any copy by its id: a new app asks for the copy of an older one. */
  async exportById(id: string): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE id = $1`, [id])).rows[0];
  }

  // --- restores

  /** A new attempt; an older one of the same app is replaced. */
  async newRestore(rentalId: string, exportId: string): Promise<Restore> {
    return (await this.pool.query<Restore>(
      `INSERT INTO restores (rental_id, id, export_id, state) VALUES ($1, $2, $3, 'running')
       ON CONFLICT (rental_id) DO UPDATE SET id = $2, export_id = $3, state = 'running', message = '', token_hash = NULL, updated_at = now() RETURNING ${RESTORE_COLUMNS}`,
      [rentalId, randomUUID(), exportId],
    )).rows[0]!;
  }

  async restore(rentalId: string): Promise<Restore | undefined> {
    return (await this.pool.query<Restore>(`SELECT ${RESTORE_COLUMNS} FROM restores WHERE rental_id = $1`, [rentalId])).rows[0];
  }

  async runningRestores(): Promise<Restore[]> {
    return (await this.pool.query<Restore>(`SELECT ${RESTORE_COLUMNS} FROM restores WHERE state = 'running'`)).rows;
  }

  async setRestoreToken(id: string, token: string): Promise<void> {
    await this.pool.query('UPDATE restores SET token_hash = $2, updated_at = now() WHERE id = $1', [id, sha256(token)]);
  }

  /** Spends the download token. undefined: unknown, used, or the copy is gone. */
  async claimRestore(id: string, token: string): Promise<{ object_key: string; bytes: string } | undefined> {
    return (await this.pool.query<{ object_key: string; bytes: string }>(
      `UPDATE restores r SET token_hash = NULL, updated_at = now() FROM exports x WHERE r.id = $1 AND r.token_hash = $2 AND r.state = 'running' AND x.id = r.export_id AND x.state = 'ready' RETURNING x.object_key, x.bytes`,
      [id, sha256(token)])).rows[0];
  }

  async finishRestore(id: string, state: 'done' | 'failed', message: string): Promise<void> {
    await this.pool.query(`UPDATE restores SET state = $2, message = $3, token_hash = NULL, updated_at = now() WHERE id = $1 AND state = 'running'`, [id, state, message]);
  }

  // --- usage

  addUsage(readings: Reading[]): Promise<void> {
    if (!readings.length) return Promise.resolve();
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [USAGE_LOCK]);
      const end = (await c.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      for (const r of readings) {
        const last = (await c.query<{ period_end: Date }>('SELECT period_end FROM usage_samples WHERE rental_id = $1 ORDER BY period_end DESC LIMIT 1', [r.rentalId])).rows[0]?.period_end;
        const from = r.runningSince && Math.max(r.runningSince.getTime(), last?.getTime() ?? 0);
        const seconds = from === undefined ? 0 : Math.max(0, (end.getTime() - from) / 1000);
        let cpu = 0;
        let tx = 0;
        let memory = 0;
        for (const p of r.pods) {
          const prev = (await c.query<{ cpu_ns: string; tx_bytes: string }>('SELECT cpu_ns, tx_bytes FROM usage_counters WHERE pod_uid = $1', [p.uid])).rows[0];
          // A counter that went down was reset: everything it shows is new.
          const delta = (now: number, before: number): number => (now >= before ? now - before : now);
          cpu += delta(p.cpuNs, Number(prev?.cpu_ns ?? 0)) / 1e9;
          tx += delta(p.txBytes, Number(prev?.tx_bytes ?? 0));
          memory += p.memoryBytes * seconds;
          await c.query(
            `INSERT INTO usage_counters (pod_uid, rental_id, cpu_ns, tx_bytes) VALUES ($1, $2, $3, $4)
             ON CONFLICT (pod_uid) DO UPDATE SET cpu_ns = $3, tx_bytes = $4, updated_at = now()`,
            [p.uid, r.rentalId, Math.round(p.cpuNs), Math.round(p.txBytes)],
          );
        }
        await c.query(
          `INSERT INTO usage_samples (rental_id, owner_sub, period_end, seconds_running, cpu_seconds, memory_byte_seconds, storage_bytes, egress_bytes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [r.rentalId, r.ownerSub, end, seconds, cpu, memory, r.storageBytes, Math.round(tx)],
        );
      }
    });
  }

  /** Totals per rental strictly after `since`. `until` is the cursor for the next call. */
  usageSince(since: Date): Promise<{ until: Date; items: UsageRow[] }> {
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [USAGE_LOCK]);
      const until = (await c.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
      const { rows } = await c.query<Record<keyof UsageRow, string>>(
        `SELECT rental_id, owner_sub, sum(seconds_running) AS seconds_running, sum(cpu_seconds) AS cpu_seconds, sum(memory_byte_seconds) AS memory_byte_seconds,
                (array_agg(storage_bytes ORDER BY period_end DESC))[1] AS storage_bytes, sum(egress_bytes) AS egress_bytes
         FROM usage_samples WHERE period_end > $1 GROUP BY rental_id, owner_sub ORDER BY rental_id`,
        [since],
      );
      const items = rows.map((r) => ({
        rental_id: r.rental_id, owner_sub: r.owner_sub, seconds_running: Math.round(Number(r.seconds_running)), cpu_seconds: Number(r.cpu_seconds),
        memory_byte_seconds: Math.round(Number(r.memory_byte_seconds)), storage_bytes: Number(r.storage_bytes), egress_bytes: Number(r.egress_bytes),
      }));
      return { until, items };
    });
  }

  /** CPU seconds and running seconds per rental in the last hours, for abuse detection. */
  async recentCpu(hours: number): Promise<Map<string, { cpu: number; seconds: number }>> {
    const { rows } = await this.pool.query<{ rental_id: string; cpu: number; seconds: number }>(
      `SELECT rental_id, sum(cpu_seconds) AS cpu, sum(seconds_running) AS seconds FROM usage_samples WHERE period_end > now() - make_interval(hours => $1) GROUP BY rental_id`, [Math.ceil(hours)]);
    return new Map(rows.map((r) => [r.rental_id, { cpu: Number(r.cpu), seconds: Number(r.seconds) }]));
  }

  // --- housekeeping

  async purge(o: { outboxDays: number; usageDays: number }): Promise<void> {
    await this.pool.query('DELETE FROM outbox WHERE sent_at < now() - make_interval(days => $1)', [Math.ceil(o.outboxDays)]);
    await this.pool.query('DELETE FROM usage_samples WHERE period_end < now() - make_interval(days => $1)', [Math.ceil(o.usageDays)]);
    await this.pool.query(`DELETE FROM usage_counters WHERE updated_at < now() - interval '7 days'`);
    // Of a live rental the newest build stays, and the newest that succeeded: they say what is deployed.
    await this.pool.query(
      `DELETE FROM builds b WHERE finished_at < now() - interval '90 days'
       AND (EXISTS (SELECT 1 FROM tombstones t WHERE t.rental_id = b.rental_id) OR (EXISTS (SELECT 1 FROM builds n WHERE n.rental_id = b.rental_id AND n.created_at > b.created_at)
         AND (b.state <> 'succeeded' OR EXISTS (SELECT 1 FROM builds n WHERE n.rental_id = b.rental_id AND n.state = 'succeeded' AND n.created_at > b.created_at))))`);
    await this.pool.query(`UPDATE builds SET log = NULL, updated_at = now() WHERE log IS NOT NULL AND finished_at < now() - interval '30 days'`);
  }
}
