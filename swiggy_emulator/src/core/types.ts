import { z } from 'zod';

/**
 * Where the food goes.
 *
 * Swiggy splits an address in two: the map pin, geocoded from `locality`, and
 * the details typed into the save-address form. The pin decides which
 * restaurants exist at all; the form is what the rider actually reads.
 */
export const DeliveryAddressSchema = z.object({
  /** Locality the app geocodes, e.g. "Kankarbagh, Patna". Decides which
   *  restaurants exist at all, so it is applied before anything is searched. */
  locality: z.string().min(3),
  /** Door / Flat No. Swiggy will not save an address without it. */
  flat: z.string().min(1),
  /** Area / street. Swiggy prefills it from the map pin; this overrides it. */
  area: z.string().optional(),
  landmark: z.string().optional(),
  /** Swiggy's own tabs. "Other" additionally accepts a free-text name. */
  label: z.enum(['Home', 'Work', 'Other']).default('Home'),
  customLabel: z.string().max(40).optional(),
});

export type DeliveryAddress = z.infer<typeof DeliveryAddressSchema>;

/** One restaurant as it appears on the delivery home screen. */
export interface NearbyRestaurant {
  name: string;
  /** e.g. "4.4" — as shown, not parsed, since Swiggy may show none. */
  rating: string | null;
  /** e.g. "25–30 mins". */
  eta: string | null;
  /** e.g. "55% OFF select items". */
  offer: string | null;
}

/**
 * Who the food is actually for, when that is not the account owner.
 *
 * Swiggy delivers to the contact stored on the saved address, which by
 * default is whoever signed in — their name and number go to the restaurant
 * and the rider. Setting this makes the bot use Swiggy's own "order for
 * someone else" / receiver-details control on the address sheet, so the
 * recipient gets the call and the food. The linked account still pays.
 */
export const RecipientSchema = z.object({
  /** Name shown to the restaurant and rider. */
  name: z.string().min(2).max(60),
  /** 10-digit Indian mobile the rider will call. */
  phone: z.string().regex(/^\d{10}$/, 'must be a 10-digit mobile number'),
});

export type Recipient = z.infer<typeof RecipientSchema>;

/**
 * The payment methods a bot can actually complete on its own.
 *
 * `swiggy_money` is Swiggy's prepaid in-app wallet ("Swiggy Money"). It is the
 * one *prepaid* option that works unattended: the balance already sits with
 * Swiggy, so spending it needs no bank, no CVV and no 3DS OTP. Everything else
 * on the payment screen — cards, netbanking, UPI collect — requires a factor
 * that arrives on the account owner's phone, which is why they are not offered
 * here rather than being attempted and failing halfway through a checkout.
 */
export const PaymentMethodSchema = z.enum(['cod', 'swiggy_money']);
export type PaymentMethod = z.infer<typeof PaymentMethodSchema>;

/** What the user sees this method called in the app. */
export const PAYMENT_LABEL: Record<PaymentMethod, string> = {
  cod: 'Pay on delivery',
  swiggy_money: 'Swiggy Money',
};

/**
 * Accept the loose spellings a caller is likely to send ("wallet", "Swiggy
 * Money", "swiggy-money") and return the canonical method, or null if it is
 * something this bot cannot drive.
 */
export function normalisePaymentMethod(raw: string): PaymentMethod | null {
  const v = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (['cod', 'cash', 'cashondelivery', 'payondelivery'].includes(v)) return 'cod';
  if (['swiggymoney', 'swiggycredits', 'wallet', 'money'].includes(v)) {
    return 'swiggy_money';
  }
  return null;
}

export const OrderRequestSchema = z.object({
  restaurantHint: z.string().min(2).optional(),
  items: z
    .array(
      z.object({
        query: z.string().min(2),
        quantity: z.number().int().min(1).max(10).default(1),
      }),
    )
    .min(1),
  /** Hard ceiling in paise. The order aborts if the live total exceeds this. */
  maxTotalPaise: z.number().int().positive(),
  address: DeliveryAddressSchema,
  /**
   * Ordering on someone else's behalf. Omit and the delivery contact stays the
   * account owner's; set it and the order goes out under this name and number.
   */
  recipient: RecipientSchema.optional(),
  /**
   * How to pay. Only two methods work unattended — see the README on RBI's
   * additional-factor mandate, which makes any card or netbanking payment
   * require a CVV and a 3DS OTP that no bot can supply.
   *
   *   cod           cash (or the rider's UPI) on delivery — nothing is charged now
   *   swiggy_money  the in-app prepaid wallet — charged immediately, no OTP,
   *                 because the money is already inside Swiggy
   */
  payment: PaymentMethodSchema.default('cod'),
});

export type OrderRequest = z.infer<typeof OrderRequestSchema>;

export interface ResolvedItem {
  query: string;
  matchedName: string;
  pricePaise: number;
  quantity: number;
  /** 0..1 confidence that matchedName is what the user meant. */
  confidence: number;
}

export interface CartSummary {
  restaurantName: string;
  items: ResolvedItem[];
  subtotalPaise: number;
  /** Delivery fee + taxes, i.e. everything not in subtotal. */
  feesPaise: number;
  totalPaise: number;
}

export interface PlacedOrder {
  platformOrderId: string;
  totalPaise: number;
  /** How it was actually paid — not merely what was requested. */
  paymentMethod: PaymentMethod;
  /**
   * Wallet balance read off the payment screen immediately BEFORE paying, when
   * the wallet was used. Kept because it is the only record of what the balance
   * was at the moment of the charge.
   */
  walletBalancePaise?: number;
}

export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

/** Parse "₹1,234" / "1234.50" into paise. */
export function parsePaise(text: string): number {
  const n = Number(text.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Unparseable price: ${JSON.stringify(text)}`);
  return Math.round(n * 100);
}

/**
 * The first rupee amount in a string, in paise, or null if there is none.
 *
 * Unlike `parsePaise` this tolerates zero, because "₹0" is a perfectly real
 * wallet balance and the correct response to it is "not enough money", not an
 * "unparseable price" crash. It also reads an amount out of a longer line
 * ("Swiggy Money · Balance ₹120"), which is how the wallet row is rendered.
 */
export function parseAmountPaise(text: string): number | null {
  const m = text.match(/(?:₹|rs\.?)\s*([\d,]+(?:\.\d+)?)/i) ?? text.match(/^\s*([\d,]+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

const tokens = (s: string) =>
  s
    .toLowerCase()
    // "non veg" / "non-veg" is ONE concept; splitting it leaves a bare "veg"
    // token that matches vegetarian dishes.
    .replace(/non[\s-]*veg(etarian)?/g, 'nonveg')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/**
 * Words that decide what you are actually eating. If the request names one of
 * these and the candidate names a *different* one, it is the wrong dish — no
 * matter how similar the rest of the name is.
 *
 * This exists because plain token overlap scored "Tandoori Loaded Chicken
 * Taco" as a 0.75 match for "Tandoori Loaded Veg Taco" — three of four words
 * agree. Serving non-veg to someone who asked for veg is not a near miss; in
 * India it is a dietary and religious violation, and no confidence threshold
 * makes it acceptable.
 */
const DIET_MARKERS = new Set([
  'veg', 'nonveg', 'vegan', 'paneer', 'mushroom', 'corn', 'soya', 'tofu',
  'chicken', 'mutton', 'lamb', 'beef', 'pork', 'prawn', 'shrimp', 'fish', 'egg',
]);

/**
 * True when the request and the candidate name different diet markers. The
 * request naming none is not a conflict — the user simply didn't specify.
 */
export function dietConflict(query: string, candidate: string): boolean {
  const q = new Set(tokens(query).filter((t) => DIET_MARKERS.has(t)));
  if (q.size === 0) return false;
  const c = new Set(tokens(candidate).filter((t) => DIET_MARKERS.has(t)));
  if (c.size === 0) return false;
  for (const t of q) if (c.has(t)) return false; // some marker agrees
  return true;
}

/**
 * Symmetric token overlap (F1), so words the candidate has but the request
 * does not are penalised too — one-directional coverage rates "Chicken Pizza"
 * a perfect match for "Pizza".
 *
 * Crude, but predictable, and predictability matters more than cleverness
 * when a bad match means someone is charged for food they didn't want.
 * `dietConflict` is the hard gate; this only ranks what survives it.
 */
export function score(query: string, candidate: string): number {
  const q = tokens(query);
  const c = tokens(candidate);
  if (q.length === 0 || c.length === 0) return 0;
  const cs = new Set(c);
  const hits = q.filter((t) => cs.has(t)).length;
  if (hits === 0) return 0;
  const precision = hits / q.length;
  const recall = hits / c.length;
  return (2 * precision * recall) / (precision + recall);
}

/** Below this we refuse to guess and fail the order instead. */
export const MIN_CONFIDENCE = 0.6;

export class SessionExpiredError extends Error {
  constructor() {
    super('Swiggy session expired; run the login again');
    this.name = 'SessionExpiredError';
  }
}

export class ItemUnresolvableError extends Error {
  constructor(readonly query: string) {
    super(`Could not confidently match "${query}" on the menu`);
    this.name = 'ItemUnresolvableError';
  }
}

/**
 * The order named a recipient, but Swiggy's receiver-details control could not
 * be found or would not take them.
 *
 * A hard failure on purpose: falling back to the account owner's contact would
 * send someone else's food out under the wrong name, and the rider would call
 * the wrong person.
 */
export class RecipientUnsupportedError extends Error {
  constructor(detail: string) {
    super(`Could not set the delivery contact to the requested recipient: ${detail}`);
    this.name = 'RecipientUnsupportedError';
  }
}

/**
 * The requested payment method could not be used — the wallet is missing from
 * the payment screen, holds too little, or could not be confirmed as selected.
 *
 * Raised BEFORE anything is committed, so nothing was ordered and nothing was
 * charged. Deliberately never falls back to cash on delivery: someone who asked
 * to spend wallet balance has not agreed to owe a rider cash at their door, and
 * silently switching the method would also skip the caller's own budgeting.
 */
export class PaymentUnavailableError extends Error {
  constructor(
    readonly method: PaymentMethod,
    detail: string,
    /** Wallet balance in paise when that is what the problem was. */
    readonly balancePaise?: number,
  ) {
    super(`Cannot pay with ${PAYMENT_LABEL[method]}: ${detail}`);
    this.name = 'PaymentUnavailableError';
  }
}

/** The app detected instrumentation/tampering, or refused to authenticate. */
export class AttestationBlockedError extends Error {
  constructor(detail: string) {
    super(`Swiggy rejected this device: ${detail}`);
    this.name = 'AttestationBlockedError';
  }
}
