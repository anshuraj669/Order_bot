const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

const USER_KEY = 'orderbot.userId';

/**
 * Placeholder identity, matching the API's `x-user-id` header. This is not
 * auth — anyone can type any id. It exists so the dashboard is usable while
 * real sessions are still to be built, and must be replaced alongside the
 * API's /dev/users route.
 */
export const getUserId = () =>
  typeof window === 'undefined' ? null : window.localStorage.getItem(USER_KEY);

export const setUserId = (id: string) => window.localStorage.setItem(USER_KEY, id);
export const clearUserId = () => window.localStorage.removeItem(USER_KEY);

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Present when the API is telling us a platform needs re-linking. */
    public readonly relink?: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const userId = getUserId();
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(userId ? { 'x-user-id': userId } : {}),
      ...init?.headers,
    },
  });

  const body = await res.json().catch(() => ({}) as Record<string, unknown>);
  if (!res.ok) {
    const message = typeof body.error === 'string' ? body.error : `Request failed (${res.status})`;
    throw new ApiError(res.status, message, typeof body.relink === 'string' ? body.relink : undefined);
  }
  return body as T;
}

export const post = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const rupees = (paise: number | null | undefined) =>
  paise == null ? '—' : `₹${(paise / 100).toFixed(2)}`;
