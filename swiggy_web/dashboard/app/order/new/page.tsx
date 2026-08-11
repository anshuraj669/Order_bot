'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, post } from '@/lib/api';
import type { Me, Platform } from '@/lib/types';
import { Notice } from '../../components';

interface ItemDraft {
  query: string;
  quantity: number;
}

export default function NewOrder() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [platform, setPlatform] = useState<Platform>('swiggy');
  const [restaurantHint, setRestaurantHint] = useState('');
  const [items, setItems] = useState<ItemDraft[]>([{ query: '', quantity: 1 }]);
  const [maxTotalRupees, setMaxTotalRupees] = useState(500);
  const [payment, setPayment] = useState<'cod' | 'wallet'>('cod');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api<Me>('/me')
      .then((res) => {
        setMe(res);
        const usable = res.links.find((l) => !l.expiredAt);
        if (usable) setPlatform(usable.platform);
      })
      .catch(() => setError('Could not load your linked accounts'));
  }, []);

  const linked = me?.links.filter((l) => !l.expiredAt) ?? [];
  const validItems = items.filter((i) => i.query.trim().length >= 2);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const order = await post<{ orderId: string }>('/orders', {
        platform,
        restaurantHint: restaurantHint.trim() || undefined,
        items: validItems.map((i) => ({ query: i.query.trim(), quantity: i.quantity })),
        maxTotalPaise: Math.round(maxTotalRupees * 100),
        payment,
      });
      router.push(`/order/${order.orderId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not queue the order');
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Order food</h1>
      <p className="sub">
        orderBot fills the cart on your account, then pays — so get the cap right.
      </p>

      {error && <Notice tone="bad">{error}</Notice>}
      {me && linked.length === 0 && (
        <Notice>You have no usable linked account. Link one before ordering.</Notice>
      )}

      <form onSubmit={submit}>
        <div className="card">
          <div className="field">
            <label htmlFor="platform">Platform</label>
            <select
              id="platform"
              value={platform}
              onChange={(e) => setPlatform(e.target.value as Platform)}
            >
              {linked.length === 0 ? (
                <option value="">No linked account</option>
              ) : (
                linked.map((l) => (
                  <option key={l.platform} value={l.platform}>
                    {l.platform}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="field">
            <label htmlFor="restaurant">Restaurant (optional)</label>
            <input
              id="restaurant"
              value={restaurantHint}
              onChange={(e) => setRestaurantHint(e.target.value)}
              placeholder="Leave blank to search by the first dish"
            />
          </div>
        </div>

        <div className="card">
          <h2>Items</h2>
          {items.map((item, idx) => (
            <div className="row" key={idx} style={{ marginBottom: 10 }}>
              <div className="grow">
                <input
                  value={item.query}
                  placeholder="e.g. chicken biryani"
                  onChange={(e) =>
                    setItems(items.map((it, i) => (i === idx ? { ...it, query: e.target.value } : it)))
                  }
                />
              </div>
              <div style={{ width: 74 }}>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={item.quantity}
                  aria-label="Quantity"
                  onChange={(e) =>
                    setItems(
                      items.map((it, i) =>
                        i === idx ? { ...it, quantity: Number(e.target.value) || 1 } : it,
                      ),
                    )
                  }
                />
              </div>
              <button
                type="button"
                className="ghost"
                aria-label="Remove item"
                disabled={items.length === 1}
                onClick={() => setItems(items.filter((_, i) => i !== idx))}
              >
                ✕
              </button>
            </div>
          ))}
          <button
            type="button"
            className="link"
            onClick={() => setItems([...items, { query: '', quantity: 1 }])}
          >
            Add another item
          </button>
          <p className="muted small" style={{ marginTop: 12, marginBottom: 0 }}>
            Dishes are matched against the live menu. If a match isn&apos;t confident, the order
            fails rather than guessing.
          </p>
        </div>

        <div className="card">
          <div className="field">
            <label htmlFor="cap">Maximum total (₹)</label>
            <input
              id="cap"
              type="number"
              min={50}
              step={10}
              required
              value={maxTotalRupees}
              onChange={(e) => setMaxTotalRupees(Number(e.target.value))}
            />
            <p className="muted small" style={{ marginTop: 6, marginBottom: 0 }}>
              Checked once when the cart is built and again on the payment screen. If the real
              total is higher, nothing is ordered.
            </p>
          </div>

          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="payment">Payment</label>
            <select
              id="payment"
              value={payment}
              onChange={(e) => setPayment(e.target.value as 'cod' | 'wallet')}
            >
              <option value="cod">Cash on delivery</option>
              <option value="wallet">Wallet balance</option>
            </select>
            <p className="muted small" style={{ marginTop: 6, marginBottom: 0 }}>
              Saved cards can&apos;t be used unattended — RBI requires you to enter CVV and an OTP
              on every card transaction.
            </p>
          </div>
        </div>

        <button disabled={busy || validItems.length === 0 || linked.length === 0}>
          {busy ? 'Queueing…' : `Place order up to ₹${maxTotalRupees}`}
        </button>
      </form>
    </>
  );
}
