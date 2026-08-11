'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, rupees } from '@/lib/api';
import { HAPPY_PATH, STATE_LABEL, TERMINAL, type Order, type OrderState } from '@/lib/types';
import { Notice, StatePill } from '../../components';

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Poll while the order is in flight. Orders finish in a minute or two, and
  // the interval clears itself the moment a terminal state lands.
  useEffect(() => {
    let cancelled = false;

    async function tick() {
      try {
        const res = await api<Order>(`/orders/${id}`);
        if (cancelled) return;
        setOrder(res);
        if (TERMINAL.has(res.state)) clearInterval(timer);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the order');
      }
    }

    void tick();
    const timer = setInterval(tick, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [id]);

  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!order) return <p className="muted">Loading…</p>;

  const reached = new Set(order.events?.map((e) => e.to as OrderState) ?? []);
  reached.add(order.state);

  return (
    <>
      <div className="row" style={{ marginBottom: 6 }}>
        <h1 className="grow" style={{ margin: 0 }}>
          {order.cart?.restaurantName ?? order.request.restaurantHint ?? 'Order'}
        </h1>
        <StatePill state={order.state} />
      </div>
      <p className="sub mono">{order.id}</p>

      {order.state === 'aborted_over_budget' && (
        <Notice>
          The real total came out above your ₹{(order.request.maxTotalPaise / 100).toFixed(0)} cap,
          so nothing was ordered and nothing was charged.
        </Notice>
      )}
      {order.state === 'failed' && <Notice tone="bad">{order.failureReason ?? 'Order failed.'}</Notice>}
      {order.state === 'session_expired' && (
        <Notice>
          Your {order.request.platform} session is no longer valid.{' '}
          <Link href={`/link?platform=${order.request.platform}`}>Re-link the account</Link> and try
          again.
        </Notice>
      )}
      {order.state === 'placed' && order.platformOrderId && (
        <Notice tone="good">
          Placed on {order.request.platform} as {order.platformOrderId}. Track delivery in their
          app.
        </Notice>
      )}

      <div className="card">
        <h2>Progress</h2>
        <ul className="timeline">
          {HAPPY_PATH.map((step) => {
            // A terminal state isn't "in progress" — 'placed' should read as
            // finished, not as the step we're still working on.
            const isCurrent = order.state === step && !TERMINAL.has(order.state);
            const done = reached.has(step) && !isCurrent;
            const cls = isCurrent ? 'active' : done ? 'done' : 'pending';
            return (
              <li key={step} className={cls}>
                <span className="marker" />
                <span>{STATE_LABEL[step]}</span>
              </li>
            );
          })}
        </ul>
      </div>

      {order.cart && (
        <div className="card">
          <h2>Cart</h2>
          <table>
            <tbody>
              {order.cart.items.map((item, i) => (
                <tr key={i}>
                  <td>
                    {item.quantity}× {item.matchedName}
                    {item.matchedName.toLowerCase() !== item.query.toLowerCase() && (
                      <div className="muted small">
                        matched from “{item.query}” · {Math.round(item.confidence * 100)}% confidence
                      </div>
                    )}
                  </td>
                  <td className="num">{rupees(item.pricePaise * item.quantity)}</td>
                </tr>
              ))}
              <tr>
                <td className="muted">Fees and taxes</td>
                <td className="num muted">{rupees(order.cart.feesPaise)}</td>
              </tr>
              <tr className="total">
                <td>Total</td>
                <td className="num">{rupees(order.cart.totalPaise)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {order.events && order.events.length > 0 && (
        <div className="card">
          <h2>Audit log</h2>
          {order.events.map((e) => (
            <div className="row small" key={e.id} style={{ marginBottom: 4 }}>
              <span className="grow">{STATE_LABEL[e.to as OrderState] ?? e.to}</span>
              <span className="muted mono">{new Date(e.at).toLocaleTimeString()}</span>
            </div>
          ))}
        </div>
      )}

      <Link href="/" className="small muted">
        ← All orders
      </Link>
    </>
  );
}
