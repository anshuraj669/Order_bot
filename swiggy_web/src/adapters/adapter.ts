import type { BrowserContext } from 'playwright';
import type { CartSummary, OrderRequest, PlacedOrder } from '../core/types.js';

/**
 * Every platform driver implements this. orderBot drives the platforms'
 * **websites** with Playwright, so a session is simply a BrowserContext
 * restored from that user's saved cookies.
 *
 * The split between buildCart and placeOrder is the safety boundary:
 * buildCart is idempotent and free to retry, placeOrder spends money and is
 * called at most once per order row.
 */
export interface PlatformAdapter {
  readonly platform: 'swiggy' | 'zomato';

  /** Step 1 of linking: submit the phone number so the platform SMSes an OTP. */
  requestOtp(ctx: BrowserContext, phone: string): Promise<{ challengeId: string }>;

  /** Step 2 of linking: submit the OTP the user supplied. */
  submitOtp(ctx: BrowserContext, challengeId: string, otp: string): Promise<void>;

  /** Cheap check that the session is still logged in. */
  isSessionValid(ctx: BrowserContext): Promise<boolean>;

  /**
   * Resolve the request against live menus and fill the cart. Must NOT confirm
   * payment. Leaves the session parked on the checkout screen.
   */
  buildCart(ctx: BrowserContext, req: OrderRequest): Promise<CartSummary>;

  /** Confirm and pay. Spends money. Called once, never auto-retried. */
  placeOrder(ctx: BrowserContext, req: OrderRequest): Promise<PlacedOrder>;
}

export class SessionExpiredError extends Error {
  constructor() {
    super('Platform session expired; user must re-link their account');
    this.name = 'SessionExpiredError';
  }
}

export class ItemUnresolvableError extends Error {
  constructor(public readonly query: string) {
    super(`Could not confidently match "${query}" on the menu`);
    this.name = 'ItemUnresolvableError';
  }
}

/**
 * The order named a recipient, but Swiggy's "Ordering for someone else?"
 * control could not be found or would not take the details.
 *
 * This is a hard failure on purpose: falling back to the account owner's
 * contact would send a stranger's food out under the wrong name and number,
 * and the rider would call the wrong person.
 */
export class RecipientUnsupportedError extends Error {
  constructor(detail: string) {
    super(`Could not set the delivery contact to the requested recipient: ${detail}`);
    this.name = 'RecipientUnsupportedError';
  }
}

/** Swiggy web gates checkout until the account has a usable delivery address. */
export class NoDeliveryAddressError extends Error {
  constructor() {
    super(
      'Swiggy has no usable delivery address for this location — add one on the account first',
    );
    this.name = 'NoDeliveryAddressError';
  }
}
