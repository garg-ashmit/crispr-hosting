import { type Counter, Gauge, type Registry as Metrics } from 'prom-client';
import { Idle, type VisitSource } from './activity.js';
import type { UsageSettings } from './config.js';
import type { Builds } from './builds.js';
import type { Exports } from './exports.js';
import type { Rentals } from './rentals.js';
import type { Restores } from './restores.js';
import type { Reading, Store } from './store.js';
import type { StudentDb } from './student-db.js';
import type { RentalRecord } from './template.js';
import type { Updates } from './updates.js';

interface Log {
  info(o: object, msg: string): void;
  warn(o: object, msg: string): void;
  error(o: object, msg: string): void;
}

export interface ControllerDeps {
  store: Store;
  rentals: Rentals;
  builds?: Builds | undefined;
  exports?: Exports | undefined;
  restores?: Restores | undefined;
  updates?: Updates | undefined;
  studentDb?: StudentDb | undefined;
  readUsage: (rentals: RentalRecord[]) => Promise<Reading[]>;
  usage: UsageSettings;
  /** Absent or minutes 0: apps never sleep. */
  idleSleep?: { minutes: number; visits: VisitSource } | undefined;
  outboxRetentionDays: number;
  log: Log;
  metrics?: Metrics;
  errors?: Counter<'part'>;
}

/** Background work: builds, exports, restores, state changes seen on the cluster, usage samples, abuse detection, clean-up. One replica at a time. */
export class Controller {
  private lastUsage = 0;
  private lastPurge = 0;
  private lastIdle = 0;
  private idle = new Idle();
  private suspects = new Set<string>();

  constructor(private d: ControllerDeps) {
    if (d.metrics) {
      const suspects = this.suspects;
      new Gauge({ name: 'rental_abuse_suspects', help: 'Rentals with a CPU pattern like crypto mining', registers: [d.metrics], collect() { this.set(suspects.size); } });
    }
  }

  private fail(part: string, err: unknown, extra: object = {}): void {
    this.d.errors?.inc({ part });
    this.d.log.error({ err, part, ...extra }, `controller: ${part} failed`);
  }

  /** One part failing never stops the others. */
  private async part(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.fail(name, e);
    }
  }

  tick(now = Date.now()): Promise<boolean> {
    const { d } = this;
    return d.store.asController(async () => {
      await this.part('builds', async () => d.builds?.step(d.rentals, (e, build_id) => this.fail('builds', e, { build_id })));
      await this.part('exports', async () => d.exports?.step((e, export_id) => this.fail('exports', e, { export_id })));
      await this.part('restores', async () => d.restores?.step(d.rentals, (e, rental_id) => this.fail('restores', e, { rental_id })));
      let all: RentalRecord[] = [];
      await this.part('list', async () => { all = await d.rentals.all(); });
      for (const r of all) await this.part('sync', () => d.rentals.sync(r));
      await this.part('updates', async () => d.updates?.step(all, d.rentals, now, (e, rental_id) => this.fail('updates', e, { rental_id })));
      const nap = d.idleSleep;
      if (nap?.minutes && now - this.lastIdle >= 30_000) {
        this.lastIdle = now;
        await this.part('sleep', async () => {
          for (const r of this.idle.idle(all, await nap.visits(), nap.minutes * 60_000, now)) {
            if (await d.rentals.sleep(r.rental_id)) d.log.info({ rental_id: r.rental_id, minutes: nap.minutes }, 'app put to sleep');
          }
        });
      }
      if (now - this.lastUsage >= d.usage.intervalSeconds * 1000) {
        this.lastUsage = now;
        let readings: Reading[] = [];
        await this.part('usage', async () => { readings = await d.readUsage(all); await d.store.addUsage(readings); });
        for (const x of readings) {
          const r = all.find((a) => a.rental_id === x.rentalId);
          if (r && x.usedBytes !== undefined) await this.part('sizes', () => d.rentals.noteSize(r, x.usedBytes!));
        }
        await this.part('abuse', () => this.detectAbuse(all));
        await this.part('databases', () => this.enforceDatabases(all));
      }
      if (now - this.lastPurge >= 3_600_000) {
        this.lastPurge = now;
        await this.part('old exports', async () => d.exports?.expire());
        await this.part('purge', () => d.store.purge({ outboxDays: d.outboxRetentionDays, usageDays: d.usage.retentionDays }));
      }
    });
  }

  /** Reports only. Suspending is a decision for the admins, through the core. */
  private async detectAbuse(all: RentalRecord[]): Promise<void> {
    const { abuseHours, abuseCpuShare } = this.d.usage;
    const recent = await this.d.store.recentCpu(abuseHours);
    const now = new Set<string>();
    for (const r of all) {
      const u = recent.get(r.rental_id);
      if (!u || u.seconds < abuseHours * 3600 * 0.9) continue;
      const share = u.cpu / (u.seconds * (r.plan.cpu_millicores / 1000));
      if (share < abuseCpuShare) continue;
      now.add(r.rental_id);
      if (!this.suspects.has(r.rental_id)) this.d.log.warn({ rental_id: r.rental_id, sub: r.owner_sub, cpu_share: Number(share.toFixed(2)), hours: abuseHours }, 'suspicious CPU use: near the limit for hours');
    }
    for (const id of this.suspects) if (!now.has(id)) this.suspects.delete(id);
    for (const id of now) this.suspects.add(id);
  }

  private async enforceDatabases(all: RentalRecord[]): Promise<void> {
    if (!this.d.studentDb) return;
    for (const r of all) {
      if (!r.has_database) continue;
      const state = await this.d.studentDb.enforceSize(r.rental_id, r.plan.extra?.database_mib ?? 0);
      if (state !== 'ok') this.d.log.warn({ rental_id: r.rental_id, sub: r.owner_sub, state }, 'student database is over its size');
    }
  }
}
