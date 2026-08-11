'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { post } from '@/lib/api';
import type { Platform } from '@/lib/types';
import { Notice } from '../components';

export default function LinkPage() {
  return (
    <Suspense fallback={null}>
      <LinkFlow />
    </Suspense>
  );
}

/**
 * Two-step OTP handshake. The API holds an open browser context between the
 * two calls and it expires after five minutes, so the OTP step is genuinely
 * time-bound — don't let the user wander off mid-flow without saying so.
 */
function LinkFlow() {
  const router = useRouter();
  const params = useSearchParams();
  const platform = (params.get('platform') ?? 'swiggy') as Platform;

  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendOtp(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ challengeId: string }>('/link/start', { platform, phone });
      setChallengeId(res.challengeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the OTP');
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post('/link/verify', { challengeId, otp });
      router.push('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not verify the OTP');
      // A 410 means the five-minute window closed; send them back to step one.
      if (err instanceof Error && err.message.includes('expired')) {
        setChallengeId(null);
        setOtp('');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1 style={{ textTransform: 'capitalize' }}>Link {platform}</h1>
      <p className="sub">
        {platform} logs in by OTP, so orderBot can&apos;t hold a password. You verify once here,
        and we keep the resulting session encrypted so orders can be placed later without you.
      </p>

      {error && <Notice tone="bad">{error}</Notice>}

      {!challengeId ? (
        <form className="card" onSubmit={sendOtp}>
          <div className="field">
            <label htmlFor="phone">Phone number registered with {platform}</label>
            <input
              id="phone"
              inputMode="numeric"
              pattern="\d{10}"
              required
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 10))}
              placeholder="10 digits"
            />
          </div>
          <button disabled={busy || phone.length !== 10}>
            {busy ? 'Sending…' : 'Send OTP'}
          </button>
        </form>
      ) : (
        <form className="card" onSubmit={verify}>
          <div className="field">
            <label htmlFor="otp">OTP sent to {phone}</label>
            <input
              id="otp"
              inputMode="numeric"
              pattern="\d{4,6}"
              required
              autoFocus
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />
          </div>
          <div className="row">
            <button disabled={busy || otp.length < 4}>{busy ? 'Verifying…' : 'Link account'}</button>
            <button type="button" className="link" onClick={() => setChallengeId(null)}>
              Change number
            </button>
          </div>
          <p className="muted small" style={{ marginTop: 14, marginBottom: 0 }}>
            This step expires five minutes after the OTP was sent.
          </p>
        </form>
      )}

      <Notice>
        Linking gives orderBot standing access to place orders on your {platform} account,
        including spending money via cash on delivery or wallet balance. You can unlink at any
        time, and any order still has to stay under the cap you set.
      </Notice>
    </>
  );
}
