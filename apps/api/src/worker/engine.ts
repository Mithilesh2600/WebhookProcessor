import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { positiveInteger } from '../config';
import { orderIdFor, runSimulation } from './simulation';
import type { ClaimedEvent, WebhookPayload } from './types';

const ADVISORY_LOCK_SALT = '9176';

interface EventRow {
  event_id: string;
  payload: WebhookPayload;
  status: 'pending' | 'processing';
  attempt_count: number;
  budget_attempts: number;
  max_attempts: number;
}

export async function claimEvent(
  client: Client,
  eventId: string,
  workerId: string,
  leaseDurationMs: number,
): Promise<ClaimedEvent | null> {
  const lock = await client.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_lock(hashtextextended($1, $2::bigint)) AS locked`,
    [eventId, ADVISORY_LOCK_SALT],
  );
  if (!lock.rows[0]?.locked) return null;

  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    const selected = await client.query<EventRow>(
      `SELECT event_id, payload, status, attempt_count, budget_attempts, max_attempts
       FROM webhook_events
       WHERE event_id = $1
         AND ((status = 'pending' AND available_at <= clock_timestamp())
           OR (status = 'processing' AND lease_until <= clock_timestamp()))
       FOR UPDATE`,
      [eventId],
    );
    const row = selected.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return null;
    }

    if (row.status === 'processing') {
      const expiredError = 'Worker lease expired before the attempt completed';
      const exhausted = row.budget_attempts >= row.max_attempts;
      await client.query(
        `UPDATE event_attempts
         SET finished_at = COALESCE(finished_at, clock_timestamp()),
             result = $3,
             error = COALESCE(error, $4)
         WHERE event_id = $1 AND attempt_no = $2 AND result = 'running'`,
        [row.event_id, row.attempt_count, exhausted ? 'failed' : 'retrying', expiredError],
      );
      if (exhausted) {
        await client.query(
          `UPDATE webhook_events
           SET status = 'failed',
               current_worker_id = NULL,
               lease_until = NULL,
               lease_token = NULL,
               last_error = $2,
               updated_at = clock_timestamp()
           WHERE event_id = $1`,
          [row.event_id, expiredError],
        );
        await client.query('COMMIT');
        inTransaction = false;
        return null;
      }
    }

    const leaseToken = randomUUID();
    const updated = await client.query<{
      attempt_count: number;
      budget_attempts: number;
      max_attempts: number;
    }>(
      `UPDATE webhook_events
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           budget_attempts = budget_attempts + 1,
           current_worker_id = $2,
           lease_until = clock_timestamp() + ($3::bigint * interval '1 millisecond'),
           lease_token = $4::uuid,
           updated_at = clock_timestamp()
       WHERE event_id = $1
       RETURNING attempt_count, budget_attempts, max_attempts`,
      [row.event_id, workerId, leaseDurationMs, leaseToken],
    );
    const current = updated.rows[0];
    await client.query(
      `INSERT INTO event_attempts
         (event_id, attempt_no, budget_attempt, worker_id)
       VALUES ($1, $2, $3, $4)`,
      [row.event_id, current.attempt_count, current.budget_attempts, workerId],
    );
    await client.query('COMMIT');
    inTransaction = false;
    return {
      eventId: row.event_id,
      payload: row.payload,
      attemptNo: current.attempt_count,
      budgetAttempt: current.budget_attempts,
      maxAttempts: current.max_attempts,
      leaseToken,
      workerId,
    };
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function beginOwnedTransaction(
  client: Client,
  claim: ClaimedEvent,
): Promise<boolean> {
  await client.query('BEGIN');
  const result = await client.query<{ status: string; lease_token: string | null }>(
    `SELECT status, lease_token
     FROM webhook_events
     WHERE event_id = $1
     FOR UPDATE`,
    [claim.eventId],
  );
  const row = result.rows[0];
  if (
    !row ||
    row.status !== 'processing' ||
    row.lease_token !== claim.leaseToken
  ) {
    await client.query('ROLLBACK');
    return false;
  }
  return true;
}

export async function finalizeSuccess(
  client: Client,
  claim: ClaimedEvent,
): Promise<boolean> {
  let inTransaction = false;
  try {
    if (!(await beginOwnedTransaction(client, claim))) return false;
    inTransaction = true;
    await client.query(
      `INSERT INTO processed_orders (order_id, event_id)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING`,
      [orderIdFor(claim.payload), claim.eventId],
    );
    await client.query(
      `UPDATE event_attempts
       SET finished_at = clock_timestamp(), result = 'succeeded', error = NULL
       WHERE event_id = $1 AND attempt_no = $2`,
      [claim.eventId, claim.attemptNo],
    );
    await client.query(
      `UPDATE webhook_events
       SET status = 'succeeded',
           current_worker_id = NULL,
           lease_until = NULL,
           lease_token = NULL,
           last_error = NULL,
           updated_at = clock_timestamp()
       WHERE event_id = $1`,
      [claim.eventId],
    );
    await client.query('COMMIT');
    inTransaction = false;
    return true;
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function finalizeFailure(
  client: Client,
  claim: ClaimedEvent,
  failure: unknown,
  delayMs = retryDelayMs(claim.budgetAttempt),
): Promise<boolean> {
  let inTransaction = false;
  try {
    if (!(await beginOwnedTransaction(client, claim))) return false;
    inTransaction = true;
    const errorText =
      (failure instanceof Error ? failure.message : String(failure)).slice(0, 4_000);
    const permanentlyFailed = claim.budgetAttempt >= claim.maxAttempts;
    await client.query(
      `UPDATE event_attempts
       SET finished_at = clock_timestamp(), result = $3, error = $4
       WHERE event_id = $1 AND attempt_no = $2`,
      [
        claim.eventId,
        claim.attemptNo,
        permanentlyFailed ? 'failed' : 'retrying',
        errorText,
      ],
    );
    await client.query(
      `UPDATE webhook_events
       SET status = $2,
           available_at = CASE WHEN $2 = 'pending'
             THEN clock_timestamp() + ($3::bigint * interval '1 millisecond')
             ELSE available_at END,
           current_worker_id = NULL,
           lease_until = NULL,
           lease_token = NULL,
           last_error = $4,
           updated_at = clock_timestamp()
       WHERE event_id = $1`,
      [claim.eventId, permanentlyFailed ? 'failed' : 'pending', delayMs, errorText],
    );
    await client.query('COMMIT');
    inTransaction = false;
    return true;
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

function retryDelayMs(budgetAttempt: number): number {
  const ceiling = 30_000;
  const base = Math.min(ceiling, 1_000 * 2 ** Math.min(budgetAttempt - 1, 10));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

async function renewLease(
  client: Client,
  claim: ClaimedEvent,
  leaseDurationMs: number,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE webhook_events
     SET lease_until = clock_timestamp() + ($3::bigint * interval '1 millisecond'),
         updated_at = clock_timestamp()
     WHERE event_id = $1 AND lease_token = $2::uuid AND status = 'processing'
     RETURNING event_id`,
    [claim.eventId, claim.leaseToken, leaseDurationMs],
  );
  return result.rowCount === 1;
}

async function processClaim(
  client: Client,
  claim: ClaimedEvent,
  leaseDurationMs: number,
): Promise<void> {
  const controller = new AbortController();
  const onClientError = (error: Error): void => controller.abort(error);
  client.on('error', onClientError);
  const heartbeatEveryMs = Math.max(250, Math.floor(leaseDurationMs / 3));
  let heartbeatInFlight: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight || controller.signal.aborted) return;
    heartbeatInFlight = renewLease(client, claim, leaseDurationMs)
      .then((owned) => {
        if (!owned) throw new Error('Worker no longer owns the event lease');
      })
      .catch((error: unknown) => {
        controller.abort(
          error instanceof Error ? error : new Error(String(error)),
        );
      })
      .finally(() => {
        heartbeatInFlight = undefined;
      });
  }, heartbeatEveryMs);
  heartbeat.unref();

  try {
    let failure: unknown;
    try {
      await runSimulation(claim.payload, claim.attemptNo, controller.signal);
    } catch (error) {
      failure = error;
    }
    clearInterval(heartbeat);
    if (heartbeatInFlight) await heartbeatInFlight;
    if (controller.signal.aborted) {
      console.warn(
        `[${claim.workerId}] stopping ${claim.eventId}; its lease is no longer owned`,
      );
      return;
    }
    if (failure !== undefined) {
      await finalizeFailure(client, claim, failure);
      console.warn(
        `[${claim.workerId}] attempt ${claim.attemptNo} failed for ${claim.eventId}: ${String(failure)}`,
      );
    } else {
      await finalizeSuccess(client, claim);
      console.log(
        `[${claim.workerId}] completed ${claim.eventId} on attempt ${claim.attemptNo}`,
      );
    }
  } finally {
    clearInterval(heartbeat);
    if (heartbeatInFlight) await heartbeatInFlight;
    client.off('error', onClientError);
  }
}

async function tryProcessCandidate(
  eventId: string,
  workerId: string,
  leaseDurationMs: number,
): Promise<boolean> {
  const client = new Client({
    connectionString:
      process.env.DATABASE_URL ??
      'postgres://webhooks:webhooks-local@localhost:5432/webhooks',
    connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  let claim: ClaimedEvent | null = null;
  try {
    claim = await claimEvent(client, eventId, workerId, leaseDurationMs);
    if (!claim) return false;
    console.log(
      `[${workerId}] claimed ${eventId}, attempt ${claim.attemptNo}/${claim.maxAttempts}`,
    );
    await processClaim(client, claim, leaseDurationMs);
    return true;
  } finally {
    if (claim) {
      await client
        .query(
          'SELECT pg_advisory_unlock(hashtextextended($1, $2::bigint))',
          [eventId, ADVISORY_LOCK_SALT],
        )
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

export async function startWorker(): Promise<void> {
  const workerId = process.env.WORKER_ID ?? `worker-${process.pid}`;
  const leaseDurationMs = positiveInteger('LEASE_DURATION_MS', 15_000);
  const pollIntervalMs = positiveInteger('POLL_INTERVAL_MS', 500);
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ??
      'postgres://webhooks:webhooks-local@localhost:5432/webhooks',
    max: 2,
    connectionTimeoutMillis: 5_000,
  });
  let stopping = false;
  process.once('SIGTERM', () => {
    stopping = true;
  });
  process.once('SIGINT', () => {
    stopping = true;
  });
  console.log(
    `[${workerId}] polling for events; lease=${leaseDurationMs}ms`,
  );

  while (!stopping) {
    try {
      const candidates = await pool.query<{ event_id: string }>(
        `SELECT event_id
         FROM webhook_events
         WHERE (status = 'pending' AND available_at <= clock_timestamp())
            OR (status = 'processing' AND lease_until <= clock_timestamp())
         ORDER BY received_at
         LIMIT 25`,
      );
      let didWork = false;
      for (const candidate of candidates.rows) {
        if (stopping) break;
        if (
          await tryProcessCandidate(
            candidate.event_id,
            workerId,
            leaseDurationMs,
          )
        ) {
          didWork = true;
          break;
        }
      }
      if (!didWork) await delay(pollIntervalMs);
    } catch (error) {
      console.error(`[${workerId}] worker loop error`, error);
      await delay(pollIntervalMs);
    }
  }
  await pool.end();
  console.log(`[${workerId}] stopped`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
