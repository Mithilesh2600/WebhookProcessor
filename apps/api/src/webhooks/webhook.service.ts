import { BadRequestException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { maxAttempts } from '../config';
import { DatabaseService } from '../database/database.service';

const webhookSchema = z
  .object({
    eventId: z.string().trim().min(1).max(250),
    type: z.string().trim().min(1).max(250),
    data: z.record(z.string(), z.unknown()),
  })
  .passthrough();

@Injectable()
export class WebhookService {
  constructor(private readonly database: DatabaseService) {}

  async ingest(body: unknown): Promise<{ accepted: true; eventId: string }> {
    const parsed = webhookSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Invalid webhook payload',
        issues: parsed.error.issues,
      });
    }

    const payload = parsed.data;
    await this.database.pool.query(
      `INSERT INTO webhook_events (event_id, event_type, payload, max_attempts)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (event_id) DO NOTHING`,
      [payload.eventId, payload.type, JSON.stringify(payload), maxAttempts],
    );

    // The unique key preserves the first committed payload for this event id.
    return { accepted: true, eventId: payload.eventId };
  }
}
