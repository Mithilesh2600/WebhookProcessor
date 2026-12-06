import type { Client } from 'pg';

export interface WebhookPayload {
  eventId: string;
  type: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ClaimedEvent {
  eventId: string;
  payload: WebhookPayload;
  attemptNo: number;
  budgetAttempt: number;
  maxAttempts: number;
  leaseToken: string;
  workerId: string;
}

export interface ActiveClaim {
  client: Client;
  claim: ClaimedEvent;
}
