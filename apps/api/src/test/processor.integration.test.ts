import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const apiBaseUrl = process.env.API_BASE_URL ?? 'http://127.0.0.1:3000/api';

interface EventRow {
  status: string;
  attempt_count: number;
  budget_attempts: number;
  max_attempts: number;
  payload: { data: Record<string, unknown> };
}

async function waitFor<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  description: string,
  timeoutMs = 45_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let latest: T;
  do {
    latest = await read();
    if (ready(latest)) return latest;
    await new Promise((resolve) => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function postWebhook(
  eventId: string,
  data: Record<string, unknown>,
  type = 'order.created',
): Promise<Response> {
  return fetch(`${apiBaseUrl}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventId, type, data }),
  });
}

test(
  'webhook processing integration',
  { skip: !databaseUrl && 'Start the Compose stack to run PostgreSQL integration tests' },
  async (suite) => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      await suite.test(
        'simultaneous duplicate deliveries keep the first payload and one business row',
        async () => {
          const eventId = `test-duplicate-${randomUUID()}`;
          try {
            const first = await postWebhook(eventId, {
              orderId: 'ORD-FIRST',
              simulate: 'ok',
            });
            assert.equal(first.status, 202);

            const duplicates = await Promise.all(
              Array.from({ length: 20 }, () =>
                postWebhook(eventId, {
                  orderId: 'ORD-LATER',
                  simulate: 'always_fail',
                }),
              ),
            );
            assert.ok(duplicates.every((response) => response.status === 202));

            const event = await waitFor(
              async () => {
                const result = await pool.query<EventRow>(
                  `SELECT status, attempt_count, budget_attempts, max_attempts, payload
                   FROM webhook_events WHERE event_id = $1`,
                  [eventId],
                );
                return result.rows[0];
              },
              (row) => row?.status === 'succeeded',
              'duplicate event completion',
            );
            const orders = await pool.query<{ order_id: string; count: string }>(
              `SELECT order_id, count(*) OVER ()::text AS count
               FROM processed_orders WHERE event_id = $1`,
              [eventId],
            );
            assert.equal(event.payload.data.orderId, 'ORD-FIRST');
            assert.equal(event.attempt_count, 1);
            assert.equal(orders.rowCount, 1);
            assert.equal(orders.rows[0].order_id, 'ORD-FIRST');
            assert.equal(orders.rows[0].count, '1');
          } finally {
            await pool.query('DELETE FROM webhook_events WHERE event_id = $1', [eventId]);
          }
        },
      );

      await suite.test('temporary failures retry and finish with one processed order', async () => {
        const eventId = `test-retry-${randomUUID()}`;
        try {
          const response = await postWebhook(eventId, {
            orderId: 'ORD-RETRY',
            simulate: 'fail_then_succeed:2',
          });
          assert.equal(response.status, 202);

          const event = await waitFor(
            async () => {
              const result = await pool.query<EventRow>(
                `SELECT status, attempt_count, budget_attempts, max_attempts, payload
                 FROM webhook_events WHERE event_id = $1`,
                [eventId],
              );
              return result.rows[0];
            },
            (row) => row?.status === 'succeeded' || row?.status === 'failed',
            'retry event completion',
          );
          const history = await pool.query<{ result: string }>(
            `SELECT result FROM event_attempts WHERE event_id = $1 ORDER BY attempt_no`,
            [eventId],
          );
          const order = await pool.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM processed_orders WHERE event_id = $1`,
            [eventId],
          );
          assert.equal(event.status, 'succeeded');
          assert.equal(event.attempt_count, 3);
          assert.deepEqual(history.rows.map((attempt) => attempt.result), [
            'retrying',
            'retrying',
            'succeeded',
          ]);
          assert.equal(order.rows[0].count, '1');
        } finally {
          await pool.query('DELETE FROM webhook_events WHERE event_id = $1', [eventId]);
        }
      });

      await suite.test('manual retry grants a fresh budget without resetting attempt numbers', async () => {
        const eventId = `test-manual-retry-${randomUUID()}`;
        const payload = {
          eventId,
          type: 'order.created',
          data: { orderId: 'ORD-MANUAL', simulate: 'always_fail' },
        };
        try {
          await pool.query(
            `INSERT INTO webhook_events (event_id, event_type, payload, max_attempts)
             VALUES ($1, $2, $3::jsonb, 2)`,
            [eventId, payload.type, JSON.stringify(payload)],
          );
          await waitFor(
            async () => {
              const result = await pool.query<{ status: string; attempt_count: number }>(
                'SELECT status, attempt_count FROM webhook_events WHERE event_id = $1',
                [eventId],
              );
              return result.rows[0];
            },
            (row) => row?.status === 'failed' && row.attempt_count === 2,
            'permanent failure',
          );

          const retry = await fetch(
            `${apiBaseUrl}/events/${encodeURIComponent(eventId)}/retry`,
            { method: 'POST' },
          );
          assert.equal(retry.status, 201);

          const event = await waitFor(
            async () => {
              const result = await pool.query<EventRow>(
                `SELECT status, attempt_count, budget_attempts, max_attempts, payload
                 FROM webhook_events WHERE event_id = $1`,
                [eventId],
              );
              return result.rows[0];
            },
            (row) => row?.status === 'failed' && row.attempt_count === 4,
            'manual retry to exhaust its fresh budget',
          );
          const history = await pool.query<{ attempt_no: number; budget_attempt: number }>(
            `SELECT attempt_no, budget_attempt FROM event_attempts
             WHERE event_id = $1 ORDER BY attempt_no`,
            [eventId],
          );
          assert.equal(event.max_attempts, 2);
          assert.deepEqual(history.rows, [
            { attempt_no: 1, budget_attempt: 1 },
            { attempt_no: 2, budget_attempt: 2 },
            { attempt_no: 3, budget_attempt: 1 },
            { attempt_no: 4, budget_attempt: 2 },
          ]);
        } finally {
          await pool.query('DELETE FROM webhook_events WHERE event_id = $1', [eventId]);
        }
      });
    } finally {
      await pool.end();
    }
  },
);
