'use client';

import { STATE_LABEL, STATE_TONE, type OrderState } from '@/lib/types';

export function StatePill({ state }: { state: OrderState }) {
  const tone = STATE_TONE[state] ?? 'pending';
  return (
    <span className={`pill ${tone}`}>
      <span className="dot" />
      {STATE_LABEL[state] ?? state}
    </span>
  );
}

export function Notice({
  tone = 'warn',
  children,
}: {
  tone?: 'bad' | 'warn' | 'good';
  children: React.ReactNode;
}) {
  return <div className={`notice ${tone}`}>{children}</div>;
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="muted small">{children}</p>;
}
