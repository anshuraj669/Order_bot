import type { BrowserContext, Locator, Page } from 'playwright';
import { rupees } from '../core/types.js';
import type {
  CartSummary,
  DeliveryAddress,
  OrderRequest,
  PlacedOrder,
  Recipient,
  ResolvedItem,
} from '../core/types.js';
import {
  ItemUnresolvableError,
  NoDeliveryAddressError,
  RecipientUnsupportedError,
  SessionExpiredError,
  type PlatformAdapter,
} from './adapter.js';

/**
 * Swiggy has no public ordering API, so this drives the web app.
 *
 * Everything here was calibrated against the live site (see
 * `tools/calibrate-swiggy.ts`, which re-verifies it after any redesign).
 * Four site behaviours dictate the shape of this file:
 *
 *  1. AWS WAF Bot Control serves a JS challenge on first load. A headless
 *     browser gets a hard 403; a real headed one solves it in a few seconds.
 *     Hence `waitForRender` before touching any DOM, and headed browsers in
 *     `vault/sessions.ts`.
 *  2. Nothing renders until a delivery location is set, and the autocomplete
 *     only reacts to genuine keystrokes — `fill()` is silently useless.
 *  3. Dishes on offer render two prices; the struck-through one comes FIRST
 *     in the DOM. Reading the wrong one overstates the cart and corrupts the
 *     budget check, so price extraction goes by computed style, not order.
 *  4. Over half of dishes are "Customisable": ADD opens a modal that must be
 *     confirmed. Each dish also carries a hidden second ADD button that can
 *     never be clicked, so the real one is found by hit-testing.
 *
 * Class names are hashed styled-components (`sc-gLopFJ`) and churn on every
 * deploy — only `data-testid`, element type and visible text are anchored on.
 */
const SEL = {
  // --- verified against the live site ---
  loginButton: 'a:has-text("Sign In"), a:has-text("Login")',
  phoneInput: 'input#mobile, input[name="mobile"], input[type="tel"]',
  loginSubmit: 'a:has-text("Login"), button:has-text("Login"), button:has-text("Continue")',
  otpInput: 'input#otp, input[name="otp"], input[autocomplete="one-time-code"]',
  otpSubmit: 'a:has-text("Verify"), button:has-text("Verify"), button:has-text("Continue")',
  locationInput: 'input#location, input[placeholder*="delivery location" i], input[placeholder*="area, street" i]',
  /** Header control that reopens the location picker once one is set. */
  locationWidget: '[data-testid="address-name"], header [class*="icon-caret"], header span:has-text("Other")',
  // Autocomplete rows are `div[role="button"]` inside the dropdown (verified
  // 2026-08-06; the hashed class of the day was `_2BgUI`). `li` is kept for
  // older builds — the header's nav is also `li`, so candidates are filtered
  // to what is actually inside the viewport before anything is clicked.
  locationSuggestion:
    '[data-testid="autocomplete-suggestion"], div[role="button"], div[class*="_1TmR"], li',
  searchInput: 'input[placeholder="Search for restaurants and food"]',
  restaurantsTab: '[data-testid="search-tab-Restaurants"]',
  restaurantCard: '[data-testid="resturant-card-anchor-container"]', // Swiggy's own typo
  restaurantName: '[data-testid="resturant-card-name"]',
  menuItem: '[data-testid="normal-dish-item"]',
  // Swiggy's 2026 menu redesign moved the dish name from <h4> to <h3>; h4 is
  // kept as a fallback so an older/A-B-tested layout still resolves.
  menuItemName: 'h3, h4',
  // 2026 markup: the label is title-case "Add" (has-text is case-insensitive,
  // so this still matches both). A row renders the add control AND a quantity
  // stepper, showing one or the other — `stepperPlus` is that stepper's "+".
  /** Opens the in-menu dish search; its input is the reliable confirmation. */
  menuSearchInput: 'input[placeholder*="Search in" i]',
  addButton: 'button:has-text("ADD")',
  stepperPlus: 'button[class*="add-button-right-container"]',
  customiseModal: '[role="dialog"]',
  customiseConfirm: 'button:has-text("Add Item to cart")',
  cartButton: '[data-testid="cart-button"], a[href="/checkout"]',
  accountMenu: '[data-testid="account-menu"], a[href*="/my-account"]',

  // --- verified on the logged-in checkout page ---
  // Checkout carries NO data-testid attributes at all, so these anchor on
  // visible text. The total is read structurally by readTotalPaise() below.
  checkoutHeader: 'text=/SECURE CHECKOUT/i',
  addressGate: 'text=/Add a delivery address/i',
  addNewAddress: 'text=/^ADD NEW$/i',
  emptyCart: 'text=/Your cart is empty|Cart Empty/i',

  // --- the save-address form (verified 2026-07-31) ---
  // Real ids, unlike everything else on checkout. #area is prefilled from the
  // map pin; #annotation only appears once the "Other" label is chosen.
  addrFlat: 'input#building',
  addrArea: 'input#area',
  addrLandmark: 'input#landmark',
  addrCustomLabel: 'input#annotation',
  addrSave: 'text=/SAVE ADDRESS & PROCEED/i',
  savedAddressCard: 'text=/DELIVER HERE/i',

  // --- NOT VERIFIED: only render once a delivery address is selected ---
  payButton: 'text=/PROCEED TO PAY/i',
  codOption: 'text=/Cash on Delivery|Pay on Delivery/i',
  walletOption: 'text=/Swiggy Money/i',
  placeOrderButton: 'text=/PLACE ORDER/i',
  orderConfirmation: '[data-testid="order-id"]',
} as const;

const BASE = 'https://www.swiggy.com';

/** Below this we refuse to guess and fail the order instead. */
const MIN_CONFIDENCE = 0.6;

function parsePaise(text: string): number {
  const n = Number(text.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Unparseable price: ${JSON.stringify(text)}`);
  return Math.round(n * 100);
}

/**
 * Token overlap. Crude, but predictable — and predictability matters more
 * than cleverness when a bad match means the user is charged for wrong food.
 */
function score(query: string, candidate: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  const q = norm(query);
  const c = new Set(norm(candidate));
  if (q.length === 0) return 0;
  return q.filter((t) => c.has(t)).length / q.length;
}

/**
 * Does `text` (already lower-cased) name the recipient? The phone is the
 * strong signal; Swiggy sometimes masks it, so a trailing fragment counts too.
 */
function mentionsRecipient(text: string, recipient: Recipient): boolean {
  if (text.includes(recipient.phone)) return true;
  if (text.includes(recipient.phone.slice(-4))) return true;
  return text.includes(recipient.name.toLowerCase());
}

/**
 * Swiggy WEB adapter — the single ordering path in orderBot.
 *
 * Takes a Playwright BrowserContext restored from the user's saved login.
 */
export class SwiggyAdapter implements PlatformAdapter {
  readonly platform = 'swiggy' as const;

  /**
   * The recipient phone whose saved address this run selected on checkout, if
   * any. placeOrder's final check prefers what the page shows; Swiggy prints
   * the receiver's NAME on the address card but not their number, so this is
   * the corroborating evidence. One order runs at a time (the API serialises
   * on a lock), so a single field is enough.
   */
  private recipientOnAddress: string | null = null;

  /** Item sum from the last buildCart, so placeOrder can sanity-check the bill. */
  private lastSubtotalPaise = 0;

  /**
   * Step tracing. Browser automation fails in ways a stack trace cannot
   * explain — "unresolvable" usually means the page was in a different state
   * than assumed. Set SWIGGY_DEBUG=1 to watch the menu walk.
   */
  private readonly debug = process.env.SWIGGY_DEBUG === '1';
  private trace(msg: string) {
    if (this.debug) console.error(`  [swiggy-web] ${msg}`);
  }

  /**
   * The WAF challenge replaces the document after its JS runs, so any DOM
   * read before this resolves sees an empty page.
   */
  private async waitForRender(page: Page) {
    await page
      // NB the `undefined`: waitForFunction's second parameter is the ARG
      // passed to the predicate, not options. Without it the options object
      // was being handed to the page function and the intended 90s quietly
      // became Playwright's 30s default — which a slow WAF challenge loses.
      .waitForFunction(() => document.body.innerText.length > 500, undefined, { timeout: 90_000 })
      .catch(() => {
        throw new Error('Swiggy never rendered — WAF challenge unsolved (is the browser headed?)');
      });
  }

  /**
   * Point the delivery pin at `location`. Swiggy shows no restaurants until
   * this is set, and which restaurants exist depends on it — so the order's
   * address drives it rather than whatever the session last used.
   *
   * On a fresh session the input is on the page; on a session that already has
   * a location, it lives behind the header's address widget.
   */
  private async ensureLocation(page: Page, location: string) {
    let input = page.locator(SEL.locationInput).first();

    if (!(await input.count())) {
      // Already located. If it's already the right place, leave it alone —
      // re-picking it just risks moving the pin.
      const header = ((await page.locator('header').first().innerText().catch(() => '')) ?? '').toLowerCase();
      const primary = location.split(',')[0]!.trim().toLowerCase();
      if (header.includes(primary)) return;

      const widget = page.locator(SEL.locationWidget).first();
      if (!(await widget.count())) return; // no way to change it; use what's set
      await widget.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2500);
      input = page.locator(SEL.locationInput).first();
      if (!(await input.count())) return;
    }

    await input.click();
    await input.fill('');
    // Genuine keystrokes: the autocomplete ignores programmatic value changes.
    await input.pressSequentially(location, { delay: 90 });
    await page.waitForTimeout(3500);

    const primary = location.split(',')[0]!.trim();
    const pick = await this.pickSuggestion(page, primary);
    if (!pick) throw new Error(`No Swiggy location suggestion for "${location}"`);
    await pick.click({ force: true });
    await page.waitForTimeout(4500);
  }

  /**
   * The dropdown row to click for `primary`.
   *
   * Two traps here, both of which have silently set the wrong delivery pin:
   *
   *  - The suggestion selector also matches the header nav, whose items sit
   *    at a negative y. Playwright still calls those "visible", and clicking
   *    one fails with "outside of the viewport" — or worse, succeeds. So a
   *    candidate must have a box actually inside the viewport.
   *  - "Use my current location" is the first row in the dropdown and looks
   *    like any other. Taking it would pin the order to the *server's* IP
   *    location, so it is excluded outright.
   */
  private async pickSuggestion(page: Page, primary: string): Promise<Locator | null> {
    const height = page.viewportSize()?.height ?? 900;
    const wanted = new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    let fallback: Locator | null = null;
    for (const row of await page.locator(SEL.locationSuggestion).all()) {
      const box = await row.boundingBox().catch(() => null);
      if (!box || box.y < 0 || box.y + box.height > height || box.width === 0) continue;
      const text = ((await row.innerText().catch(() => '')) ?? '').trim();
      if (!text || /use my current location/i.test(text)) continue;
      if (wanted.test(text)) return row;
      fallback ??= row;
    }
    return fallback;
  }

  /**
   * Empty the cart. Swiggy persists it server-side, so an abandoned run leaves
   * items that would otherwise be paid for as part of the next order.
   *
   * The stepper is a container holding a "+" leaf, a quantity leaf and an
   * empty CSS-drawn decrement leaf; the classes are hashed, so it is found by
   * that shape rather than by name.
   */
  private async clearCart(page: Page) {
    await page.goto(`${BASE}/checkout`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);

    for (let i = 0; i < 20; i++) {
      if (await page.locator(SEL.emptyCart).count()) return;
      const clicked = await page.evaluate(() => {
        for (const box of document.querySelectorAll('div')) {
          const kids = [...box.children].filter((c) => c.tagName === 'DIV');
          if (kids.length < 3) continue;
          const texts = kids.map((k) => (k.textContent || '').trim());
          const plus = texts.findIndex((t) => t === '+');
          const qty = texts.findIndex((t) => /^\d+$/.test(t));
          if (plus === -1 || qty === -1) continue;
          const minus = kids.find((k, idx) => idx !== plus && idx !== qty && !(k.textContent || '').trim());
          if (!minus) continue;
          (minus as HTMLElement).click();
          return true;
        }
        return false;
      });
      if (!clicked) return; // nothing left that looks like a cart line
      await page.waitForTimeout(2000);
    }
  }

  /**
   * Leave checkout with a delivery address selected, which is what unlocks the
   * payment section. Prefers an address already saved on the account; only
   * creates one when there is no match, so repeated orders don't pile up
   * duplicates.
   *
   * With a `recipient`, "already saved" is the ONLY acceptable route: the card
   * must carry that person's name or number. Swiggy delivers to the contact
   * stored on the address, and the website offers no way to set one — the
   * Android app does, which is why `SwiggyAppAdapter.saveRecipientAddress`
   * runs first and creates exactly this card. Falling back to the web form
   * here would save an address contactable only as the account owner.
   */
  private async ensureDeliveryAddress(page: Page, addr: DeliveryAddress, recipient?: Recipient) {
    // Case 1: addresses already saved — pick the one whose card mentions the
    // requested flat/locality (and the recipient, if there is one).
    const deliverHere = page.locator(SEL.savedAddressCard);
    if (await deliverHere.count()) {
      const needle = addr.flat.toLowerCase();
      let fallback: Locator | null = null;
      for (const btn of await deliverHere.all()) {
        const card = btn.locator('xpath=ancestor::*[position()<=4]').first();
        const text = ((await card.innerText().catch(() => '')) ?? '').toLowerCase();
        if (recipient && !mentionsRecipient(text, recipient)) continue;
        fallback ??= btn;
        if (text.includes(needle)) {
          await btn.click({ force: true });
          await page.waitForTimeout(5000);
          this.recipientOnAddress = recipient?.phone ?? null;
          return;
        }
      }
      // Without a recipient, any saved address beats failing. With one, a card
      // that does not name them would quietly deliver under the account
      // owner's contact — so fall through to the form instead.
      if (fallback) {
        await fallback.click({ force: true });
        await page.waitForTimeout(5000);
        this.recipientOnAddress = recipient?.phone ?? null;
        return;
      }
    }

    // With a recipient and no card naming them, the app step either did not
    // run or did not take. Saving one here is not an option — the web form has
    // no receiver fields at all — so stop rather than deliver under the wrong
    // name.
    if (recipient) {
      throw new RecipientUnsupportedError(
        `no saved Swiggy address names ${recipient.name} (${recipient.phone}). The website cannot ` +
          'create one: only the Android app has receiver details. Run the app step first.',
      );
    }

    // Case 2: nothing usable saved — fill Swiggy's save-address form. The map
    // pin is already where ensureLocation put it, so only the details are typed.
    const addNew = page.locator(SEL.addNewAddress).first();
    if (!(await addNew.count())) throw new NoDeliveryAddressError();
    // A transparent overlay sits over this control; force is required.
    await addNew.click({ force: true });
    await page.waitForTimeout(5000);

    const flat = page.locator(SEL.addrFlat).first();
    if (!(await flat.count())) throw new NoDeliveryAddressError();
    await flat.fill(addr.flat);
    if (addr.area) await page.locator(SEL.addrArea).first().fill(addr.area);
    if (addr.landmark) await page.locator(SEL.addrLandmark).first().fill(addr.landmark);

    const tab = page.getByText(new RegExp(`^${addr.label}$`), { exact: false }).first();
    if (await tab.count()) await tab.click({ force: true }).catch(() => {});
    if (addr.label === 'Other' && addr.customLabel) {
      const custom = page.locator(SEL.addrCustomLabel).first();
      if (await custom.count()) await custom.fill(addr.customLabel);
    }

    await page.locator(SEL.addrSave).first().click({ force: true });
    await page.waitForTimeout(7000);

    if (await page.locator(SEL.addressGate).count()) throw new NoDeliveryAddressError();
    // Unreachable with a recipient — that case threw above — so the address
    // just saved carries the account owner's contact, and nothing is claimed.
    this.recipientOnAddress = null;
  }

  /**
   * Does the current checkout visibly name the recipient? Used as the last
   * check before paying — Swiggy shows the delivery contact on the selected
   * address card, so their name or number should be on the page.
   */
  private async recipientVisible(page: Page, recipient: Recipient): Promise<boolean> {
    const body = await page.locator('body').innerText().catch(() => '');
    return mentionsRecipient(body.toLowerCase(), recipient);
  }

  /**
   * Step 1 of login: send the phone number so Swiggy SMSes an OTP. The page is
   * left sitting on the OTP prompt — submitOtp continues on that same page, so
   * the context must stay open between the two calls.
   */
  async requestOtp(ctx: BrowserContext, phone: string) {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await this.waitForRender(page);

    const signIn = page.locator(SEL.loginButton).first();
    if (await signIn.isVisible().catch(() => false)) {
      await signIn.click();
      await page.waitForTimeout(2000);
    }

    const field = page.locator(SEL.phoneInput).first();
    await field.waitFor({ timeout: 30_000 });
    await field.click();
    // Keystrokes, not fill(): the login form's submit button stays disabled
    // until it sees real input events.
    await field.pressSequentially(phone, { delay: 80 });
    await page.waitForTimeout(500);

    await page.locator(SEL.loginSubmit).first().click();

    // Either the OTP prompt appears, or Swiggy rejects the number outright.
    await page
      .locator(SEL.otpInput)
      .first()
      .waitFor({ timeout: 45_000 })
      .catch(() => {
        throw new Error(`Swiggy did not send an OTP for ${phone} — check the number and retry`);
      });

    return { challengeId: phone };
  }

  /**
   * Step 2 of login: type the OTP. Swiggy renders it either as one input or as
   * six single-digit boxes depending on the build, so both are handled.
   */
  async submitOtp(ctx: BrowserContext, _challengeId: string, otp: string) {
    const page = ctx.pages().at(-1);
    if (!page) throw new Error('OTP page is gone; restart the login');

    const boxes = page.locator(SEL.otpInput);
    const count = await boxes.count();
    if (count > 1) {
      for (let i = 0; i < Math.min(count, otp.length); i++) {
        await boxes.nth(i).fill(otp[i]!);
      }
    } else {
      await boxes.first().click();
      await boxes.first().pressSequentially(otp, { delay: 80 });
    }

    // Some builds auto-submit on the last digit; clicking a verify button that
    // isn't there must not fail the login.
    const verify = page.locator(SEL.otpSubmit).first();
    if (await verify.isVisible().catch(() => false)) await verify.click();

    // Logged in ⇔ the Sign In link is gone (see isSessionValid).
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (!(await page.locator(SEL.loginButton).first().isVisible().catch(() => false))) return;
    }
    throw new Error('OTP submitted but Swiggy never signed in — wrong or expired code?');
  }

  /**
   * Logged in ⇔ the header shows no "Sign In" link. The old check looked for a
   * specific account-menu testid that Swiggy no longer renders, which produced
   * a false "logged out" even on a valid session. Absence of the login link is
   * the stable signal (the header shows the user's name instead).
   */
  async isSessionValid(ctx: BrowserContext): Promise<boolean> {
    const page = await ctx.newPage();
    try {
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await this.waitForRender(page);
      const signInVisible = await page
        .locator(SEL.loginButton)
        .first()
        .isVisible({ timeout: 8_000 })
        .catch(() => false);
      return !signInVisible;
    } catch {
      return false;
    } finally {
      await page.close();
    }
  }

  async buildCart(ctx: BrowserContext, req: OrderRequest): Promise<CartSummary> {
    // Nothing carries over from a previous order: this run has to establish
    // the delivery contact for itself.
    this.recipientOnAddress = null;
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await this.waitForRender(page);

    // Same signal as isSessionValid: the account-menu testid is no longer
    // rendered, so absence of the Sign In link is what tells us we're logged in.
    if (await page.locator(SEL.loginButton).first().isVisible().catch(() => false)) {
      await page.close();
      throw new SessionExpiredError();
    }

    // The delivery pin decides which restaurants exist at all, so it is set
    // from the requested address before anything is searched.
    await this.ensureLocation(page, req.address.locality);

    // Start from an empty cart: leftovers from an abandoned run would be
    // silently paid for along with this order.
    await this.clearCart(page);

    const restaurantName = await this.openRestaurant(page, req);
    const items: ResolvedItem[] = [];
    for (const want of req.items) items.push(await this.addItem(page, want.query, want.quantity));

    await page.goto(`${BASE}/checkout`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(6000);

    // Checkout shows no payment options until an address is chosen, so pick a
    // saved one or save the requested one now — with the recipient's contact
    // on it when the order is for someone else.
    await this.ensureDeliveryAddress(page, req.address, req.recipient);

    const totalPaise = await this.readTotalPaise(page);
    const subtotalPaise = items.reduce((s, i) => s + i.pricePaise * i.quantity, 0);
    this.assertPlausibleTotal(totalPaise, subtotalPaise);
    this.lastSubtotalPaise = subtotalPaise;

    return {
      restaurantName,
      items,
      subtotalPaise,
      feesPaise: totalPaise - subtotalPaise,
      totalPaise,
      etaMinutes: null,
    };
  }

  private async openRestaurant(page: Page, req: OrderRequest): Promise<string> {
    const term = req.restaurantHint ?? req.items[0]?.query;
    if (!term) throw new Error('Order has no restaurant hint and no items to search by');

    await page.goto(`${BASE}/search`, { waitUntil: 'domcontentloaded' });
    const box = page.locator(SEL.searchInput);
    await box.waitFor({ timeout: 60_000 });
    await box.click();
    await box.pressSequentially(term, { delay: 80 });
    await page.waitForTimeout(3000);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(4000);

    // Results open on a mixed view; this tab guarantees restaurants, not dishes.
    const tab = page.locator(SEL.restaurantsTab);
    if (await tab.count()) {
      await tab.first().click();
      await page.waitForTimeout(2500);
    }

    const card = page.locator(SEL.restaurantCard).first();
    await card.waitFor({ timeout: 20_000 });
    const name = ((await page.locator(SEL.restaurantName).first().textContent()) ?? 'Unknown').trim();
    await card.click();
    await page.waitForSelector(SEL.menuItem, { timeout: 30_000 });
    return name;
  }

  /**
   * The charged amount, read off the checkout bill.
   *
   * Checkout exposes no data-testid anywhere, and the label and amount are
   * separate leaf nodes ("TO PAY" then "409"), so this locates the label and
   * takes the adjacent number. This is the authoritative figure: offers apply
   * at bill level, so summing item prices does NOT reproduce it.
   */
  private async readTotalPaise(page: Page): Promise<number> {
    // No named inner functions in this evaluate() body — tsx/esbuild's
    // keepNames transform injects a `__name` helper that does not exist
    // in-page.
    const amount = await page.evaluate(() => {
      for (const e of document.querySelectorAll('div, span, p')) {
        if (e.children.length !== 0) continue;
        if (!/^TO PAY$/i.test((e.textContent || '').trim())) continue;

        // The amount is the label's SIBLING — the bill row reads
        // "TO PAY" then "230". Take it from as close to the label as
        // possible and widen only if forced.
        //
        // This used to scan every leaf under the label's GRANDPARENT and take
        // the first numeric one, which swept in the cart rows above the bill
        // and returned the line-item QUANTITY: a ₹230 bill was read as "1" and
        // reported as ₹1.00. Since maxTotalPaise is enforced against this
        // figure, that made the spend cap meaningless.
        const candidates: string[] = [];
        const sibling = (e.nextElementSibling?.textContent || '').trim();
        if (sibling) candidates.push(sibling);

        // Same parent, but only what comes AFTER the label.
        const kids = [...(e.parentElement?.children ?? [])];
        for (const n of kids.slice(kids.indexOf(e) + 1)) {
          candidates.push((n.textContent || '').trim());
        }

        // Last resort: the parent's own text with the label stripped off
        // ("TO PAY230" -> "230").
        const parentText = (e.parentElement?.textContent || '').trim();
        candidates.push(parentText.replace(/^TO PAY/i, '').trim());

        for (const c of candidates) {
          const t = c.replace(/[₹,\s]/g, '');
          if (/^\d+(\.\d+)?$/.test(t)) return t;
        }
      }
      return null;
    });
    if (!amount) throw new Error('Could not read TO PAY total from checkout');
    return parsePaise(amount);
  }

  /**
   * Refuse a bill total that cannot be right.
   *
   * Checkout has no data-testid anywhere, so the total is found by locating
   * the "TO PAY" label and taking the next numeric leaf — and a layout change
   * can hand back a neighbouring number instead. That is not a cosmetic bug:
   * `maxTotalPaise` is enforced against this figure, so a total read too LOW
   * sails through the spend cap and authorises a payment nobody approved.
   * A live run read ₹1.00 for a ₹175 cart, which is what prompted this.
   *
   * Offers do apply at bill level and legitimately cut the total well below
   * the item sum, so the bar is deliberately low — this rejects the absurd,
   * not the merely generous.
   */
  private assertPlausibleTotal(totalPaise: number, subtotalPaise: number) {
    if (subtotalPaise <= 0) return;
    if (totalPaise >= subtotalPaise * 0.25) return;
    throw new Error(
      `Refusing this cart: checkout reported a total of ${rupees(totalPaise)} for ${rupees(subtotalPaise)} ` +
        'of items, which cannot be right. The bill total was misread, and ordering on a misread total ' +
        'would bypass the spend cap.',
    );
  }

  /**
   * Dishes on offer show a struck-through original price before the payable
   * one, so DOM order is actively misleading. Computed style is the only
   * reliable discriminator.
   */
  private async payablePricePaise(item: Locator): Promise<number> {
    // NOTE: no named inner functions in this evaluate() body — tsx/esbuild's
    // keepNames transform injects a `__name` helper that doesn't exist in the
    // page context. Everything is inlined for that reason.
    const value = await item.evaluate((el) => {
      const all = [...el.querySelectorAll('div, span, p')];
      // Case 1: the amount lives in a single node, "₹149".
      for (const e of all) {
        const t = (e.textContent || '').trim();
        const struck = /line-through/.test(getComputedStyle(e).textDecorationLine);
        if (/^₹\s?\d[\d,.]*$/.test(t) && !struck) return t.replace(/[^0-9.]/g, '');
      }
      // Case 2: Swiggy sometimes splits the symbol and number into adjacent leaf
      // nodes ("₹" then "149"). Find a bare-number leaf (≥2 digits, so not a
      // quantity/rating) that isn't struck through and sits next to a ₹ marker.
      const leaves = all.filter((e) => e.children.length === 0);
      for (let i = 0; i < leaves.length; i++) {
        const t = (leaves[i]!.textContent || '').trim();
        const struck = /line-through/.test(getComputedStyle(leaves[i]!).textDecorationLine);
        if (!/^\d{2,5}$/.test(t) || struck) continue;
        const prev = leaves[i - 1], next = leaves[i + 1];
        const near = (prev && /₹/.test(prev.textContent || '')) || (next && /₹/.test(next.textContent || ''));
        const inParent = /₹/.test(leaves[i]!.parentElement?.textContent || '');
        if (near || inParent) return t;
      }
      // Case 3: the newer menu renders the ₹ as a glyph (not text) and exposes
      // the amount only in the accessibility label — e.g. "Costs: 199 rupees".
      // This is how logged-in menus render, so it's the common path now.
      const label = el.textContent || '';
      const costs = label.match(/costs?:?\s*(\d{2,5})\s*rupees/i) ?? label.match(/(\d{2,5})\s*rupees/i);
      if (costs) return costs[1]!;
      return null;
    });
    if (!value) throw new Error('No payable price found on menu item');
    return parsePaise(value);
  }

  /**
   * Each dish renders two ADD buttons: the real one and a hidden swipe
   * target sitting under the dish image. Both report as visible, so the
   * genuine one is identified by hit-testing its own centre point.
   *
   * A row that is ALREADY in the cart swaps the whole control for a
   * "− qty +" stepper and hides both Add buttons, so there is nothing
   * clickable called "Add" at all. That is not a failure — the stepper's "+"
   * adds another of the same dish, which is exactly what was wanted.
   */
  private async clickableAdd(item: Locator, page: Page): Promise<{ button: Locator; force: boolean }> {
    // Bring the dish on screen FIRST. A long menu is lazily rendered — on a
    // 214-row Domino's page the match sat at row 141, where every control in
    // it reports visible=false with a null box until it is scrolled to. The
    // per-candidate scroll below is too late: the visibility test has already
    // rejected them all by then.
    await item.scrollIntoViewIfNeeded({ timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(1200);

    const candidates = await item.locator(SEL.addButton).all();
    if (candidates.length === 0) throw new Error('Menu item has no ADD button');

    let lastVisible: Locator | null = null;
    for (const candidate of candidates) {
      if (!(await candidate.isVisible().catch(() => false))) continue;
      lastVisible = candidate;
      // Sticky header and the floating MENU button overlay the ADD control;
      // centring the dish moves it clear of both.
      await candidate.evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);
      const hits = await candidate.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top === el || el.contains(top) || (!!top && top.contains(el));
      });
      if (hits) return { button: candidate, force: false };
    }

    // The logged-in menu layers a transparent card link over the whole row, so
    // hit-testing can report every ADD as intercepted even though clicking the
    // real one works. Rather than fail the order, click the last visible
    // candidate through the overlay — the customise modal (or the cart count)
    // is what actually confirms it landed, and addItem checks that next.
    if (lastVisible) return { button: lastVisible, force: true };

    // No Add is live ⇒ this dish is already in the cart and the row is showing
    // its stepper instead. Use the "+".
    const plus = item.locator(SEL.stepperPlus).first();
    if ((await plus.count()) && (await plus.isVisible().catch(() => false))) {
      return { button: plus, force: true };
    }
    throw new Error('No visible ADD button on menu item');
  }

  /**
   * A row's dish name, whichever layout it is in.
   *
   * The main menu puts it in an `<h3>`; the in-menu SEARCH RESULTS put it in a
   * plain `<div>`, which is why matching against search results silently found
   * nothing. Both layouts carry the same accessibility line — "Veg Item.
   * Classic Stuffed Garlic Bread. Costs: 175 rupees" — so that is the fallback
   * and it works in either.
   */
  private async dishNameOf(row: Locator): Promise<string> {
    const heading = row.locator(SEL.menuItemName).first();
    if (await heading.count()) {
      const t = ((await heading.textContent({ timeout: 3_000 }).catch(() => '')) ?? '').trim();
      if (t) return t;
    }
    const a11y = ((await row.innerText().catch(() => '')) ?? '').trim();
    const m =
      a11y.match(/^(?:veg item|non-?veg item|egg item)[.,]\s*(.+?)\.\s*costs?:/i) ??
      a11y.match(/^(.+?)\.\s*costs?:/i);
    return (m?.[1] ?? '').trim();
  }

  /**
   * Put the restaurant's own dish search on screen and query it.
   *
   * This is how the menu is searched rather than walked, and on a big menu it
   * is the only thing that works: the page renders one category at a time —
   * a 237-row Domino's menu lays out just the 20 "Recommended" dishes, the
   * rest sitting at height 0 with no clickable ADD — so anything further down
   * can be read from the DOM but never added. Searching renders every match.
   *
   * The control is an unlabelled icon button with a hashed class, so it is
   * found by trying the header's right-hand buttons and keeping whichever one
   * makes the search input appear.
   */
  private async openMenuSearch(page: Page, query: string): Promise<boolean> {
    let box = page.locator(SEL.menuSearchInput).first();
    if (!(await box.count())) {
      const buttons = await page.locator('button').all();
      const candidates: Locator[] = [];
      for (const b of buttons) {
        const box2 = await b.boundingBox().catch(() => null);
        if (box2 && box2.y < 220 && box2.x > 700) candidates.push(b);
      }
      for (const candidate of candidates.reverse()) {
        await candidate.click({ force: true }).catch(() => {});
        await page.waitForTimeout(1500);
        if (await page.locator(SEL.menuSearchInput).count()) break;
      }
      box = page.locator(SEL.menuSearchInput).first();
      if (!(await box.count())) return false;
    }

    await box.click();
    await box.fill('');
    await box.pressSequentially(query, { delay: 60 });
    await page.waitForTimeout(3500);
    this.trace(`searched the menu for "${query}"`);
    return true;
  }

  /**
   * Open any menu category that is on screen and shut.
   *
   * Swiggy's menu is a stack of accordions and only "Recommended" starts open,
   * so most of a restaurant's dishes are in the DOM at height 0 with no
   * clickable ADD. They cannot be matched, and clicking their header while it
   * is itself unrendered does nothing — the category has to be scrolled to
   * first, which is why this runs inside the scroll loop rather than once.
   *
   * A header is recognised by its "Name (12)" label, and its state by the
   * first row after it: zero height means shut. That structural test matters,
   * because clicking an already-open category would CLOSE it and hide the very
   * dish being looked for.
   */
  private async expandRenderedCategories(page: Page): Promise<number> {
    // No named inner functions in here — esbuild's keepNames injects a
    // `__name` helper that does not exist in the page.
    return page.evaluate(() => {
      let opened = 0;
      for (const b of document.querySelectorAll('button')) {
        const t = (b.textContent || '').trim();
        if (t.length > 60 || !/\(\d+\)$/.test(t)) continue;
        if (b.getBoundingClientRect().height === 0) continue; // not on screen yet
        const body = b.nextElementSibling as HTMLElement | null;
        if (!body || body.getBoundingClientRect().height > 0) continue; // already open
        (b as HTMLElement).click();
        opened++;
      }
      return opened;
    });
  }

  /**
   * Best match among the dish rows that are ACTUALLY RENDERED right now.
   *
   * The qualifier matters: Swiggy's menu is virtualised. A Domino's page
   * reports 237 `normal-dish-item` rows but only ~20 of them — the section on
   * screen — have any layout at all; the rest sit at height 0 with no
   * clickable controls, and scrolling recycles the elements. Rows without a
   * box are therefore skipped rather than matched, because "matching" one
   * yields a dish that cannot be added and, worse, a stale handle.
   */
  private async bestRenderedMatch(
    page: Page,
    query: string,
  ): Promise<{ row: Locator; name: string; confidence: number } | null> {
    let best: { row: Locator; name: string; confidence: number } | null = null;
    for (const row of await page.locator(SEL.menuItem).all()) {
      if (!(await row.boundingBox().catch(() => null))) continue;
      const name = await this.dishNameOf(row);
      if (!name) continue;
      const confidence = score(query, name);
      if (!best || confidence > best.confidence) best = { row, name, confidence };
    }
    return best;
  }

  /**
   * Find the dish and add it.
   *
   * The menu is walked the way a person walks it — scroll, look at what is on
   * screen, keep going — because only the rendered slice of it exists. Note
   * `window.scrollBy` rather than `mouse.wheel`: the wheel events left
   * `scrollY` at 0 on this page, so the "scroll" did nothing at all and every
   * dish outside the opening section looked unresolvable.
   *
   * A near-perfect name wins immediately; anything less keeps looking, so a
   * mediocre match early on cannot beat the right dish further down.
   */
  private async addItem(page: Page, query: string, quantity: number): Promise<ResolvedItem> {
    // Search first: on a long menu it is the only route to a dish outside the
    // opening category, and it renders every match with a working ADD.
    let best: { row: Locator; name: string; confidence: number } | null = null;
    if (await this.openMenuSearch(page, query)) {
      best = await this.bestRenderedMatch(page, query);
      this.trace(`search best: ${best ? `${best.name} (${best.confidence.toFixed(2)})` : 'none'}`);
      if (best && best.confidence >= MIN_CONFIDENCE) {
        return this.addResolved(page, best, query, quantity);
      }
      best = null;
    }

    // No search box (or nothing matched): walk the menu instead.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(1200);

    for (let step = 0; step < 45; step++) {
      // Open whatever categories have come into view; their dishes do not
      // exist as far as matching is concerned until they are.
      if (await this.expandRenderedCategories(page)) await page.waitForTimeout(900);

      const here = await this.bestRenderedMatch(page, query);
      if (here && (!best || here.confidence > best.confidence)) best = here;
      if (this.debug) {
        const seen = await page.evaluate(() => ({
          y: Math.round(window.scrollY),
          doc: Math.round(document.documentElement.scrollHeight),
          rendered: [...document.querySelectorAll('[data-testid="normal-dish-item"]')].filter(
            (r) => r.getBoundingClientRect().height > 0,
          ).length,
        }));
        this.trace(
          `step ${step}: y=${seen.y}/${seen.doc} rendered=${seen.rendered} ` +
            `here=${here ? `${here.name} (${here.confidence.toFixed(2)})` : 'none'}`,
        );
      }
      // Certain enough to stop: acting now also avoids the row being recycled
      // out from under us by a further scroll.
      if (best && best.confidence >= 0.95) break;

      const atEnd = await page.evaluate(() => {
        const before = window.scrollY;
        window.scrollBy(0, 900);
        return before === window.scrollY;
      });
      await page.waitForTimeout(600);
      if (atEnd) break;
    }
    if (!best || best.confidence < MIN_CONFIDENCE) throw new ItemUnresolvableError(query);
    return this.addResolved(page, best, query, quantity);
  }

  /** Price the matched row, click its ADD, and confirm any customise modal. */
  private async addResolved(
    page: Page,
    best: { row: Locator; name: string; confidence: number },
    query: string,
    quantity: number,
  ): Promise<ResolvedItem> {
    const pricePaise = await this.payablePricePaise(best.row);
    const { button: add, force } = await this.clickableAdd(best.row, page);

    for (let i = 0; i < quantity; i++) {
      await add.click({ timeout: 15_000, force });
      await page.waitForTimeout(1500);

      // Most dishes are customisable, so the modal is the norm. Add-on groups
      // are optional here, so confirming without selections keeps the order
      // to exactly what the user asked for.
      const modal = page.locator(SEL.customiseModal);
      if (await modal.isVisible().catch(() => false)) {
        const confirm = modal.locator(SEL.customiseConfirm);
        if (!(await confirm.count())) {
          throw new Error(`"${best.name}" needs a required choice this bot can't make`);
        }
        await confirm.first().click();
        await page.waitForTimeout(1500);
      }
    }

    return { query, matchedName: best.name, pricePaise, quantity, confidence: best.confidence };
  }

  /**
   * Confirm and pay. THIS SPENDS MONEY — called once, never auto-retried.
   * Continues on the page buildCart left parked on checkout with an address
   * already selected.
   */
  async placeOrder(ctx: BrowserContext, req: OrderRequest): Promise<PlacedOrder> {
    const page = ctx.pages().at(-1);
    if (!page) throw new Error('Checkout page is gone; rebuild the cart');

    // Open the payment section if it isn't already showing.
    const proceed = page.locator(SEL.payButton).first();
    if (await proceed.count()) {
      await proceed.click({ force: true });
      await page.waitForTimeout(6000);
    }

    // Ordering on someone else's behalf: confirm the contact really is theirs
    // before committing. Checkout titles the selected address card with the
    // receiver's name; the fallback is the card ensureDeliveryAddress matched
    // during buildCart. Neither ⇒ the order would go out under the account
    // owner's name, so stop.
    if (req.recipient) {
      const shown = await this.recipientVisible(page, req.recipient);
      if (!shown && this.recipientOnAddress !== req.recipient.phone) {
        throw new RecipientUnsupportedError(
          `checkout does not show ${req.recipient.name} (${req.recipient.phone}) as the delivery contact, ` +
            'so the order would be placed under the account owner\'s name and number',
        );
      }
    }

    const method = page.locator(req.payment === 'cod' ? SEL.codOption : SEL.walletOption).first();
    if (!(await method.count())) {
      throw new Error(
        `Swiggy is not offering ${req.payment === 'cod' ? 'Cash on Delivery' : 'Swiggy Money'} for this order`,
      );
    }
    await method.click({ force: true });
    await page.waitForTimeout(3000);

    // Item prices don't sum to what's charged — offers apply at bill level —
    // so the live TO PAY figure is the number the budget cap is enforced on.
    // This is the last check before money moves.
    const totalPaise = await this.readTotalPaise(page);
    this.assertPlausibleTotal(totalPaise, this.lastSubtotalPaise);
    if (totalPaise > req.maxTotalPaise) {
      throw new Error(`Total ${totalPaise} exceeds cap ${req.maxTotalPaise} at payment time`);
    }

    await page.locator(SEL.placeOrderButton).first().click({ force: true });

    // From here the order may exist even if we fail to read the confirmation,
    // so the caller must treat any error below as "possibly placed".
    await page
      .waitForURL(/order-(summary|tracking)|orderId/i, { timeout: 90_000 })
      .catch(() => page.waitForSelector(SEL.orderConfirmation, { timeout: 30_000 }));

    const platformOrderId =
      (await page.locator(SEL.orderConfirmation).first().textContent().catch(() => null))?.trim() ||
      page.url().match(/order[_-]?id[=/]([\w-]+)/i)?.[1] ||
      'unknown';

    return { platformOrderId, totalPaise, etaMinutes: null };
  }
}
