/**
 * orderBot's Swiggy API — places real orders on swiggy.com on the user's
 * behalf, driving the website with Playwright.
 *
 *   npm run api          (default http://localhost:3003)
 *
 * The model is "log in once, then order by HTTP":
 *
 *   1. `npm run login` — you enter your phone + OTP once. The logged-in
 *      browser state is saved to SWIGGY_SESSION_FILE.
 *   2. This API restores that state for every request, so no OTP is ever
 *      needed again until Swiggy expires the session.
 *
 * ── Endpoints ──────────────────────────────────────────────────────────────
 *   GET    /health                 liveness, no browser started
 *   GET    /session                is the saved login still good?
 *   POST   /session/login/start    { phone }  → sends an OTP (login by API)
 *   POST   /session/login/verify   { otp }    → saves the session
 *   DELETE /session                forget the saved login
 *   POST   /orders                 place an order  ← the main one
 *   GET    /orders                 what this API has ordered
 *
 * ── Safety ─────────────────────────────────────────────────────────────────
 * Money moves only when BOTH hold:
 *   • the request body sets  "confirm": true   (default false ⇒ dry run that
 *     builds the cart, reports the real total, and pays nothing), and
 *   • the server was started with  ORDER_API_ALLOW_PAY=true.
 * `maxTotalPaise` is a hard ceiling, re-checked against the live checkout
 * total immediately before paying. Set ORDER_API_KEY to require an
 * `x-api-key` header — without it, anyone who can reach the port can spend
 * money on the linked account.
 *
 * ── Known Swiggy-web constraint ────────────────────────────────────────────
 * Checkout is gated behind a saved delivery address on the account. If there
 * is none for the resolved location, /orders fails fast with
 * `no_delivery_address` instead of stalling on a payment screen.
 */
import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OrderRequestSchema, rupees, type CartSummary, type OrderRequest } from '../core/types.js';
import { SwiggyAdapter } from '../adapters/swiggy.js';
import { SwiggyAppAdapter } from '../adapters/swiggy-app.js';
import { appiumReachable, type AppiumSession } from '../mobile/appium.js';
import {
  ItemUnresolvableError,
  NoDeliveryAddressError,
  RecipientUnsupportedError,
  SessionExpiredError,
} from '../adapters/adapter.js';

const SESSION_FILE = resolve(process.env.SWIGGY_SESSION_FILE ?? '.calibration/swiggy-auth.json');
const ORDER_LOG = resolve(process.env.ORDER_LOG_FILE ?? '.data/orders.jsonl');
const ALLOW_PAY = process.env.ORDER_API_ALLOW_PAY === 'true';
const API_KEY = process.env.ORDER_API_KEY ?? '';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const app = Fastify({ logger: true });
const adapter = new SwiggyAdapter();
/** Only used for orders that name a recipient — see writeRecipientAddress(). */
const appAdapter = new SwiggyAppAdapter();
const DEVICE = process.env.ANDROID_DEVICE ?? 'emulator-5554';

await app.register(cors, { origin: process.env.DASHBOARD_ORIGIN ?? true });

// ── Browser plumbing ───────────────────────────────────────────────────────

let browser: Browser | null = null;

async function getBrowser(): Promise<Browser> {
  // Headed by default, and that is not a debugging convenience: Swiggy sits
  // behind AWS WAF Bot Control and a headless browser gets a flat 403. On a
  // headless server, run this process under `xvfb-run`.
  browser ??= await chromium.launch({
    headless: process.env.HEADLESS === 'true',
    args: ['--disable-blink-features=AutomationControlled'],
  });
  return browser;
}

async function newContext(withSession: boolean): Promise<BrowserContext> {
  const b = await getBrowser();
  return b.newContext({
    ...(withSession ? { storageState: SESSION_FILE } : {}),
    userAgent: UA,
    viewport: { width: 1280, height: 900 },
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
  });
}

/** A context restored from the saved login. */
async function sessionContext(): Promise<BrowserContext> {
  if (!existsSync(SESSION_FILE)) {
    throw new HttpError(409, 'no_saved_session', `No saved login at ${SESSION_FILE} — run: npm run login`);
  }
  return newContext(true);
}

/**
 * Two browser contexts acting on the same Swiggy account at once look like
 * account sharing and can trip fraud checks — and worse, could double-order.
 * Every route that drives the site takes this lock.
 */
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// ── Errors & auth ──────────────────────────────────────────────────────────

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
    return reply
      .code(400)
      .send({ error: 'bad_request', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  }
  app.log.error(err);
  return reply.code(500).send({ error: 'internal', message: err.message });
});

app.addHook('onRequest', async (req) => {
  if (!API_KEY || req.url === '/health') return;
  if (req.headers['x-api-key'] !== API_KEY) throw new HttpError(401, 'unauthorized', 'bad or missing x-api-key');
});

// ── Session ────────────────────────────────────────────────────────────────

app.get('/health', async () => ({ ok: true, payEnabled: ALLOW_PAY, sessionPresent: existsSync(SESSION_FILE) }));

app.get('/session', async () =>
  exclusive(async () => {
    if (!existsSync(SESSION_FILE)) {
      return {
        sessionFile: SESSION_FILE,
        sessionPresent: false,
        loggedIn: false,
        canOrder: false,
        blockedBy: 'no_saved_session — run: npm run login',
      };
    }
    const ctx = await newContext(true);
    try {
      const loggedIn = await adapter.isSessionValid(ctx);
      return {
        sessionFile: SESSION_FILE,
        sessionPresent: true,
        loggedIn,
        canOrder: loggedIn && ALLOW_PAY,
        payEnabled: ALLOW_PAY,
        blockedBy: !loggedIn
          ? 'session_expired — run: npm run login'
          : ALLOW_PAY
            ? null
            : 'pay_disabled — start the server with ORDER_API_ALLOW_PAY=true',
      };
    } finally {
      await ctx.close();
    }
  }),
);

/**
 * Logging in over HTTP instead of the CLI. The OTP challenge spans two
 * requests but one browser context, so the pending context is held in memory
 * here — meaning this API must run as a single process.
 */
let pendingLogin: { ctx: BrowserContext; phone: string; expiresAt: number } | null = null;
const LOGIN_TTL_MS = 5 * 60_000;

app.post('/session/login/start', async (req) => {
  const { phone } = z.object({ phone: z.string().regex(/^\d{10}$/, 'must be 10 digits') }).parse(req.body);
  return exclusive(async () => {
    await pendingLogin?.ctx.close().catch(() => {});
    const ctx = await newContext(false);
    try {
      await adapter.requestOtp(ctx, phone);
    } catch (err) {
      await ctx.close();
      throw new HttpError(502, 'otp_failed', err instanceof Error ? err.message : String(err));
    }
    pendingLogin = { ctx, phone, expiresAt: Date.now() + LOGIN_TTL_MS };
    return { otpSent: true, phone, message: 'submit the SMS code to POST /session/login/verify' };
  });
});

app.post('/session/login/verify', async (req) => {
  const { otp } = z.object({ otp: z.string().regex(/^\d{4,6}$/, 'must be 4–6 digits') }).parse(req.body);
  return exclusive(async () => {
    const pending = pendingLogin;
    if (!pending || pending.expiresAt < Date.now()) {
      await pending?.ctx.close().catch(() => {});
      pendingLogin = null;
      throw new HttpError(410, 'no_pending_login', 'no live OTP challenge — POST /session/login/start again');
    }
    try {
      await adapter.submitOtp(pending.ctx, pending.phone, otp);
      mkdirSync(dirname(SESSION_FILE), { recursive: true });
      await pending.ctx.storageState({ path: SESSION_FILE });
      return { loggedIn: true, sessionFile: SESSION_FILE };
    } catch (err) {
      throw new HttpError(401, 'otp_rejected', err instanceof Error ? err.message : String(err));
    } finally {
      await pending.ctx.close().catch(() => {});
      pendingLogin = null;
    }
  });
});

app.delete('/session', async () => {
  const existed = existsSync(SESSION_FILE);
  if (existed) rmSync(SESSION_FILE);
  return { deleted: existed };
});

// ── Ordering ───────────────────────────────────────────────────────────────

/**
 * The public request body. Everything the bot needs to place one order:
 * where to deliver, which restaurant, which dishes, the spend ceiling, and
 * how to pay (COD by default).
 *
 *   {
 *     "address":    { "locality": "Kankarbagh, Patna", "flat": "Flat 3B, Sun Apartments",
 *                     "landmark": "near Malahi Pakri", "label": "Home" },
 *     "restaurant": "Domino's Pizza",
 *     "items":      [ { "name": "Sourdough Garlic Bread", "quantity": 1 } ],
 *     "maxTotal":   500,          // rupees; hard ceiling
 *     "payment":    "cod",
 *     "recipient":  { "name": "Anita Kumari", "phone": "9876543210" },
 *     "confirm":    true          // false ⇒ price it and stop
 *   }
 *
 * `confirm` is the difference between a quote and a purchase. It defaults to
 * false so a malformed or accidental call can never spend money.
 *
 * `recipient` is optional and turns the order into an "order for someone
 * else": the bot uses Swiggy's own receiver-details control, so that name and
 * number reach the restaurant and the rider instead of the account owner's.
 * The linked account still pays. If Swiggy will not accept the recipient, the
 * order FAILS (`recipient_unsupported`) rather than going out under the wrong
 * contact.
 */
const PlaceOrderSchema = OrderRequestSchema.omit({ items: true, maxTotalPaise: true, restaurantHint: true })
  .extend({
    platform: z.literal('swiggy').default('swiggy'),
    /** Restaurant to order from. `restaurantHint` also accepted. */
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
            notes: z.string().max(200).optional(),
          }),
        ]),
      )
      .min(1),
    /** Spend ceiling in rupees — friendlier than paise, which is also accepted. */
    maxTotal: z.number().positive().optional(),
    maxTotalPaise: z.number().int().positive().optional(),
    payment: z.enum(['cod', 'wallet']).default('cod'),
    /**
     * Who the food is for, when that is not the account owner. The phone is
     * accepted as typed — "+91 98765 43210", "098765-43210" — and normalised
     * to the ten digits Swiggy's field takes.
     */
    recipient: z
      .object({
        name: z.string().min(2).max(60),
        phone: z.string(),
      })
      .optional(),
    confirm: z.boolean().default(false),
  })
  .transform((b, ctx) => {
    const maxTotalPaise = b.maxTotalPaise ?? (b.maxTotal !== undefined ? Math.round(b.maxTotal * 100) : undefined);
    if (!maxTotalPaise) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'maxTotal (rupees) or maxTotalPaise is required' });
      return z.NEVER;
    }
    const restaurantHint = b.restaurant ?? b.restaurantHint;
    const items = b.items.map((i) =>
      typeof i === 'string'
        ? { query: i, quantity: 1 }
        : { query: (i.name ?? i.query)!, quantity: i.quantity, notes: i.notes },
    );
    if (items.some((i) => !i.query)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'each item needs a "name"' });
      return z.NEVER;
    }
    let recipient: OrderRequest['recipient'];
    if (b.recipient) {
      // Keep the last ten digits: "+91 98765 43210" and "098765 43210" are the
      // same number, and Swiggy's field only takes the bare ten.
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
    return {
      confirm: b.confirm,
      order: {
        platform: b.platform,
        restaurantHint,
        items,
        maxTotalPaise,
        address: b.address,
        payment: b.payment,
        recipient,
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
  error?: string;
}

function logOrder(rec: OrderRecord) {
  mkdirSync(dirname(ORDER_LOG), { recursive: true });
  appendFileSync(ORDER_LOG, `${JSON.stringify(rec)}\n`);
}

let seq = 0;
const nextId = () => `ord_${Date.now().toString(36)}_${(seq++).toString(36)}`;

/**
 * Put the recipient's address on the account, using the Swiggy ANDROID APP.
 *
 * This is step one of an order for someone else, and it has to be the app:
 * the website has no receiver-details control anywhere, while the app's
 * address form does ("Use my account details" → off → Receiver name/number).
 * The address book is server-side, so what the app writes is what web
 * checkout offers a moment later, and what the order is delivered to.
 *
 * A repeat order for the same person reuses the address already saved for
 * them rather than adding another one (see selectExisting).
 */
async function writeRecipientAddress(order: OrderRequest): Promise<void> {
  const recipient = order.recipient;
  if (!recipient) return;

  if (!(await appiumReachable())) {
    throw new HttpError(
      503,
      'appium_down',
      'Ordering for someone else needs the Swiggy app: start the emulator and Appium first. ' +
        '(The website cannot set a delivery contact.)',
    );
  }

  let session: AppiumSession | null = null;
  try {
    session = await appAdapter.openSession(DEVICE);
    const label = await appAdapter.saveRecipientAddress(session, order.address, recipient);
    app.log.info({ recipient: recipient.name, label }, 'recipient address written via the Swiggy app');
  } catch (err) {
    if (err instanceof RecipientUnsupportedError) {
      throw new HttpError(422, 'recipient_unsupported', err.message);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/device.*not found|no devices|offline/i.test(msg)) {
      throw new HttpError(503, 'device_offline', `No device ${DEVICE} — start the emulator`);
    }
    throw new HttpError(502, 'recipient_address_failed', msg);
  } finally {
    await session?.quit();
  }
}

app.post('/orders', async (req, reply) => {
  const { confirm, order } = PlaceOrderSchema.parse(req.body);
  const id = nextId();

  return exclusive(async () => {
    const ctx = await sessionContext();
    try {
      if (!(await adapter.isSessionValid(ctx))) {
        throw new HttpError(409, 'session_expired', 'The saved Swiggy login is no longer valid — run: npm run login');
      }

      // Recipient first, before anything is searched: the address decides
      // which restaurants exist, and the contact has to be on it before the
      // cart is priced against it.
      await writeRecipientAddress(order);

      let cart: CartSummary;
      try {
        cart = await adapter.buildCart(ctx, order);
      } catch (err) {
        if (err instanceof ItemUnresolvableError) {
          throw new HttpError(422, 'item_unresolvable', err.message, { query: err.query });
        }
        if (err instanceof SessionExpiredError) throw new HttpError(409, 'session_expired', err.message);
        if (err instanceof NoDeliveryAddressError) throw new HttpError(409, 'no_delivery_address', err.message);
        if (err instanceof RecipientUnsupportedError) {
          throw new HttpError(422, 'recipient_unsupported', err.message);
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
        // The authoritative figure: Swiggy applies offers at bill level, so
        // the items do NOT sum to this.
        total: rupees(cart.totalPaise),
        totalPaise: cart.totalPaise,
        cap: rupees(order.maxTotalPaise),
        overBudget,
        // Echoed back so the caller can see, before confirming, whose name and
        // number the order will carry.
        deliverTo: order.recipient
          ? { name: order.recipient.name, phone: order.recipient.phone }
          : 'account owner',
      };

      if (!confirm) {
        logOrder({ id, at: new Date().toISOString(), status: 'quoted', restaurant: view.restaurant, items: view.items, total: view.total, recipient: order.recipient });
        return reply.code(200).send({
          id,
          status: 'quoted',
          paid: false,
          message: 'Cart built and priced. Re-send with "confirm": true to actually order.',
          cart: view,
        });
      }
      if (overBudget) throw new HttpError(409, 'over_budget', `Total ${view.total} exceeds cap ${view.cap}`, { cart: view });
      if (!ALLOW_PAY) {
        throw new HttpError(403, 'pay_disabled', 'Start the server with ORDER_API_ALLOW_PAY=true to let it pay', {
          cart: view,
        });
      }

      const placed = await adapter.placeOrder(ctx, order).catch((err) => {
        if (err instanceof RecipientUnsupportedError) {
          // Raised before the pay button is touched, so nothing was ordered.
          throw new HttpError(422, 'recipient_unsupported', err.message, { cart: view });
        }
        throw err;
      });
      logOrder({
        id,
        at: new Date().toISOString(),
        status: 'placed',
        restaurant: view.restaurant,
        items: view.items,
        total: rupees(placed.totalPaise),
        platformOrderId: placed.platformOrderId,
        recipient: order.recipient,
      });
      return reply.code(201).send({
        id,
        status: 'placed',
        paid: true,
        platformOrderId: placed.platformOrderId,
        total: rupees(placed.totalPaise),
        cart: view,
      });
    } catch (err) {
      // A failure after placeOrder started is the dangerous case: log it so
      // there is a record even if we never saw the confirmation screen.
      if (err instanceof HttpError && err.code !== 'over_budget' && err.code !== 'pay_disabled') {
        logOrder({ id, at: new Date().toISOString(), status: 'failed', error: `${err.code}: ${err.message}` });
      } else if (!(err instanceof HttpError)) {
        logOrder({ id, at: new Date().toISOString(), status: 'failed', error: String(err) });
      }
      throw err;
    } finally {
      await ctx.close();
    }
  });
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

const port = Number(process.env.ORDER_API_PORT ?? 3003);
app.listen({ port, host: '0.0.0.0' }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
