'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { api, clearUserId, getUserId, post, rupees, setUserId } from '@/lib/api';
import type { Me, Order, Platform } from '@/lib/types';
import { Empty, Notice, StatePill } from './components';

const PLATFORMS: Platform[] = ['swiggy', 'zomato'];

export default function Home() {
  const [userId, setUid] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUid(getUserId());
    setReady(true);
  }, []);

  const load = useCallback(async () => {
    try {
      const [meRes, orderRes] = await Promise.all([api<Me>('/me'), api<Order[]>('/orders')]);
      setMe(meRes);
      setOrders(orderRes);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the API');
    }
  }, []);

  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);

  if (!ready) return null;
  if (!userId) return <SignIn onSignedIn={setUid} />;

  const linkedPlatforms = new Set(me?.links.map((l) => l.platform));

  return (
    <>
      <h1>Your accounts</h1>
      <p className="sub">
        orderBot orders from your own linked account, using your own saved addresses.
      </p>

      {error && <Notice tone="bad">{error}</Notice>}

      <div className="card">
        {PLATFORMS.map((platform) => {
          const link = me?.links.find((l) => l.platform === platform);
          return (
            <div className="row wrap" key={platform} style={{ marginBottom: 10 }}>
              <strong className="grow" style={{ textTransform: 'capitalize' }}>
                {platform}
              </strong>
              {!link && <span className="pill pending">Not linked</span>}
              {link?.expiredAt && <span className="pill warn">Session expired</span>}
              {link && !link.expiredAt && <span className="pill good">Linked</span>}
              <Link href={`/link?platform=${platform}`}>
                <button className="ghost">{link ? 'Re-link' : 'Link'}</button>
              </Link>
            </div>
          );
        })}
        {linkedPlatforms.size === 0 && (
          <Empty>Link an account to start ordering. You&apos;ll get an OTP on your phone.</Empty>
        )}
      </div>

      <div className="row" style={{ margin: '28px 0 12px' }}>
        <h2 className="grow" style={{ margin: 0 }}>
          Recent orders
        </h2>
        <Link href="/order/new">
          <button disabled={linkedPlatforms.size === 0}>Order food</button>
        </Link>
      </div>

      {orders.length === 0 ? (
        <Empty>No orders yet.</Empty>
      ) : (
        orders.map((o) => (
          <Link key={o.id} href={`/order/${o.id}`} style={{ textDecoration: 'none' }}>
            <div className="card">
              <div className="row wrap">
                <div className="grow">
                  <div>{o.cart?.restaurantName ?? o.request.restaurantHint ?? 'Resolving…'}</div>
                  <div className="muted small">
                    {o.request.items.map((i) => `${i.quantity}× ${i.query}`).join(', ')}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <StatePill state={o.state} />
                  <div className="muted small" style={{ marginTop: 4 }}>
                    {rupees(o.totalPaise ?? o.cart?.totalPaise)}
                  </div>
                </div>
              </div>
            </div>
          </Link>
        ))
      )}

      <button
        className="link"
        style={{ marginTop: 20 }}
        onClick={() => {
          clearUserId();
          setUid(null);
        }}
      >
        Sign out
      </button>
    </>
  );
}

/**
 * Placeholder identity step. It calls the API's /dev/users route, which mints
 * a user for any email — both sides go away together when real auth lands.
 */
function SignIn({ onSignedIn }: { onSignedIn: (id: string) => void }) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const user = await post<{ id: string }>('/dev/users', { email });
      setUserId(user.id);
      onSignedIn(user.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Sign in</h1>
      <p className="sub">Development sign-in — no password, no verification yet.</p>
      {error && <Notice tone="bad">{error}</Notice>}
      <form className="card" onSubmit={submit}>
        <div className="field">
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
          />
        </div>
        <button disabled={busy}>{busy ? 'Signing in…' : 'Continue'}</button>
      </form>
    </>
  );
}
