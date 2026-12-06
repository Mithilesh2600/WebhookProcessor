import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

@Injectable()
export class EventsService {
  constructor(private readonly database: DatabaseService) {}

  async list(limitValue?: string): Promise<unknown[]> {
    const parsedLimit = Number(limitValue ?? 100);
    const limit = Number.isInteger(parsedLimit)
      ? Math.min(500, Math.max(1, parsedLimit))
      : 100;
    const result = await this.database.pool.query(
      `SELECT event_id AS "eventId",
              event_type AS type,
              payload,
              status,
              received_at AS "receivedAt",
              updated_at AS "updatedAt",
              attempt_count AS "attemptCount",
              budget_attempts AS "budgetAttempts",
              max_attempts AS "maxAttempts",
              current_worker_id AS "workerId",
              lease_until AS "leaseUntil",
              last_error AS "lastError"
       FROM webhook_events
       ORDER BY received_at DESC
       LIMIT $1`,
      [limit],
    );
    return result.rows;
  }

  async attempts(eventId: string): Promise<unknown[]> {
    const event = await this.database.pool.query(
      'SELECT 1 FROM webhook_events WHERE event_id = $1',
      [eventId],
    );
    if (event.rowCount === 0) throw new NotFoundException('Event not found');

    const result = await this.database.pool.query(
      `SELECT attempt_no AS "attemptNo",
              budget_attempt AS "budgetAttempt",
              worker_id AS "workerId",
              started_at AS "startedAt",
              finished_at AS "finishedAt",
              result,
              error
       FROM event_attempts
       WHERE event_id = $1
       ORDER BY attempt_no DESC`,
      [eventId],
    );
    return result.rows;
  }

  async retry(eventId: string): Promise<{ eventId: string; status: string }> {
    const updated = await this.database.pool.query(
      `UPDATE webhook_events
       SET status = 'pending',
           budget_attempts = 0,
           available_at = clock_timestamp(),
           current_worker_id = NULL,
           lease_until = NULL,
           lease_token = NULL,
           last_error = NULL,
           updated_at = clock_timestamp()
       WHERE event_id = $1 AND status = 'failed'
       RETURNING event_id AS "eventId", status`,
      [eventId],
    );
    if (updated.rowCount) return updated.rows[0];

    const existing = await this.database.pool.query(
      'SELECT status FROM webhook_events WHERE event_id = $1',
      [eventId],
    );
    if (existing.rowCount === 0) throw new NotFoundException('Event not found');
    throw new ConflictException(
      `Only permanently failed events can be retried (current state: ${existing.rows[0].status})`,
    );
  }
}
