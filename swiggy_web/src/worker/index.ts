// Must come first: crypto.ts reads VAULT_KEY at module load, and ESM
// evaluates imports in declaration order.
import 'dotenv/config';
import { Worker } from 'bullmq';
import { PrismaClient } from '@prisma/client';
import { Redis } from 'ioredis';
import { OrderRequestSchema, rupees, type OrderState } from '../core/types.js';
import { SessionExpiredError } from '../adapters/adapter.js';
import { SwiggyAdapter } from '../adapters/swiggy.js';
import { contextForLink, markExpired } from '../vault/sessions.js';

const prisma = new PrismaClient();
const connection = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
});

// The worker is still wired to the WEB adapter. Rewiring it onto the app's
// device-session model is pending order-flow calibration (see swiggy-appium.ts).
const ADAPTERS: Record<string, SwiggyAdapter> = {
  swiggy: new SwiggyAdapter(),
  // zomato: new ZomatoAdapter(),
};

/**
 * Record the transition *before* performing the action that causes it. If
 * the process dies mid-order, the audit log tells us the last thing we were
 * about to do — which is the difference between "safe to retry" and "may
 * already have charged the user".
 */
async function transition(orderId: string, to: OrderState, detail?: unknown) {
  const current = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  await prisma.$transaction([
    prisma.orderEvent.create({
      data: { orderId, from: current.state, to, detail: (detail ?? null) as never },
    }),
    prisma.order.update({ where: { id: orderId }, data: { state: to } }),
  ]);
}

export const orderWorker = new Worker<{ orderId: string }>(
  'orders',
  async (job) => {
    const { orderId } = job.data;
    const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });

    // BullMQ may redeliver a job whose previous attempt got as far as
    // paying. Refuse rather than risk a duplicate order.
    if (order.state === 'placing' || order.state === 'placed') {
      throw new Error(`Order ${orderId} already reached ${order.state}; refusing to re-run`);
    }

    const req = OrderRequestSchema.parse(order.request);
    const adapter = ADAPTERS[req.platform];
    if (!adapter) throw new Error(`No adapter for platform ${req.platform}`);

    const ctx = await contextForLink(order.linkId);
    try {
      await transition(orderId, 'session_check');
      if (!(await adapter.isSessionValid(ctx))) throw new SessionExpiredError();

      await transition(orderId, 'resolving_menu');
      const cart = await adapter.buildCart(ctx, req);
      await prisma.order.update({ where: { id: orderId }, data: { cart: cart as never } });
      await transition(orderId, 'cart_built', cart);

      // The budget cap is the main protection against a mis-parsed request
      // turning into a large charge. Checked here and again at pay time.
      await transition(orderId, 'awaiting_price_check');
      if (cart.totalPaise > req.maxTotalPaise) {
        await transition(orderId, 'aborted_over_budget', {
          total: rupees(cart.totalPaise),
          cap: rupees(req.maxTotalPaise),
        });
        return { aborted: true as const };
      }

      await transition(orderId, 'placing');
      const placed = await adapter.placeOrder(ctx, req);

      await prisma.order.update({
        where: { id: orderId },
        data: { platformOrderId: placed.platformOrderId, totalPaise: placed.totalPaise },
      });
      await transition(orderId, 'placed', placed);
      return placed;
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        await markExpired(order.linkId);
        await transition(orderId, 'session_expired');
        return { needsRelink: true as const };
      }
      const reason = err instanceof Error ? err.message : String(err);
      await prisma.order.update({ where: { id: orderId }, data: { failureReason: reason } });
      await transition(orderId, 'failed', { reason });
      throw err;
    } finally {
      await ctx.close();
    }
  },
  {
    connection,
    // One order at a time per user is enforced by the queue key; keep global
    // concurrency low so we look like a handful of humans, not a scraper.
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 2),
  },
  // Retries are disabled at enqueue time (`attempts: 1` in the API) — a retry
  // after 'placing' could double-order. Failed orders are re-queued
  // explicitly, and the guard at the top of the processor is the backstop.
);

orderWorker.on('failed', (job, err) => {
  console.error(`[worker] order ${job?.data.orderId} failed:`, err.message);
});

console.log('[worker] listening on queue "orders"');
