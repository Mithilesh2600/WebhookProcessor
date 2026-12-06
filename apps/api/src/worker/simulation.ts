import type { WebhookPayload } from './types';

type Simulation =
  | { kind: 'ok' }
  | { kind: 'always_fail' }
  | { kind: 'fail_then_succeed'; failures: number }
  | { kind: 'slow'; seconds: number };

function readSimulation(data: Record<string, unknown>): Simulation {
  const value = data.simulate;
  if (value === undefined || value === 'ok') return { kind: 'ok' };
  if (value === 'always_fail') return { kind: 'always_fail' };
  if (typeof value !== 'string') {
    throw new Error('simulate must be a string when provided');
  }

  const failMatch = /^fail_then_succeed:(\d+)$/.exec(value);
  if (failMatch) {
    const failures = Number(failMatch[1]);
    if (!Number.isSafeInteger(failures)) {
      throw new Error('fail_then_succeed count must be a safe integer');
    }
    return { kind: 'fail_then_succeed', failures };
  }

  const slowMatch = /^slow:(\d+)$/.exec(value);
  if (slowMatch) {
    const seconds = Number(slowMatch[1]);
    if (!Number.isSafeInteger(seconds)) {
      throw new Error('slow duration must be a safe integer number of seconds');
    }
    return { kind: 'slow', seconds };
  }

  throw new Error(
    'Unsupported simulate value. Use ok, fail_then_succeed:N, always_fail, or slow:N',
  );
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Processing lease was lost'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Processing lease was lost'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runSimulation(
  payload: WebhookPayload,
  attemptNo: number,
  signal: AbortSignal,
): Promise<void> {
  const simulation = readSimulation(payload.data);
  if (simulation.kind === 'always_fail') {
    throw new Error('Simulated failure: always_fail');
  }
  if (
    simulation.kind === 'fail_then_succeed' &&
    attemptNo <= simulation.failures
  ) {
    throw new Error(
      `Simulated failure on attempt ${attemptNo}; configured to fail the first ${simulation.failures} attempts`,
    );
  }
  if (simulation.kind === 'slow') {
    // Chunk long waits so timers stay in Node's supported range while lease
    // heartbeats continue to renew the event's ownership.
    let remainingSeconds = simulation.seconds;
    while (remainingSeconds > 0) {
      const chunkSeconds = Math.min(15, remainingSeconds);
      await wait(chunkSeconds * 1_000, signal);
      remainingSeconds -= chunkSeconds;
    }
  }
}

export function orderIdFor(payload: WebhookPayload): string {
  const candidate = payload.data.orderId;
  return typeof candidate === 'string' && candidate.trim().length > 0
    ? candidate.trim()
    : payload.eventId;
}
