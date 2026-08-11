import { z } from 'zod';

export type Platform = 'swiggy' | 'zomato';

/**
 * What the user asks for. Deliberately loose: a dish name plus optional
 * restaurant. Resolution to a real menu item happens inside the adapter,
 * against the live menu, at order time.
 */
/**
 * Where the food goes.
 *
 * Swiggy splits an address in two: the *pin* (a locality it geocodes, which
 * also decides which restaurants exist at all) and the *details* typed into
 * the save-address form. `locality` drives the first, the rest fill the second.
 * If the account already has a saved address whose text matches `label`, that
 * one is reused instead of creating a duplicate.
 */
export const DeliveryAddressSchema = z.object({
  /** Locality Swiggy should geocode, e.g. "Kankarbagh, Patna". */
  locality: z.string().min(3),
  /** Door / Flat No. — Swiggy requires this before it will save. */
  flat: z.string().min(1),
  /** Area / street. Swiggy prefills it from the pin; this overrides it. */
  area: z.string().optional(),
  landmark: z.string().optional(),
  /** Swiggy's own tabs. "Other" additionally accepts a free-text name. */
  label: z.enum(['Home', 'Work', 'Other']).default('Home'),
  customLabel: z.string().max(40).optional(),
});

export type DeliveryAddress = z.infer<typeof DeliveryAddressSchema>;

/**
 * Who the food is actually for, when that is not the account owner.
 *
 * Swiggy delivers to the *contact saved on the address*, and by default that
 * is whoever linked the account — their name and number go to the restaurant
 * and the rider. When this is set, the bot uses Swiggy's own "Ordering for
 * someone else?" control so the recipient gets the call, the OTP and the food.
 *
 * The order is still paid for by the linked account; only the delivery
 * contact changes.
 */
export const RecipientSchema = z.object({
  /** Name shown to the restaurant and rider. */
  name: z.string().min(2).max(60),
  /** 10-digit Indian mobile the rider will call. */
  phone: z.string().regex(/^\d{10}$/, 'must be a 10-digit mobile number'),
});

export type Recipient = z.infer<typeof RecipientSchema>;

export const OrderRequestSchema = z.object({
  platform: z.enum(['swiggy', 'zomato']).default('swiggy'),
  /** Restaurant to order from, matched against search results near the address. */
  restaurantHint: z.string().min(2).optional(),
  items: z
    .array(
      z.object({
        query: z.string().min(2),
        quantity: z.number().int().min(1).max(10).default(1),
        /** Free-text customisations, e.g. "no onion". Best-effort. */
        notes: z.string().max(200).optional(),
      }),
    )
    .min(1),
  /** Hard ceiling in paise. The order aborts if the live total exceeds this. */
  maxTotalPaise: z.number().int().positive(),
  /** Full delivery address. Required to reach payment — Swiggy gates on it. */
  address: DeliveryAddressSchema,
  /**
   * Ordering on someone else's behalf. Omit and the delivery contact stays the
   * account owner's; set it and the order goes out under this name and number.
   */
  recipient: RecipientSchema.optional(),
  payment: z.enum(['cod', 'wallet']).default('cod'),
});

export type OrderRequest = z.infer<typeof OrderRequestSchema>;

/**
 * Order lifecycle. Every transition is written to the audit log before the
 * side effect that causes it, so a crashed worker never leaves us unsure
 * whether money was spent.
 */
export type OrderState =
  | 'queued'
  | 'session_check'
  | 'session_expired' // needs user re-link; terminal until relinked
  | 'resolving_menu'
  | 'cart_built'
  | 'awaiting_price_check'
  | 'placing'
  | 'placed'
  | 'failed'
  | 'aborted_over_budget'
  | 'cancelled';

export const TERMINAL_STATES: ReadonlySet<OrderState> = new Set([
  'session_expired',
  'placed',
  'failed',
  'aborted_over_budget',
  'cancelled',
]);

/** States after which a retry could double-charge. Never auto-retry these. */
export const UNSAFE_TO_RETRY: ReadonlySet<OrderState> = new Set(['placing', 'placed']);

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
  /** Delivery fee + taxes + surge, i.e. everything not in subtotal. */
  feesPaise: number;
  totalPaise: number;
  etaMinutes: number | null;
}

export interface PlacedOrder {
  platformOrderId: string;
  totalPaise: number;
  etaMinutes: number | null;
}

export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
