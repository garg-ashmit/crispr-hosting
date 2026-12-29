import { execFileSync } from 'node:child_process';
import amqp, { type Channel, type ChannelModel } from 'amqplib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AmqpPublisher } from '../../src/outbox.js';

/** Our sender against the real broker version, with exactly the rights it has on the server (dev/test-mq.sh). */
const HOST = process.env.TEST_AMQP_HOST ?? '127.0.0.1:54339';
const EXCHANGE = 'crisper.events';
let admin: ChannelModel;
let ch: Channel;
const mine = new AmqpPublisher(`amqp://hosting:test@${HOST}`);
const send = (key = 'rental.state_changed') => mine.publish(key, Buffer.from('{"a":1}'), 'message-1');

async function platform(): Promise<string> {
  await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
  execFileSync('dev/test-mq.sh', ['topic']);
  const { queue } = await ch.assertQueue('', { exclusive: true });
  await ch.bindQueue(queue, EXCHANGE, '#');
  return queue;
}
beforeAll(async () => {
  admin = await amqp.connect(`amqp://admin:test@${HOST}`);
  ch = await admin.createChannel();
  await ch.deleteExchange(EXCHANGE);
});
afterAll(async () => { await mine.close(); await admin.close(); });

it('waits while the exchange is missing, creates nothing, and sends when the platform made it', async () => {
  await expect(mine.ready()).rejects.toThrow(/NOT.FOUND/i);
  await expect(send()).rejects.toThrow(/NOT.FOUND/i);
  const queue = await platform();
  await mine.ready();
  await send();
  const got = await ch.get(queue, { noAck: true });
  expect(got && { key: got.fields.routingKey, id: got.properties.messageId, mode: got.properties.deliveryMode }).toEqual({ key: 'rental.state_changed', id: 'message-1', mode: 2 });
});

it('reports a refused event as not sent and goes on with the next one', async () => {
  const queue = await platform();
  await expect(send('token.earned')).rejects.toThrow();
  await send();
  expect((await ch.checkQueue(queue)).messageCount).toBe(1);
});

it('notices by itself that the exchange is gone and comes back', async () => {
  await platform();
  await mine.ready();
  await ch.deleteExchange(EXCHANGE);
  await expect(send()).rejects.toThrow();
  await expect(mine.ready()).rejects.toThrow(/NOT.FOUND/i);
  await platform();
  await send();
});
