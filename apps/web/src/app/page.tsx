'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

type EventStatus = 'pending' | 'processing' | 'succeeded' | 'failed';

interface WebhookEvent {
  eventId: string;
  type: string;
  payload: { data?: Record<string, unknown>; [key: string]: unknown };
  status: EventStatus;
  receivedAt: string;
  updatedAt: string;
  attemptCount: number;
  budgetAttempts: number;
  maxAttempts: number;
  workerId: string | null;
  leaseUntil: string | null;
  lastError: string | null;
}

interface EventAttempt {
  attemptNo: number;
  budgetAttempt: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: 'running' | 'succeeded' | 'retrying' | 'failed';
  error: string | null;
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

function statusLabel(status: EventStatus): string {
  return status === 'succeeded' ? 'Succeeded' : status[0].toUpperCase() + status.slice(1);
}

export default function OperationsPage() {
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<EventAttempt[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = useMemo(
    () => events.find((event) => event.eventId === selectedId) ?? null,
    [events, selectedId],
  );

  const refreshEvents = useCallback(async () => {
    try {
      const response = await fetch('/api/events?limit=100', { cache: 'no-store' });
      if (!response.ok) throw new Error(`Events request failed (${response.status})`);
      const rows = (await response.json()) as WebhookEvent[];
      setEvents(rows);
      setError(null);
      setSelectedId((current) => current ?? rows[0]?.eventId ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load events');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshEvents();
    const timer = window.setInterval(() => void refreshEvents(), 2_000);
    return () => window.clearInterval(timer);
  }, [refreshEvents]);

  useEffect(() => {
    if (!selectedId) {
      setAttempts([]);
      return;
    }
    let active = true;
    const loadAttempts = async (): Promise<void> => {
      try {
        const response = await fetch(
          `/api/events/${encodeURIComponent(selectedId)}/attempts`,
          { cache: 'no-store' },
        );
        if (!response.ok) throw new Error(`History request failed (${response.status})`);
        const rows = (await response.json()) as EventAttempt[];
        if (active) setAttempts(rows);
      } catch (cause) {
        if (active) {
          setError(cause instanceof Error ? cause.message : 'Could not load history');
        }
      }
    };
    void loadAttempts();
    const timer = window.setInterval(() => void loadAttempts(), 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [selectedId]);

  async function retrySelected(): Promise<void> {
    if (!selected) return;
    setBusy(true);
    try {
      const response = await fetch(
        `/api/events/${encodeURIComponent(selected.eventId)}/retry`,
        { method: 'POST' },
      );
      if (!response.ok) {
        const body = (await response.json()) as { message?: string };
        throw new Error(body.message ?? `Retry request failed (${response.status})`);
      }
      await refreshEvents();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not retry event');
    } finally {
      setBusy(false);
    }
  }

  const counts = useMemo(
    () => ({
      received: events.length,
      active: events.filter((event) => event.status === 'pending' || event.status === 'processing').length,
      succeeded: events.filter((event) => event.status === 'succeeded').length,
      failed: events.filter((event) => event.status === 'failed').length,
    }),
    [events],
  );

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-mark">S</div>
        <div>
          <p className="eyebrow">SURPLUSS / OPERATIONS</p>
          <h1>Webhook processor</h1>
        </div>
        <div className="live-indicator"><span /> Live updates · 2 sec</div>
      </header>

      <section className="intro">
        <div>
          <p className="eyebrow">EVENT QUEUE</p>
          <h2>Processing activity</h2>
          <p className="subtle">Inspect deliveries, worker attempts, and the latest failure details.</p>
        </div>
        <div className="updated">Auto-refreshing</div>
      </section>

      {error && <div className="notice" role="status">{error}</div>}

      <section className="metrics" aria-label="Event counts">
        <Metric label="Received" value={counts.received} detail="Latest 100 events" />
        <Metric label="In progress" value={counts.active} detail="Pending or processing" />
        <Metric label="Succeeded" value={counts.succeeded} detail="Business rows committed" />
        <Metric label="Failed" value={counts.failed} detail="Manual retry available" />
      </section>

      <div className="content-grid">
        <section className="panel queue-panel">
          <div className="panel-heading">
            <div><p className="eyebrow">INBOX</p><h3>Received events</h3></div>
            <span className="count-pill">{events.length}</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Event</th><th>State</th><th>Attempts</th><th>Received</th></tr></thead>
              <tbody>
                {events.map((event) => (
                  <tr
                    key={event.eventId}
                    className={event.eventId === selectedId ? 'selected' : ''}
                    onClick={() => setSelectedId(event.eventId)}
                    tabIndex={0}
                    onKeyDown={(key) => {
                      if (key.key === 'Enter' || key.key === ' ') setSelectedId(event.eventId);
                    }}
                  >
                    <td><strong>{event.type}</strong><span className="row-id">{event.eventId}</span></td>
                    <td><StatusBadge status={event.status} /></td>
                    <td><span className="attempt-count">{event.attemptCount}</span><span className="row-id">budget {event.budgetAttempts}/{event.maxAttempts}</span></td>
                    <td className="date-cell">{formatDate(event.receivedAt)}</td>
                  </tr>
                ))}
                {!loading && events.length === 0 && (
                  <tr><td colSpan={4} className="empty">No webhooks received yet. Send a sample event to get started.</td></tr>
                )}
                {loading && events.length === 0 && (
                  <tr><td colSpan={4} className="empty">Connecting to the event store…</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel detail-panel">
          {selected ? (
            <>
              <div className="panel-heading detail-heading">
                <div><p className="eyebrow">EVENT DETAILS</p><h3>{selected.type}</h3></div>
                <StatusBadge status={selected.status} />
              </div>
              <div className="detail-id">{selected.eventId}</div>
              <div className="detail-grid">
                <Detail label="Received" value={formatDate(selected.receivedAt)} />
                <Detail label="Last updated" value={formatDate(selected.updatedAt)} />
                <Detail label="Worker" value={selected.workerId ?? '—'} />
                <Detail label="Lease until" value={formatDate(selected.leaseUntil)} />
              </div>
              {selected.lastError && (
                <div className="error-box"><span>Last error</span><p>{selected.lastError}</p></div>
              )}
              {selected.status === 'failed' && (
                <button className="retry-button" onClick={() => void retrySelected()} disabled={busy}>
                  {busy ? 'Queueing retry…' : 'Retry with a fresh budget'}
                </button>
              )}
              <div className="section-title"><h4>Attempt history</h4><span>{attempts.length} total</span></div>
              <div className="history-list">
                {attempts.map((attempt) => (
                  <article className="attempt-card" key={attempt.attemptNo}>
                    <div className="attempt-topline">
                      <strong>Attempt {attempt.attemptNo}</strong>
                      <span className={`result result-${attempt.result}`}>{attempt.result}</span>
                    </div>
                    <div className="attempt-meta">{attempt.workerId} · budget {attempt.budgetAttempt} · {formatDate(attempt.startedAt)}</div>
                    {attempt.error && <p className="attempt-error">{attempt.error}</p>}
                  </article>
                ))}
                {attempts.length === 0 && <p className="empty history-empty">No attempts recorded.</p>}
              </div>
              <div className="section-title payload-title"><h4>Original payload</h4></div>
              <pre className="payload">{JSON.stringify(selected.payload, null, 2)}</pre>
            </>
          ) : (
            <div className="no-selection"><div className="empty-icon">↗</div><h3>Select an event</h3><p>Choose a row to view its processing history.</p></div>
          )}
        </section>
      </div>
      <footer>PostgreSQL-backed queue <span>·</span> Duplicate-safe processing <span>·</span> Two workers</footer>
    </main>
  );
}

function Metric({ label, value, detail }: { label: string; value: number; detail: string }) {
  return <article className="metric"><span>{label}</span><strong>{value}</strong><small>{detail}</small></article>;
}

function Detail({ label, value }: { label: string; value: string }) {
  return <div className="detail-item"><span>{label}</span><strong>{value}</strong></div>;
}

function StatusBadge({ status }: { status: EventStatus }) {
  return <span className={`status-badge status-${status}`}><i />{statusLabel(status)}</span>;
}
