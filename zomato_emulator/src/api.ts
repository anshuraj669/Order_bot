/**
 * orderBot Zomato API — places orders in the Zomato Android app, driven
 * through Appium on an emulator (or a plugged-in handset).
 *
 *   npm run api          (default http://localhost:3004)
 *
 * The model mirrors the Swiggy side: log in once on the device, then order by
 * HTTP. The difference is where the login lives — not in a cookie file, but
 * in the app's own data on the device, kept by Appium's `noReset`.
 *
 * ── Endpoints ──────────────────────────────────────────────────────────────
 *   GET    /health       liveness; does not touch the device
 *   GET    /session      is the app on the device still signed in?
 *   POST   /restaurants  { address } → what delivers to that address
 *   POST   /orders       place an order  ← the main one
 *   GET    /orders       what this API has ordered
 *
 * The address is supplied per request, not preconfigured: the bot types it
 * into Zomato's own location picker, which is what decides both the restaurant
 * list and where the food goes.
 *
 * ── Safety ─────────────────────────────────────────────────────────────────
 * Money moves only when the request sets "confirm": true AND the server runs
 * with ORDER_API_ALLOW_PAY=true. `maxTotal` is a hard ceiling re-checked
 * against the live bill immediately before ordering.
 */
import 'dotenv/config';
import Fastify from 'fastify';
import { z } from 'zod';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { appiumReachable, type AppiumSession } from './mobile/appium.js';
import { ZomatoAdapter } from './adapters/zomato.js';
import {
  AttestationBlockedError,
  DeliveryAddressSchema,
  ItemUnresolvableError,
  normalisePaymentMethod,
  OrderRequestSchema,
  PAYMENT_LABEL,
  PaymentUnavailableError,
  RecipientUnsupportedError,
  rupees,
  SessionExpiredError,
  type CartSummary,
  type OrderRequest,
} from './core/types.js';

const ORDER_LOG = resolve(process.env.ORDER_LOG_FILE ?? '.data/orders.jsonl');
const ALLOW_PAY = process.env.ORDER_API_ALLOW_PAY === 'true';
const API_KEY = process.env.ORDER_API_KEY ?? '';
const DEVICE = process.env.ANDROID_DEVICE ?? 'emulator-5554';

const app = Fastify({ logger: true });
const adapter = new ZomatoAdapter();

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof HttpError) {
    return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
  }
  if (err instanceof z.ZodError) {
    return reply.code(400).send({
      error: 'bad_request',
      message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
  }
  app.log.error(err);
  return reply.code(500).send({ error: 'internal', message: err.message });
});

app.addHook('onRequest', async (req) => {
  if (!API_KEY || req.url === '/health') return;
  if (req.headers['x-api-key'] !== API_KEY) {
    throw new HttpError(401, 'unauthorized', 'bad or missing x-api-key');
  }
});

/**
 * One device, one app, one order at a time. Two concurrent Appium sessions
 * against the same device fight over the UI and could double-order.
 */
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

/** Open a session, run `fn`, always quit — a leaked session locks the device. */
async function withDevice<T>(fn: (s: AppiumSession) => Promise<T>): Promise<T> {
  if (!(await appiumReachable())) {
    throw new HttpError(
      503,
      'appium_down',
      'No Appium server. Start the emulator (npm run emulator) and Appium (npm run appium).',
    );
  }
  let session: AppiumSession | null = null;
  try {
    try {
      session = await adapter.openSession(DEVICE);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Appium reports a missing app as an opaque "unable to resolve the
      // launchable activity", which reads like a bug rather than a setup step.
      if (/launchable activity|not installed|No activity found/i.test(msg)) {
        throw new HttpError(
          409,
          'app_not_installed',
          `The Zomato app is not installed on ${DEVICE} — run: npm run install-app -- <path-to.apk>`,
        );
      }
      if (/device.*not found|no devices|offline/i.test(msg)) {
        throw new HttpError(503, 'device_offline', `No device ${DEVICE} — run: npm run emulator`);
      }
      throw new HttpError(502, 'session_failed', msg);
    }
    return await fn(session);
  } finally {
    await session?.quit();
  }
}

// ── Session ────────────────────────────────────────────────────────────────

app.get('/health', async () => ({
  ok: true,
  device: DEVICE,
  payEnabled: ALLOW_PAY,
  appiumUp: await appiumReachable(),
}));

app.get('/session', async () =>
  exclusive(() =>
    withDevice(async (s) => {
      const loggedIn = await adapter.isSessionValid(s);
      return {
        device: DEVICE,
        loggedIn,
        canOrder: loggedIn && ALLOW_PAY,
        payEnabled: ALLOW_PAY,
        blockedBy: !loggedIn
          ? 'not_signed_in — run: npm run login'
          : ALLOW_PAY
            ? null
            : 'pay_disabled — start the server with ORDER_API_ALLOW_PAY=true',
      };
    }),
  ),
);

// ── Discovery ──────────────────────────────────────────────────────────────

/**
 * What can deliver to an address. Call this first to see the options, then
 * pass one of the returned names as `restaurant` to POST /orders.
 */
app.post('/restaurants', async (req) => {
  const { address, limit } = z
    .object({ address: DeliveryAddressSchema, limit: z.number().int().min(1).max(50).default(20) })
    .parse(req.body);

  return exclusive(() =>
    withDevice(async (s) => {
      if (!(await adapter.isSessionValid(s))) {
        throw new HttpError(409, 'not_signed_in', 'The app is signed out — run: npm run login');
      }
      const resolved = await adapter.setDeliveryLocation(s, address).catch((err) => {
        throw new HttpError(422, 'address_unresolvable', err instanceof Error ? err.message : String(err));
      });
      const restaurants = await adapter.listNearbyRestaurants(s, limit);
      return { address: resolved, count: restaurants.length, restaurants };
    }),
  );
});

// ── Ordering ───────────────────────────────────────────────────────────────

/**
 * Public request body:
 *
 *   {
 *     "address":    { "location": "Kankarbagh, Patna" },
 *     "restaurant": "Domino's Pizza",
 *     "items":      [ { "name": "Tandoori Loaded Veg Taco", "quantity": 1 } ],
 *     "maxTotal":   600,                       // rupees; hard ceiling
 *     "recipient":  { "name": "Anita Kumari", "phone": "9876543210" },
 *     "payment":    "zomato_money",            // or "cod" (default)
 *     "confirm":    true                       // false ⇒ price it and stop
 *   }
 *
 * `address` is free text handed to Zomato's location picker. Omit
 * `restaurant` and the first item's name is searched for instead.
 *
 * `recipient` is optional and turns this into an order for someone else: the
 * bot uses Zomato's own receiver-details control, so that name and number
 * reach the restaurant and rider instead of the account owner's. The linked
 * account still pays. If Zomato will not accept the recipient the order FAILS
 * (`recipient_unsupported`) rather than going out under the wrong contact.
 *
 * `payment` is `"cod"` (cash owed at the door, nothing charged now) or
 * `"zomato_money"` (the in-app prepaid wallet, debited immediately). If the
 * wallet is missing, short of the bill, or cannot be confirmed as the selected
 * method, the order FAILS with `payment_unavailable` — it never falls back to
 * cash, because owing a rider money is not what the caller asked for.
 */
const PlaceOrderSchema = OrderRequestSchema.omit({
  items: true,
  maxTotalPaise: true,
  restaurantHint: true,
  payment: true,
})
  .extend({
    restaurant: z.string().min(2).optional(),
    restaurantHint: z.string().min(2).optional(),
    items: z
      .array(
        z.union([
          z.string().min(2),
          z.object({
            name: z.string().min(2).optional(),
            query: z.string().min(2).optional(),
            quantity: z.number().int().min(1).max(10).default(1),
          }),
        ]),
      )
      .min(1),
    maxTotal: z.number().positive().optional(),
    maxTotalPaise: z.number().int().positive().optional(),
    /**
     * Who the food is for, when that is not the account owner. The phone is
     * accepted as typed — "+91 98765 43210", "098765-43210" — and normalised
     * to the ten digits Zomato's field takes.
     */
    recipient: z.object({ name: z.string().min(2).max(60), phone: z.string() }).optional(),
    /**
     * "cod" (default) or "zomato_money" — the in-app prepaid wallet, which is
     * charged the moment the order is placed. Loose spellings such as "wallet"
     * or "Zomato Money" are accepted. Anything else is rejected rather than
     * quietly downgraded to cash.
     */
    payment: z.string().optional(),
    confirm: z.boolean().default(false),
  })
  .transform((b, ctx) => {
    const maxTotalPaise =
      b.maxTotalPaise ?? (b.maxTotal !== undefined ? Math.round(b.maxTotal * 100) : undefined);
    if (!maxTotalPaise) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'maxTotal (rupees) or maxTotalPaise is required' });
      return z.NEVER;
    }
    const items = b.items.map((i) =>
      typeof i === 'string' ? { query: i, quantity: 1 } : { query: (i.name ?? i.query)!, quantity: i.quantity },
    );
    if (items.some((i) => !i.query)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'each item needs a "name"' });
      return z.NEVER;
    }
    let recipient: OrderRequest['recipient'];
    if (b.recipient) {
      // Keep the last ten digits: "+91 98765 43210" and "098765 43210" are the
      // same number, and Zomato's field only takes the bare ten.
      const digits = b.recipient.phone.replace(/\D/g, '').slice(-10);
      if (digits.length !== 10) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['recipient', 'phone'],
          message: 'must contain a 10-digit mobile number',
        });
        return z.NEVER;
      }
      recipient = { name: b.recipient.name.trim(), phone: digits };
    }
    let payment: OrderRequest['payment'] = 'cod';
    if (b.payment !== undefined) {
      const method = normalisePaymentMethod(b.payment);
      if (!method) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['payment'],
          message:
            `unsupported payment method ${JSON.stringify(b.payment)} — use "cod" or "zomato_money". ` +
            'Cards, netbanking and UPI need an OTP on every transaction, so a bot cannot complete them',
        });
        return z.NEVER;
      }
      payment = method;
    }
    return {
      confirm: b.confirm,
      order: {
        restaurantHint: b.restaurant ?? b.restaurantHint,
        items,
        maxTotalPaise,
        address: b.address,
        recipient,
        payment,
      } satisfies OrderRequest,
    };
  });

interface OrderRecord {
  id: string;
  at: string;
  status: 'quoted' | 'placed' | 'failed';
  restaurant?: string;
  items?: unknown;
  total?: string;
  platformOrderId?: string;
  /** Set when the order was placed for someone other than the account owner. */
  recipient?: { name: string; phone: string };
  /** How it was paid — "cod" or "zomato_money". */
  payment?: string;
  /** Wallet balance immediately before the charge, when the wallet was used. */
  walletBalance?: string;
  error?: string;
}

function logOrder(rec: OrderRecord) {
  mkdirSync(dirname(ORDER_LOG), { recursive: true });
  appendFileSync(ORDER_LOG, `${JSON.stringify(rec)}\n`);
}

let seq = 0;
const nextId = () => `zom_${Date.now().toString(36)}_${(seq++).toString(36)}`;

app.post('/orders', async (req, reply) => {
  const { confirm, order } = PlaceOrderSchema.parse(req.body);
  const id = nextId();

  return exclusive(() =>
    withDevice(async (s) => {
      let cart: CartSummary;
      try {
        cart = await adapter.buildCart(s, order);
      } catch (err) {
        if (err instanceof ItemUnresolvableError) {
          throw new HttpError(422, 'item_unresolvable', err.message, { query: err.query });
        }
        if (err instanceof SessionExpiredError) {
          throw new HttpError(409, 'not_signed_in', 'The app is signed out — run: npm run login');
        }
        if (err instanceof AttestationBlockedError) {
          throw new HttpError(409, 'device_rejected', err.message);
        }
        if (/no location matching|location was not applied/i.test(String(err))) {
          throw new HttpError(422, 'address_unresolvable', err instanceof Error ? err.message : String(err));
        }
        throw new HttpError(502, 'build_cart_failed', err instanceof Error ? err.message : String(err));
      }

      const overBudget = cart.totalPaise > order.maxTotalPaise;
      const view = {
        restaurant: cart.restaurantName,
        items: cart.items.map((i) => ({
          query: i.query,
          matched: i.matchedName,
          confidence: Number(i.confidence.toFixed(2)),
          quantity: i.quantity,
          price: rupees(i.pricePaise),
        })),
        subtotal: rupees(cart.subtotalPaise),
        fees: rupees(cart.feesPaise),
        total: rupees(cart.totalPaise),
        cap: rupees(order.maxTotalPaise),
        overBudget,
        // Echoed back so the caller can see, before confirming, whose name and
        // number the order will carry.
        deliverTo: order.recipient
          ? { name: order.recipient.name, phone: order.recipient.phone }
          : 'account owner',
        // Echoed for the same reason as deliverTo: the caller should be able to
        // see, before confirming, whether this will debit the wallet now or
        // leave cash owed at the door.
        payment: order.payment,
        paymentLabel: PAYMENT_LABEL[order.payment],
      };

      if (!confirm) {
        logOrder({ id, at: new Date().toISOString(), status: 'quoted', restaurant: view.restaurant, items: view.items, total: view.total, recipient: order.recipient, payment: order.payment });
        return reply.code(200).send({
          id,
          status: 'quoted',
          paid: false,
          message: 'Cart built and priced. Re-send with "confirm": true to actually order.',
          cart: view,
        });
      }
      if (overBudget) {
        throw new HttpError(409, 'over_budget', `Total ${view.total} exceeds cap ${view.cap}`, { cart: view });
      }
      if (!ALLOW_PAY) {
        throw new HttpError(403, 'pay_disabled', 'Start the server with ORDER_API_ALLOW_PAY=true to let it order', {
          cart: view,
        });
      }

      try {
        const placed = await adapter.placeOrder(s, order);
        logOrder({
          id,
          at: new Date().toISOString(),
          status: 'placed',
          restaurant: view.restaurant,
          items: view.items,
          total: rupees(placed.totalPaise),
          platformOrderId: placed.platformOrderId,
          recipient: order.recipient,
          payment: placed.paymentMethod,
          walletBalance:
            placed.walletBalancePaise !== undefined ? rupees(placed.walletBalancePaise) : undefined,
        });
        return reply.code(201).send({
          id,
          status: 'placed',
          // COD is not paid yet — the cash is owed at the door. Only the wallet
          // has actually moved money by this point, and saying otherwise would
          // misreport what happened.
          paid: placed.paymentMethod === 'zomato_money',
          payment: placed.paymentMethod,
          paymentLabel: PAYMENT_LABEL[placed.paymentMethod],
          platformOrderId: placed.platformOrderId,
          total: rupees(placed.totalPaise),
          ...(placed.walletBalancePaise !== undefined
            ? {
                wallet: {
                  balanceBefore: rupees(placed.walletBalancePaise),
                  balanceAfter: rupees(Math.max(0, placed.walletBalancePaise - placed.totalPaise)),
                },
              }
            : {}),
          cart: view,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logOrder({ id, at: new Date().toISOString(), status: 'failed', error: message });
        // Raised before pay-on-delivery is tapped, so nothing was ordered and
        // the caller can safely fix the recipient and retry.
        if (err instanceof RecipientUnsupportedError) {
          throw new HttpError(422, 'recipient_unsupported', message, { cart: view });
        }
        // Also raised before anything is committed: the wallet was missing,
        // short, or could not be confirmed as selected. Nothing was ordered and
        // nothing was charged, so the caller can top up or re-send with "cod".
        if (err instanceof PaymentUnavailableError) {
          throw new HttpError(409, 'payment_unavailable', message, {
            payment: err.method,
            walletBalance: err.balancePaise !== undefined ? rupees(err.balancePaise) : undefined,
            cart: view,
          });
        }
        // Anything else: the tap may have landed even though we failed to
        // confirm it.
        throw new HttpError(502, 'place_order_failed', `${message} — CHECK THE APP before retrying`);
      }
    }),
  );
});

app.get('/orders', async () => {
  if (!existsSync(ORDER_LOG)) return { orders: [] };
  const orders = readFileSync(ORDER_LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OrderRecord)
    .reverse()
    .slice(0, 50);
  return { orders };
});

const port = Number(process.env.ORDER_API_PORT ?? 3004);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
