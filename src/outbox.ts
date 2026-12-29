import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { Pool } from 'pg';

/** Publishes one message and resolves only after the broker confirmed it. */
export type Publish = (routingKey: string, body: Buffer, messageId: string) => Promise<void>;

/**
 * One relay pass: lock a batch of unsent rows (SKIP LOCKED, so several relays can run side by side), publish them in order, and mark
 * a row sent only after its confirm. A failure stops the pass; the rest is retried next time (at-least-once).
 */
export async function relayOnce(pool: Pool, publish: Publish, batch = 100): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query<{ n: string; id: string; type: string; payload: unknown }>(
      'SELECT n, id, type, payload FROM outbox WHERE sent_at IS NULL ORDER BY n LIMIT $1 FOR UPDATE SKIP LOCKED', [batch]);
    const done: string[] = [];
    try {
      for (const row of rows) {
        await publish(row.type, Buffer.from(JSON.stringify(row.payload)), row.id);
        done.push(row.n);
      }
    } finally {
      if (done.length) await c.query('UPDATE outbox SET sent_at = now() WHERE n = ANY($1::bigint[])', [done]);
      await c.query('COMMIT');
    }
    return done.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function outboxStats(pool: Pool): Promise<{ pending: number; oldestAgeSeconds: number }> {
  const { rows } = await pool.query<{ pending: string; age: string | null }>(
    'SELECT count(*) AS pending, EXTRACT(EPOCH FROM now() - min(created_at)) AS age FROM outbox WHERE sent_at IS NULL');
  return { pending: Number(rows[0]!.pending), oldestAgeSeconds: Number(rows[0]!.age ?? 0) };
}

const EXCHANGE = process.env.AMQP_EXCHANGE ?? 'crisper.events';

/** Publisher with confirms and persistent messages. Reconnects lazily: a failed publish throws, the relay retries. */
export class AmqpPublisher {
  private conn: ChannelModel | undefined;
  private ch: ConfirmChannel | undefined;
  constructor(private readonly url: string) {}

  publish: Publish = async (routingKey, body, messageId) => {
    try {
      const ch = await this.channel();
      await new Promise<void>((resolve, reject) => {
        // The broker closes the channel instead of answering when it refuses a message.
        const lost = (): void => { clearTimeout(timer); reject(new Error('the broker closed the channel')); };
        const timer = setTimeout(() => reject(new Error('the broker did not confirm in time')), 15_000);
        ch.once('close', lost);
        ch.publish(EXCHANGE, routingKey, body, { persistent: true, contentType: 'application/json', messageId }, (err) => {
          clearTimeout(timer);
          ch.off('close', lost);
          if (err) reject(err as Error);
          else resolve();
        });
      });
    } catch (e) {
      await this.close();
      throw e;
    }
  };

  /** Connects if needed and checks the exchange. Called before every pass, so that a missing broker or exchange shows in the log at once, not at the first event. */
  async ready(): Promise<void> {
    try {
      await this.channel();
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  private async channel(): Promise<ConfirmChannel> {
    if (this.ch) return this.ch;
    this.conn = await amqp.connect(this.url, { timeout: 10_000 });
    this.conn.on('error', () => void this.close());
    this.conn.on('close', () => void this.close());
    const ch = await this.conn.createConfirmChannel();
    ch.on('error', () => undefined);
    // Only checks: whoever runs the broker creates the exchange; this user may create nothing.
    await ch.checkExchange(EXCHANGE);
    this.ch = ch;
    return this.ch;
  }

  async close(): Promise<void> {
    const conn = this.conn;
    this.conn = undefined;
    this.ch = undefined;
    await conn?.close().catch(() => undefined);
  }
}
