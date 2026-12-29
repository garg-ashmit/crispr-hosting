import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { StudentDbSettings } from './config.js';
import type { AppEnv } from './model.js';

/** Safe as an SQL identifier: the rental id is a checked uuid. */
const nameOf = (rentalId: string): string => `r_${rentalId.replaceAll('-', '')}`;

/**
 * One database and one login role per rental on the student PostgreSQL server (never the core's).
 * PostgreSQL has no size limit per database, so enforceSize() runs regularly: over the plan the database becomes read-only for new
 * sessions (the student can still switch that off to delete data), over twice the plan logins stop.
 */
export class StudentDb {
  private pool: pg.Pool;

  constructor(private s: StudentDbSettings, onError: (e: Error) => void = () => undefined) {
    this.pool = new pg.Pool({ connectionString: s.adminUrl, max: 3 });
    this.pool.on('error', onError);
  }

  close(): Promise<void> {
    return this.pool.end();
  }

  /** Creates what is missing and sets a new password. Returns the variables for the app. */
  async provision(rentalId: string): Promise<AppEnv> {
    const name = nameOf(rentalId);
    const password = randomBytes(24).toString('hex');
    const role = (await this.pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount;
    await this.pool.query(`${role ? 'ALTER' : 'CREATE'} ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10 PASSWORD '${password}'`);
    await this.pool.query(`ALTER ROLE ${name} SET statement_timeout = '60s'`);
    await this.pool.query(`ALTER ROLE ${name} SET idle_in_transaction_session_timeout = '60s'`);
    await this.pool.query(`ALTER ROLE ${name} SET temp_file_limit = '256MB'`);
    if (!(await this.pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await this.pool.query(`CREATE DATABASE ${name} OWNER ${name}`);
    // By default every role may connect to every database.
    await this.pool.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await this.pool.query('REVOKE ALL ON DATABASE postgres, template1 FROM PUBLIC');
    const { host, port } = this.s;
    return { DATABASE_URL: `postgres://${name}:${password}@${host}:${port}/${name}`, PGHOST: host, PGPORT: String(port), PGDATABASE: name, PGUSER: name, PGPASSWORD: password };
  }

  async drop(rentalId: string): Promise<void> {
    const name = nameOf(rentalId);
    await this.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await this.pool.query(`DROP ROLE IF EXISTS ${name}`);
  }

  async enforceSize(rentalId: string, limitMib: number): Promise<'ok' | 'read_only' | 'blocked'> {
    const name = nameOf(rentalId);
    const { rows } = await this.pool.query<{ size: string; login: boolean; settings: string[] | null }>(
      `SELECT pg_database_size(d.datname) AS size, r.rolcanlogin AS login,
              (SELECT setconfig FROM pg_db_role_setting WHERE setdatabase = d.oid AND setrole = 0) AS settings
       FROM pg_database d JOIN pg_roles r ON r.rolname = d.datname WHERE d.datname = $1`,
      [name],
    );
    if (!rows[0]) return 'ok';
    // An empty database already takes about 8 MiB.
    const used = Number(rows[0].size) / 1024 / 1024 - 8;
    const state = used > limitMib * 2 ? 'blocked' : used > limitMib ? 'read_only' : 'ok';
    const readOnly = rows[0].settings?.includes('default_transaction_read_only=on') ?? false;
    if (readOnly === (state !== 'ok') && rows[0].login === (state !== 'blocked')) return state;
    await this.pool.query(`ALTER DATABASE ${name} SET default_transaction_read_only = ${state === 'ok' ? 'off' : 'on'}`);
    await this.pool.query(`ALTER ROLE ${name} ${state === 'blocked' ? 'NOLOGIN' : 'LOGIN'}`);
    // Open sessions keep the old settings: make them reconnect.
    await this.pool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [name]);
    return state;
  }

  /** Lets an export dump a blocked database. The next enforceSize() blocks it again. */
  async allowLogin(rentalId: string): Promise<void> {
    await this.pool.query(`ALTER ROLE ${nameOf(rentalId)} LOGIN`);
  }
}
