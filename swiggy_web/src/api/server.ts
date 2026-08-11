// Must come first: crypto.ts reads VAULT_KEY at module load, and ESM
// evaluates imports in declaration order.
import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { OrderRequestSchema } from '../core/types.js';
import { SwiggyAdapter } from '../adapters/swiggy.js';
import { freshContext, saveSession } from '../vault/sessions.js';

const app = Fastify({ logger: true });
const prisma = new PrismaClient();
const connection = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
});
const orders = new Queue('orders', { connection });

const ADAPTERS: Record<string, SwiggyAdapter> = { swiggy: new SwiggyAdapter() };

await app.register(cors, {
  origin: process.env.DASHBOARD_ORIGIN ?? 'http://localhost:3000',
  credentials: true,
});

/**
 * OTP linking spans two HTTP requests but one browser context, so the
 * pending context is held in memory here. Consequence: the API must run as
 * a single process (or with sticky routing) — scale the worker, not this.
 */
const pendingLinks = new Map<
  string,
  { ctx: Awaited<ReturnType<typeof freshContext>>; userId: string; platform: string; expiresAt: number }
>();

const LINK_TTL_MS = 5 * 60_000;

setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pendingLinks) {
    if (p.expiresAt < now) {
      void p.ctx.close();
      pendingLinks.delete(id);
    }
  }
}, 30_000).unref();

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** TODO: replace with real session auth before this is exposed publicly. */
const requireUser = async (req: { headers: Record<string, unknown> }) => {
  const id = req.headers['x-user-id'];
  if (typeof id !== 'string') throw new HttpError(401, 'not signed in');
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new HttpError(401, 'unknown user; sign in again');
  return user;
};

/**
 * Without this, a rejected auth check or a bad request body surfaces to the
 * dashboard as an opaque 500 and the user is told nothing useful.
 */
app.setErrorHandler((err, _req, reply) => {
  if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
  if (err instanceof z.ZodError) {
    return reply.code(400).send({ error: err.issues.map((i) => i.message).join('; ') });
  }
  app.log.error(err);
  return reply.code(500).send({ error: 'something went wrong' });
});

// ── Identity (placeholder) ─────────────────────────────────────────────────

/**
 * Stands in for real signup/login so the dashboard has a user to act as.
 * Delete this route the moment real auth lands — it mints an identity to
 * anyone who can reach the API.
 */
app.post('/dev/users', async (req) => {
  const { email } = z.object({ email: z.string().email() }).parse(req.body);
  return prisma.user.upsert({
    where: { email },
    create: { email },
    update: {},
    select: { id: true, email: true },
  });
});

app.get('/me', async (req) => {
  const user = await requireUser(req as never);
  const links = await prisma.platformLink.findMany({
    where: { userId: user.id },
    select: { id: true, platform: true, linkedAt: true, lastOkAt: true, expiredAt: true },
  });
  return { user: { id: user.id, email: user.email }, links };
});

// ── Account linking ────────────────────────────────────────────────────────

app.post('/link/start', async (req, reply) => {
  const user = await requireUser(req as never);
  const { platform, phone } = z
    .object({ platform: z.enum(['swiggy', 'zomato']), phone: z.string().regex(/^\d{10}$/) })
    .parse(req.body);

  const adapter = ADAPTERS[platform];
  if (!adapter) return reply.code(400).send({ error: `unsupported platform ${platform}` });

  const ctx = await freshContext();
  const { challengeId } = await adapter.requestOtp(ctx, phone);
  pendingLinks.set(challengeId, {
    ctx,
    userId: user.id,
    platform,
    expiresAt: Date.now() + LINK_TTL_MS,
  });

  return { challengeId, message: 'OTP sent to your phone; submit it to /link/verify' };
});

app.post('/link/verify', async (req, reply) => {
  const { challengeId, otp } = z
    .object({ challengeId: z.string(), otp: z.string().regex(/^\d{4,6}$/) })
    .parse(req.body);

  const pending = pendingLinks.get(challengeId);
  if (!pending) return reply.code(410).send({ error: 'challenge expired; start again' });

  const adapter = ADAPTERS[pending.platform]!;
  try {
    await adapter.submitOtp(pending.ctx, challengeId, otp);
    await saveSession(pending.userId, pending.platform, pending.ctx);
    return { linked: true };
  } finally {
    pendingLinks.delete(challengeId);
    await pending.ctx.close();
  }
});

// ── Ordering ───────────────────────────────────────────────────────────────

app.post('/orders', async (req, reply) => {
  const user = await requireUser(req as never);
  const parsed = OrderRequestSchema.parse(req.body);

  const link = await prisma.platformLink.findUnique({
    where: { userId_platform: { userId: user.id, platform: parsed.platform } },
  });
  if (!link) return reply.code(409).send({ error: 'account not linked', relink: parsed.platform });
  if (link.expiredAt) return reply.code(409).send({ error: 'session expired', relink: parsed.platform });

  const order = await prisma.order.create({
    data: { userId: user.id, linkId: link.id, request: parsed as never },
  });

  // Keyed per user so one user's orders never run concurrently with each
  // other — two browser contexts on the same account trips fraud checks.
  await orders.add('place', { orderId: order.id }, { jobId: order.id, attempts: 1 });

  return reply.code(202).send({ orderId: order.id, state: order.state });
});

app.get('/orders', async (req) => {
  const user = await requireUser(req as never);
  return prisma.order.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    take: 25,
    select: {
      id: true,
      state: true,
      cart: true,
      totalPaise: true,
      failureReason: true,
      createdAt: true,
      request: true,
    },
  });
});

app.get('/orders/:id', async (req) => {
  const user = await requireUser(req as never);
  const { id } = z.object({ id: z.string() }).parse(req.params);
  return prisma.order.findFirstOrThrow({
    where: { id, userId: user.id },
    include: { events: { orderBy: { at: 'asc' } } },
  });
});

const port = Number(process.env.PORT ?? 3001);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
