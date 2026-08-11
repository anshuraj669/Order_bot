export type Platform = 'swiggy' | 'zomato';

export interface Link {
  id: string;
  platform: Platform;
  linkedAt: string;
  lastOkAt: string;
  expiredAt: string | null;
}

export interface Me {
  user: { id: string; email: string };
  links: Link[];
}

export interface ResolvedItem {
  query: string;
  matchedName: string;
  pricePaise: number;
  quantity: number;
  confidence: number;
}

export interface Cart {
  restaurantName: string;
  items: ResolvedItem[];
  subtotalPaise: number;
  feesPaise: number;
  totalPaise: number;
  etaMinutes: number | null;
}

export interface OrderEvent {
  id: string;
  from: string | null;
  to: string;
  detail: unknown;
  at: string;
}

export interface Order {
  id: string;
  state: OrderState;
  request: {
    platform: Platform;
    restaurantHint?: string;
    items: Array<{ query: string; quantity: number }>;
    maxTotalPaise: number;
    payment: 'cod' | 'wallet';
  };
  cart: Cart | null;
  platformOrderId?: string | null;
  totalPaise: number | null;
  failureReason: string | null;
  createdAt: string;
  events?: OrderEvent[];
}

export type OrderState =
  | 'queued'
  | 'session_check'
  | 'session_expired'
  | 'resolving_menu'
  | 'cart_built'
  | 'awaiting_price_check'
  | 'placing'
  | 'placed'
  | 'failed'
  | 'aborted_over_budget'
  | 'cancelled';

/** Ordered as the worker walks them — drives the progress timeline. */
export const HAPPY_PATH: OrderState[] = [
  'queued',
  'session_check',
  'resolving_menu',
  'cart_built',
  'awaiting_price_check',
  'placing',
  'placed',
];

export const TERMINAL: ReadonlySet<OrderState> = new Set([
  'session_expired',
  'placed',
  'failed',
  'aborted_over_budget',
  'cancelled',
]);

export const STATE_LABEL: Record<OrderState, string> = {
  queued: 'Queued',
  session_check: 'Checking your account',
  session_expired: 'Account needs re-linking',
  resolving_menu: 'Reading the menu',
  cart_built: 'Cart filled',
  awaiting_price_check: 'Checking the total',
  placing: 'Placing the order',
  placed: 'Order placed',
  failed: 'Failed',
  aborted_over_budget: 'Stopped — over your cap',
  cancelled: 'Cancelled',
};

export type Tone = 'pending' | 'good' | 'bad' | 'warn';

export const STATE_TONE: Record<OrderState, Tone> = {
  queued: 'pending',
  session_check: 'pending',
  session_expired: 'warn',
  resolving_menu: 'pending',
  cart_built: 'pending',
  awaiting_price_check: 'pending',
  placing: 'pending',
  placed: 'good',
  failed: 'bad',
  aborted_over_budget: 'warn',
  cancelled: 'warn',
};
