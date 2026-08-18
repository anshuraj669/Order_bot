/**
 * Zomato Android app adapter, driven through Appium/UiAutomator2.
 *
 * Why the app and not the web: Zomato's website is a thin shell that pushes
 * you to the app for ordering, and their MCP manifest explicitly forbids
 * third-party ordering integrations. Driving the real app's UI is the only
 * route left.
 *
 * Why UiAutomator2 specifically: it runs as a separate `am instrument`
 * process rather than injecting into the app, so it does not trip the
 * anti-tampering that catches frida. (Established on Swiggy; the same
 * hardening vendors are in play here.)
 *
 * ── SELECTOR STATUS ────────────────────────────────────────────────────────
 * CALIBRATED: the login screen (Zomato 19.7.6.1, verified on-device). It is a
 * classic Android View hierarchy with real resource-ids — not Compose — so
 * ids are the anchor and `sendKeys` works.
 *
 * UNCALIBRATED: everything past login (home, menu, cart, payment). Those
 * selectors are still guesses. `npm run calibrate` dumps the live hierarchy
 * screen by screen to replace them.
 */
import {
  AppiumSession,
  NoSuchElementError,
  sleep,
  type Caps,
} from '../mobile/appium.js';
import { cardFor, find, instanceOf, parseHierarchy, walk, type UiNode } from '../mobile/hierarchy.js';
import {
  AttestationBlockedError,
  dietConflict,
  ItemUnresolvableError,
  MIN_CONFIDENCE,
  parseAmountPaise,
  parsePaise,
  PaymentUnavailableError,
  RecipientUnsupportedError,
  rupees,
  score,
  SessionExpiredError,
  type CartSummary,
  type DeliveryAddress,
  type NearbyRestaurant,
  type OrderRequest,
  type PlacedOrder,
  type Recipient,
  type ResolvedItem,
} from '../core/types.js';

export const ZOMATO_PACKAGE = 'com.application.zomato';

const ID = (name: string) => `new UiSelector().resourceId("${ZOMATO_PACKAGE}:id/${name}")`;

const SEL = {
  // --- Login: CALIBRATED against Zomato 19.7.6.1 (.login.ZomatoActivity) ---
  loginContainer: ID('login_sign_up_page_container'),
  loginPhoneField: ID('fw_mobile_edit_text'),
  loginContinue: ID('send_otp_button'),
  /** "Remember my login for faster sign-in" — ticked to lengthen the session. */
  trustDevice: ID('trust_device_checkbox'),
  // --- OTP: CALIBRATED (.phoneverification.view.OTPVerificationActivity) ---
  // A single EditText, not six boxes, and there is NO verify button: the
  // screen auto-submits once six digits are in.
  otpField: ID('otp_edit_text'),
  otpHeader: ID('enter_otp_header'),
  otpResend: ID('resend_sms_txt'),
  otpVerify: 'new UiSelector().textMatches("(?i)verify|continue|submit")',
  /** Any of these on screen means the device was refused, not the code. */
  blockedBanner:
    'new UiSelector().textMatches("(?i).*(something went wrong|unable to verify|security|unsupported device|rooted|try again later).*")',

  // --- Location picker: CALIBRATED (.addressscreen.ui.LocationActivity) ---
  // This screen carries NO resource-ids at all, so everything anchors on
  // visible text and geometry.
  // The tappable address on the home screen. Zomato 19.7.6.1 renders
  // `location_title` (with `location_subtitle` under it); older builds wrapped
  // both in `location_search_root`. Either is a valid target, so both are
  // tried — anchoring on only the wrapper gave "could not find the location
  // header" on a perfectly normal home screen.
  locationHeader: ID('location_search_root'),
  locationHeaderAlt: ID('location_title'),

  // --- startup noise, none of it Zomato's ordering UI ---
  /** Any "go away" button on a permission / account / promo prompt. */
  dismissablePrompt:
    'new UiSelector().textMatches("(?i)^(skip|not now|no thanks|maybe later|got it|allow|while using the app|turn on|cancel|dismiss)$")',
  /** The scrim behind a bottom sheet — how a covering sheet is recognised. */
  sheetScrim: ID('touch_outside'),
  locationPickerTitle: 'new UiSelector().textContains("Select a location")',
  locationSearchField: 'new UiSelector().className("android.widget.EditText")',

  // --- Delivery home: CALIBRATED (HomeActivityV2) ---
  /** Shows the user's initial once signed in. */
  profileIcon: ID('profile_text_icon'),
  locationTitle: ID('location_title'),
  searchEntry: ID('search_edit_text'),
  searchField: ID('edittext'),

  // --- Search / results: CALIBRATED ---
  // MUST be TextView-scoped: the search EditText also holds the query text,
  // and tapping that reopens autosuggest instead of the restaurant.
  resultName: (t: string) =>
    `new UiSelector().className("android.widget.TextView").text("${t.replace(/"/g, '\\"')}")`,

  // --- Menu: CALIBRATED (MenuResCartActivity) ---
  // Dish names live in content-desc, not text.
  menuTitle: ID('toolbarTitle'),
  /** The menu toolbar's own "Search" entry — filters this restaurant's dishes. */
  menuSearchEntry: `new UiSelector().resourceId("${ZOMATO_PACKAGE}:id/subtitle1").text("Search")`,
  customiseConfirm: 'new UiSelector().descriptionMatches("(?i)add item.*")',
  upsellSheet: 'new UiSelector().descriptionContains("You will love pairing")',
  /**
   * The Zomato Gold subscription sheet, which slides up OVER the cart the
   * moment it opens (2026-08-18). It is not the dish-pairing upsell above:
   * this one sells a ₹1-for-3-months membership that then renews at full
   * price, and it owns the screen until dismissed — which is why the cart
   * "would not open" while the cart was in fact rendered underneath it.
   */
  goldSheet:
    'new UiSelector().textMatches("(?i).*(zomato gold|get gold for|add gold to cart|gold membership).*")',

  // --- Cart bar: CALIBRATED. title="N items added", right_title="Continue" ---
  cartBarAction: ID('right_title'),

  // --- Checkout: CALIBRATED ---
  /** Cart CTA. Reads "Select address at next step" until an address exists. */
  addressAction: ID('tv_action_text'),

  // The save-address sheet has NO resource-ids: a bare EditText for the
  // required "Address details*", Home/Work/Other chips that only appear once
  // that field is filled, and an unlabelled Save button.
  addressDetailsHint: 'new UiSelector().textContains("Address details")',
  addressSaveButton: 'new UiSelector().text("Save address")',
  /**
   * "Order for someone else" / "Receiver's details" on the address sheet —
   * the control that swaps the delivery contact away from the account owner.
   * Wording has varied between builds, so this matches the family.
   */
  someoneElse:
    'new UiSelector().textMatches("(?i).*(order(ing)? for someone else|receiver.?s? (details|name|contact)|add receiver).*")',
  /** Cart row naming the delivery address, e.g. "Delivery at Other". */
  deliveryRow: 'new UiSelector().textMatches("(?i)^delivery at .*")',
  addressListTitle: 'new UiSelector().textContains("Select an address")',
  editAddress: 'new UiSelector().textMatches("(?i)edit address")',
  /** The picker's search box, also present on the edit form. */
  addressSearchHint: 'new UiSelector().textContains("Search for area")',

  // Payment footer, visible only once an address is saved. Tapping
  // "Pay on delivery" is the COMMIT — it is the last touch before an order.
  toPayLabel: ID('text_1'),
  toPayAmount: ID('text_2'),
  codButton: ID('button_section1_text_1'),
  codSubtitle: ID('button_section1_text_2'),
  payNowButton: ID('button_section2_text_1'),

  // --- Zomato Money (the prepaid in-app wallet) — UNCALIBRATED ---
  // The wallet appears in two different places depending on the build, and the
  // code handles both:
  //   • as a row on the payment screen reached from "Pay now", alongside UPI
  //     and cards, showing its balance; and/or
  //   • as a toggle on the cart itself ("Use Zomato Money ₹120"), which applies
  //     the balance as credit against the bill.
  // Neither carries a stable resource-id in 19.7.6.1, so both are matched on
  // the wallet's NAME and then read from the surrounding card, the same way the
  // address screens are handled. Run `npm run calibrate` on the payment screen
  // to replace these with ids if a build ever exposes them.
  paymentScreenTitle:
    'new UiSelector().textMatches("(?i).*(payment (option|method)s?|choose .*payment|select .*payment|pay using).*")',
  zomatoMoneyRow: 'new UiSelector().textMatches("(?i).*zomato (money|credits?).*")',
  /**
   * Rows only a payment-method list has. Deliberately NOT a bare "UPI": the
   * cart's cash button is subtitled "Cash or UPI", so that would identify the
   * cart itself as the payment screen.
   */
  paymentMethodList:
    'new UiSelector().textMatches("(?i).*(add new upi|net ?banking|credit/debit|debit/credit|saved cards|pay by any upi|more payment).*")',
  /**
   * Shown on the wallet row when the balance will not cover the bill. Matched
   * only WITHIN the wallet's own card (see selectWallet) and deliberately does
   * not include "add money" — that link is beside the wallet whatever the
   * balance is.
   */
  walletShortfall: 'new UiSelector().textMatches("(?i).*(insufficient|low balance|not enough).*")',

  // --- NOT VERIFIED: only appears after an order is actually placed ---
  orderConfirmed: 'new UiSelector().textMatches("(?i)order placed|order confirmed|thank you|on its way")',
} as const;

const UIA = '-android uiautomator' as const;

/** A node's on-screen box, used as its identity across two page reads. */
const boundsKey = (n: UiNode) =>
  n.bounds ? `${n.bounds.x},${n.bounds.y},${n.bounds.x2},${n.bounds.y2}` : '';

/**
 * The wallet's name as the app writes it. Zomato has called the same balance
 * "Zomato Money" and "Zomato Credits" across builds, so both count.
 */
const WALLET_NAME = /zomato\s*(money|credits?)/i;

/**
 * The Zomato Gold membership upsell, in every wording seen on the sheet and on
 * the cart row it also plants ("Get Gold for 3 months at ₹1 … ADD").
 *
 * Its accept button reads **"Add Gold to cart"** — close enough to a dish's own
 * add control that any text-driven search for one can hit it, and accepting
 * buys a subscription that auto-renews at full price. Nothing in this adapter
 * may tap a control whose own text matches this, and the sheet is dismissed by
 * its close affordance, never by its button. The sibling Swiggy adapter carries
 * the same guard for the same reason (its trap is worded "Add to cart").
 */
const SUBSCRIPTION_TRAP =
  /zomato gold|get gold for|add gold to cart|gold membership|gold for \d+ months/i;

/**
 * The Gold SHEET specifically — as opposed to the Gold row that lives
 * permanently inside the cart ("Get Gold for 3 months at ₹1 … ADD").
 *
 * This distinction is the whole fix. Keying dismissal off the broad trap above
 * matched that cart row, so the guard fired on the cart itself and pressed BACK
 * out of the screen it had just opened — three times in a row, ending in
 * "Could not open the Zomato cart" while the cart was sitting there with a
 * readable ₹194.97 bill (2026-08-18).
 *
 * "Add Gold to cart" is the sheet's own CTA and appears nowhere else; the cart
 * row's button is just "ADD".
 */
const GOLD_SHEET = /add gold to cart|free delivery at all restaurants/i;

/** A checkbox, switch or radio — the controls that carry a `checked` state. */
const isToggle = (n: UiNode) => /CheckBox|Switch|RadioButton|ToggleButton|CompoundButton/i.test(n.cls);

/**
 * Is this payment row the selected one? Either its toggle is checked, or the
 * row itself is marked selected — builds differ in which they use, and a row
 * that shows neither is treated as NOT selected, because assuming otherwise
 * would let the pay button charge some other method.
 */
const walletSelected = (card: UiNode) =>
  walk(card).some((n) => (isToggle(n) && n.checked) || n.selected || n.checked);

/**
 * Does `text` (already lower-cased) name the recipient? The phone is the
 * strong signal; Zomato often masks it, so a trailing fragment counts too.
 */
function mentionsRecipient(text: string, recipient: Recipient): boolean {
  const digits = text.replace(/\D/g, '');
  if (digits.includes(recipient.phone)) return true;
  if (digits.includes(recipient.phone.slice(-4))) return true;
  return text.includes(recipient.name.toLowerCase());
}

export class ZomatoAdapter {
  readonly platform = 'zomato' as const;

  /**
   * The recipient phone this run actually wrote onto the saved address, if
   * any. Zomato does not always echo the receiver back on the cart, so this is
   * the fallback evidence for assertRecipient — and it is only ever set after
   * the form read the typed values back. One order runs at a time (the API
   * serialises on a device lock), so a single field is enough.
   */
  private recipientOnAddress: string | null = null;

  /**
   * The component of the requested location that Zomato's geocoder actually
   * matched — see pickLocationSuggestion. `assertDeliveringTo` verifies against
   * this rather than against the first component, because demanding a
   * component the geocoder never accepted would refuse an order that is
   * delivering exactly where it was asked to.
   */
  private matchedArea: string | null = null;

  /**
   * Step tracing. UI automation fails in ways a stack trace cannot explain —
   * "not found" usually means the app was on a different screen than assumed.
   * Set ZOMATO_DEBUG=1 to see the navigation as it happens.
   */
  private readonly debug = process.env.ZOMATO_DEBUG === '1';
  private trace(msg: string) {
    if (this.debug) console.error(`  [zomato] ${msg}`);
  }

  /**
   * Attach to the device. `noReset` is what carries the one-time OTP login
   * forward into every later session — without it each run starts logged out.
   */
  async openSession(deviceName = process.env.ANDROID_DEVICE ?? 'emulator-5554'): Promise<AppiumSession> {
    const caps: Caps = {
      deviceName,
      udid: deviceName,
      appPackage: ZOMATO_PACKAGE,
      noReset: true,
    };
    const s = await AppiumSession.create(caps);
    await this.ensureForeground(s);
    return s;
  }

  /**
   * Make sure Zomato is actually in front before doing anything.
   *
   * `appWaitForLaunch: false` (needed because Zomato hands over to Play
   * Services on launch) means Appium no longer guarantees the app is up — a
   * session can start with the launcher showing. Ending a previous session
   * can also leave the app stopped. So launch it explicitly and verify.
   */
  async ensureForeground(s: AppiumSession): Promise<void> {
    // Check the PACKAGE, not the activity name: Zomato's own screens include
    // ones like `.addressscreen.ui.LocationActivity`, which contain no hint of
    // the app and would read as "not Zomato".
    const up = async () => (await s.currentPackage().catch(() => '')) === ZOMATO_PACKAGE;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await up()) {
        await sleep(1500);
        return;
      }
      await s.shell('am', ['start', '-n', `${ZOMATO_PACKAGE}/.default`]).catch(() => {});
      await sleep(6000);
    }
    if (!(await up())) {
      throw new Error('Zomato would not come to the foreground on this device');
    }
  }

  /**
   * Land on the Delivery tab. The bottom navigation lives in a window the
   * page source does not expose, so it cannot be tapped by selector — this
   * deep link is the reliable way in, and it is also what distinguishes
   * food delivery from the Dining (table-booking) tab the app may open on.
   */
  async openDeliveryHome(s: AppiumSession): Promise<void> {
    await this.ensureForeground(s);
    await s.shell('am', ['start', '-a', 'android.intent.action.VIEW', '-d', 'zomato://order']).catch(() => {});
    await sleep(6000);
    await this.dismissStartupPrompts(s);
  }

  /**
   * Set the delivery location from a free-text address.
   *
   * This is the entry point for the whole order: which restaurants exist, and
   * where the food goes, both follow from it. The bot types the address into
   * Zomato's own picker and takes the matching suggestion, exactly as a person
   * would — no map dragging, no invented coordinates.
   *
   * The picker has no resource-ids whatsoever, so selection is by text plus
   * position: the search field holds the same string the user typed, and
   * tapping THAT does nothing, so only rows below it are considered.
   */
  async setDeliveryLocation(s: AppiumSession, address: DeliveryAddress): Promise<string> {
    await this.openDeliveryHome(s);

    const header = await this.locationHeader(s);
    if (!header) throw new Error('Could not find the location header on the home screen');
    await s.click(header);
    await sleep(6000);

    const field = await s.waitFor(UIA, SEL.locationSearchField, 15_000);
    if (!field) throw new Error('Zomato location picker did not open');
    await s.click(field);
    await sleep(600);
    await s.sendKeys(field, address.location);
    await sleep(6000);

    const chosen = await this.pickLocationSuggestion(s, address.location);

    // Back on home, the header now reads the resolved address.
    const title = await s.findOrNull(UIA, SEL.locationTitle);
    const resolved = title ? (await s.text(title).catch(() => chosen)).trim() : chosen;
    if (!resolved) throw new Error('Location was not applied');
    this.trace(`location set to "${resolved}"`);
    return resolved;
  }

  /**
   * Choose a suggestion from the open location picker and return its text.
   *
   * The picker's search field repeats the text just typed, so a naive "first
   * node matching the query" tap lands on the field itself and does nothing.
   * Only rows below it are real suggestions.
   */
  private async pickLocationSuggestion(s: AppiumSession, location: string): Promise<string> {
    const rows = walk(await this.tree(s)).filter((n) => {
      const v = (n.text || n.desc).trim().toLowerCase();
      if (!v || v.length > 60) return false;
      if (!n.bounds || n.bounds.y < 650) return false;
      return !/search for|use current|add address|nearby locations|select a location/.test(v);
    });

    // EVERY component of the address is tried, most specific first, because the
    // geocoder does not know all of them. Swiggy's returned nothing for "R.K
    // Colony" while offering "Bazar Samiti Road" on screen (2026-08-18), and
    // matching only `split(',')[0]` failed the run on a location the app was
    // displaying. Zomato's picker behaves the same way.
    //
    // The LAST component is skipped when there are others: it is the city, and
    // a suggestion matching only "Patna" would put the pin anywhere in it.
    const parts = location
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const candidates = parts.length > 1 ? parts.slice(0, -1) : parts;

    let pick: UiNode | undefined;
    let matched: string | undefined;
    for (const part of candidates) {
      const wanted = part.toLowerCase();
      pick = rows.find((n) => {
        const v = (n.text || n.desc).trim().toLowerCase();
        return v.startsWith(wanted) || v.includes(wanted);
      });
      if (pick?.bounds) {
        matched = part;
        break;
      }
    }
    if (!pick?.bounds || !matched) {
      const offered = rows
        .map((n) => (n.text || n.desc).trim())
        .filter((v) => v.length > 3)
        .slice(0, 6);
      throw new Error(
        `Zomato found no location matching "${location}" — none of ${JSON.stringify(candidates)} ` +
          `appeared in its suggestions. On screen it offered: ${JSON.stringify(offered)}`,
      );
    }
    this.matchedArea = matched;
    if (matched !== candidates[0]) {
      this.trace(`"${candidates[0]}" is unknown to Zomato; matched on "${matched}" instead`);
    }
    const chosen = (pick.text || pick.desc).trim();
    this.trace(`location suggestion: "${chosen}"`);
    await s.tap((pick.bounds.x + pick.bounds.x2) / 2, (pick.bounds.y + pick.bounds.y2) / 2);
    await sleep(8000);
    return chosen;
  }

  /**
   * Fill and submit Zomato's address sheet — the same form whether adding or
   * editing. The required "Address details*" field is the only EditText below
   * the map, and the Home/Work/Other chips only render once it is non-empty.
   */
  private async fillAddressForm(
    s: AppiumSession,
    addr: DeliveryAddress,
    recipient?: Recipient,
  ): Promise<void> {
    const details = addr.details?.trim() || addr.location;

    if (!(await s.waitFor(UIA, SEL.addressDetailsHint, 15_000))) {
      throw new Error('Zomato did not show the address form');
    }

    // Let the form settle first: the "…1 km away from your current location"
    // banner arrives a beat after the pin moves and shifts everything below it.
    await sleep(3000);

    // Written through the same verified path as the receiver fields — the
    // label is drawn inside the field's own box, so it is matched by
    // containment, and the value is read back afterwards.
    await this.setLabelledField(s, /address details/i, details);

    const label = addr.label ?? 'Other';
    await this.defocus(s);
    const chip = walk(await this.tree(s)).find((n) => (n.text || n.desc).trim() === label && !!n.bounds);
    if (chip?.bounds) {
      await s.tap((chip.bounds.x + chip.bounds.x2) / 2, (chip.bounds.y + chip.bounds.y2) / 2);
      await sleep(2500);
    }

    // Switch the delivery contact before saving: it is stored ON the address,
    // so it has to be right at the moment the address is written.
    if (recipient) await this.setReceiverDetails(s, recipient);

    // The IME covers the Save button at the bottom of the sheet.
    await this.defocus(s);

    // LAST look at the fields before committing them.
    //
    // Each write is verified at type time, but everything that happens after —
    // defocusing, tapping a label chip, expanding the receiver row, scrolling
    // for it — is a gesture that can land somewhere unintended, and a swipe
    // that reaches the keyboard is glide-typed straight into whichever field
    // still has focus. On the sibling Swiggy adapter exactly that turned a
    // saved address into "Ground Floor, Manimala Bhawan to TT to TT to", and
    // only a re-read at this point caught it (2026-08-18). Without this the
    // corruption is written to the account and delivered to.
    for (const [pattern, wanted] of [
      [/address details/i, details],
      ...(recipient
        ? ([
            [/receiver.?s.? name/i, recipient.name],
            [/receiver.?s.? phone/i, recipient.phone],
          ] as const)
        : []),
    ] as ReadonlyArray<readonly [RegExp, string]>) {
      const field = await this.labelledField(s, pattern);
      if (!field) continue; // scrolled out of view; the read-back at type time stands
      const got = (field.text ?? '').trim();
      const ok = /^\d+$/.test(wanted)
        ? got.replace(/\D/g, '').endsWith(wanted)
        : got.toLowerCase() === wanted.toLowerCase();
      if (!ok) {
        throw new RecipientUnsupportedError(
          `the address sheet now reads "${got}" where "${wanted}" was typed — something was entered ` +
            'into it after the fact, so the address is not safe to save',
        );
      }
    }

    const save = walk(await this.tree(s)).find((n) => (n.text || n.desc).trim() === 'Save address' && !!n.bounds);
    if (!save?.bounds) throw new Error('Could not find the "Save address" button');
    this.trace(`saving address "${details}" as ${label}`);
    await s.tap((save.bounds.x + save.bounds.x2) / 2, (save.bounds.y + save.bounds.y2) / 2);
    await sleep(10_000);
    await this.confirmAddressSheet(s, recipient);
    this.recipientOnAddress = recipient?.phone ?? null;
  }

  /**
   * Point the address's delivery contact at `recipient`.
   *
   * Zomato stores a name and phone ON each address — the saved-address card
   * shows them ("Anshu Kale / Phone number: +91-…") — and the order goes to
   * whoever is on the address it was placed against. The add/edit screen
   * exposes them under "Receiver details for this address": a summary row that
   * expands into two real EditTexts, *prefilled with the account holder's own
   * details*. That prefill is the trap — leave it alone and the food arrives
   * under the account owner's name however carefully the address was set.
   *
   * Unlike Swiggy's Compose form these are genuine EditTexts, so their `text`
   * attribute is both writable and readable, and every write is read back.
   * Verified live 2026-08-06 against Zomato 19.7.6.1.
   */
  private async setReceiverDetails(s: AppiumSession, recipient: Recipient): Promise<void> {
    if (!(await this.expandReceiverRow(s))) {
      throw new RecipientUnsupportedError(
        'the Zomato address screen showed no "Receiver details for this address" section',
      );
    }

    await this.setLabelledField(s, /receiver.?s.? name/i, recipient.name);
    await this.setLabelledField(s, /receiver.?s.? phone/i, recipient.phone);
    this.trace(`receiver set to ${recipient.name} / ${recipient.phone}`);
  }

  /**
   * Make the two receiver fields visible, and say whether they are.
   *
   * Collapsed, the section is a summary row ("Anshu Kale, 9153913097") that
   * has to be tapped; expanded, the labels are already on screen. Tapping an
   * already-expanded row would collapse it again, so the labels are checked
   * first.
   */
  private async expandReceiverRow(s: AppiumSession): Promise<boolean> {
    const labelled = async () =>
      walk(await this.tree(s)).some((n) => /receiver.?s.? name/i.test(n.text || n.desc));
    if (await labelled()) return true;

    // The section sits below "Address details", so typing into that field —
    // and the keyboard that comes with it — routinely pushes it off screen.
    // Absence is only real after scrolling for it.
    let header: UiNode | undefined;
    for (let i = 0; i < 6; i++) {
      header = walk(await this.tree(s)).find((n) =>
        /receiver details for this address/i.test(n.text || n.desc),
      );
      if (header?.bounds) break;
      if (await labelled()) return true;
      // NOT s.scrollDown(): the comment above says the keyboard is expected to
      // be up here, which is exactly when that swipe gets glide-typed into the
      // address field instead of scrolling. See scrollSheet().
      await this.scrollSheet(s);
    }
    if (!header?.bounds) return false;

    // The summary row sits directly under the header.
    const row = walk(await this.tree(s))
      .filter((n) => !!n.bounds && n.bounds.y > header.bounds!.y2 && (n.text || n.desc).trim().length > 3)
      .sort((a, b) => a.bounds!.y - b.bounds!.y)[0];
    if (!row?.bounds) return false;
    await s.tap((row.bounds.x + row.bounds.x2) / 2, (row.bounds.y + row.bounds.y2) / 2);
    await sleep(3500);
    return labelled();
  }

  /**
   * Type `value` into the field whose on-screen label matches, then prove it
   * landed.
   *
   * Zomato draws each label *inside* its EditText's box rather than beside it,
   * so the field is the EditText whose bounds contain the label — which is
   * more reliable than picking by index or by y-order, both of which shift as
   * the keyboard opens and sections expand.
   */
  private async setLabelledField(s: AppiumSession, label: RegExp, value: string): Promise<void> {
    // Addressed as an ELEMENT, never by coordinates. The add-address screen
    // re-lays itself out while being filled in — the "…1 km away from your
    // current location" banner slides in and out, moving every field below it
    // by ~180px — so a tap aimed at bounds read a moment earlier lands on
    // whatever has since slid into that spot. Doing that put the text into
    // Zomato's area-search box and navigated the whole flow away, which
    // surfaced later, confusingly, as "no Receiver details section".
    const el = await this.fieldElement(s, label);
    if (!el) {
      throw new RecipientUnsupportedError(`the Zomato address screen has no field labelled ${label}`);
    }
    await s.click(el);
    await sleep(1200);
    // Editing an existing address leaves the old text in place; clear it. The
    // field has focus now, so these go to it and nowhere else.
    for (let i = 0; i < 60; i++) await s.shell('input', ['keyevent', 'KEYCODE_DEL']);
    await s.sendKeys(el, value);
    await sleep(1500);
    // Deliberately NOT hideKeyboard(): UiAutomator2 implements that as a back
    // press, which on this bottom-sheet screen closes the whole address form
    // and drops the flow back to the location picker. The hierarchy is fully
    // readable with the IME up, so the value is verified where it stands.
    const after = await this.labelledField(s, label);
    const got = (after?.text ?? '').trim();
    const ok = /^\d+$/.test(value)
      ? got.replace(/\D/g, '').endsWith(value)
      : got.toLowerCase() === value.toLowerCase();
    if (!ok) {
      throw new RecipientUnsupportedError(
        `field ${label} did not hold what was typed (wanted "${value}", got "${got}")`,
      );
    }
  }

  /**
   * Clear Zomato's "Confirm your address" sheet, which follows a save.
   *
   * It restates the contact the address will carry ("Test Recipient,
   * 9000000000"), so it is also the last free check that the right person is
   * on it — verified before tapping Yes, never after.
   */
  private async confirmAddressSheet(s: AppiumSession, recipient?: Recipient) {
    const nodes = walk(await this.tree(s));
    if (!nodes.some((n) => /confirm your address/i.test(n.text || n.desc))) return;

    if (recipient) {
      const shown = nodes.map((n) => (n.text || n.desc).trim()).join(' | ');
      if (!mentionsRecipient(shown.toLowerCase(), recipient)) {
        throw new RecipientUnsupportedError(
          `Zomato's confirm sheet does not name ${recipient.name} — refusing to save the address`,
        );
      }
      this.trace(`confirm sheet names ${recipient.name}`);
    }

    const yes = nodes.find((n) => /^yes$/i.test((n.text || n.desc).trim()) && !!n.bounds);
    if (!yes?.bounds) throw new Error('Could not find "Yes" on the confirm-address sheet');
    await s.tap((yes.bounds.x + yes.bounds.x2) / 2, (yes.bounds.y + yes.bounds.y2) / 2);
    await sleep(9000);
  }

  /**
   * Close the soft keyboard without the driver's back-press.
   *
   * `hideKeyboard()` is off limits on the address sheet for exactly that
   * reason. Tapping a section HEADER — inert text, no handler — defocuses the
   * field and drops the IME, leaving the sheet where it is.
   */
  private async defocus(s: AppiumSession) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(await s.keyboardShown())) return;
      const anchor = walk(await this.tree(s)).find(
        (n) =>
          !!n.bounds &&
          /^(delivery details|receiver details for this address)$/i.test((n.text || n.desc).trim()),
      );
      if (!anchor?.bounds) return;
      await s.tap((anchor.bounds.x + anchor.bounds.x2) / 2, (anchor.bounds.y + anchor.bounds.y2) / 2);
      await sleep(2000);
    }
  }

  /**
   * Scroll the address sheet WITHOUT letting the gesture reach the keyboard.
   *
   * `s.scrollDown()` starts its swipe at 75% of screen height, which is inside
   * the IME whenever the IME is up — and on this sheet it routinely is, because
   * everything below "Address details" only comes into view after typing into
   * it. Gboard reads a swipe across itself as GLIDE TYPING: it inserts words
   * into the focused field and the form underneath does not move at all, so the
   * scroll fails AND the address is corrupted. Measured on the sibling Swiggy
   * adapter, where the identical loop turned "Ground Floor, Manimala Bhawan"
   * into "Ground Floor, Manimala Bhawan to TT to TT to" (2026-08-18).
   *
   * `defocus()` is used to drop the IME rather than `hideKeyboard()`, which
   * UiAutomator2 implements as a BACK press and which tears this sheet down.
   */
  private async scrollSheet(s: AppiumSession): Promise<void> {
    await this.defocus(s);
    if (await s.keyboardShown()) {
      throw new RecipientUnsupportedError(
        'the keyboard will not close on the Zomato address sheet — refusing to scroll, because the ' +
          'swipe would be glide-typed into the address field',
      );
    }
    const { width, height } = await s.windowSize();
    await s.swipe(width / 2, height * 0.55, width / 2, height * 0.2, 500);
    await sleep(1600);
  }

  /**
   * The labelled field as an Appium element, addressed by its position among
   * the screen's EditTexts.
   *
   * UiSelector has no way to say "the field I found in that XML", so the node
   * is re-addressed as `className("android.widget.EditText").instance(n)` —
   * and `walk()` yields nodes in document order, which is the order
   * `.instance()` counts in.
   */
  private async fieldElement(s: AppiumSession, label: RegExp): Promise<string | null> {
    const target = await this.labelledField(s, label);
    if (!target) return null;
    const fields = walk(await this.tree(s)).filter((n) => /EditText/i.test(n.cls));
    const idx = fields.findIndex((n) => n === target || boundsKey(n) === boundsKey(target));
    if (idx < 0) return null;
    return s.findOrNull(UIA, `new UiSelector().className("android.widget.EditText").instance(${idx})`);
  }

  /** The EditText whose box encloses the label matching `label`. */
  private async labelledField(s: AppiumSession, label: RegExp): Promise<UiNode | undefined> {
    const nodes = walk(await this.tree(s));
    const tag = nodes.find((n) => label.test(n.text || n.desc) && !/EditText/i.test(n.cls) && !!n.bounds);
    if (!tag?.bounds) return undefined;
    return nodes.find(
      (n) =>
        /EditText/i.test(n.cls) &&
        !!n.bounds &&
        n.bounds.y <= tag.bounds!.y + 12 &&
        n.bounds.y2 >= tag.bounds!.y2 - 12,
    );
  }

  /**
   * Focus a field by its bounds, clear whatever is in it, and type `value`.
   *
   * The tap is confirmed by the keyboard coming up. This matters more than it
   * sounds: after the map pin moves, Zomato slides in a "This address is 1 km
   * away from your current location" banner, which pushes the form down
   * between reading a field's bounds and tapping them. The tap then lands on
   * the "Use current location" row above it and navigates the whole flow back
   * to the location search — which showed up much later as "the address screen
   * showed no Receiver details section".
   */
  private async typeAt(s: AppiumSession, b: NonNullable<UiNode['bounds']>, value: string) {
    await s.tap((b.x + b.x2) / 2, (b.y + b.y2) / 2);
    await sleep(1500);
    if (!(await s.keyboardShown())) {
      throw new RecipientUnsupportedError(
        'a tap meant for a text field did not focus one — the address form moved under it',
      );
    }
    for (let i = 0; i < 60; i++) await s.shell('input', ['keyevent', 'KEYCODE_DEL']);
    if (/^\d+$/.test(value)) {
      // Digits go as keycodes: `input text` writes to an accessibility mirror
      // that some fields never read (see appium.tapAndType).
      await s.shell('input', ['keyevent', ...[...value].map((d) => `KEYCODE_${d}`)]);
    } else {
      await s.shell('input', ['text', value.replace(/ /g, '%s')]);
    }
    await sleep(1500);
  }

  /**
   * Step one of an order for someone else: put `addr` on the account with
   * `recipient` as its delivery contact, and leave it as the ACTIVE location.
   *
   * Order matters, which is why this runs before anything is searched: the
   * active address decides which restaurants Zomato even lists, what delivery
   * costs, and — because the contact lives on the address — whose phone the
   * rider calls. Setting it afterwards would mean pricing a cart against one
   * address and delivering to another.
   *
   * An address already saved for this person is reused rather than duplicated.
   *
   * @returns the address line Zomato ended up showing on the home screen.
   */
  async setRecipientAddress(
    s: AppiumSession,
    addr: DeliveryAddress,
    recipient: Recipient,
  ): Promise<string> {
    if (!(await this.isSessionValid(s))) throw new SessionExpiredError();

    await this.openDeliveryHome(s);
    const header = await this.locationHeader(s);
    if (!header) throw new RecipientUnsupportedError('could not find the location header on the home screen');
    await s.click(header);
    await sleep(6000);

    const reused = await this.selectSavedFor(s, recipient);
    if (reused) return reused;

    const add = walk(await this.tree(s)).find(
      (n) => /^add address$/i.test((n.text || n.desc).trim()) && !!n.bounds,
    );
    if (!add?.bounds) throw new RecipientUnsupportedError('no "Add Address" control on the location picker');
    await s.tap((add.bounds.x + add.bounds.x2) / 2, (add.bounds.y + add.bounds.y2) / 2);
    await sleep(9000);

    await this.searchAreaOnForm(s, addr.location);
    await this.fillAddressForm(s, addr, recipient);

    // Saving drops back to the picker or straight home; either way the new
    // entry has to end up ACTIVE before restaurants mean anything.
    for (let i = 0; i < 6; i++) {
      const onHome = /HomeActivity/i.test(await s.currentActivity());
      if (onHome) {
        const title = await s.findOrNull(UIA, SEL.locationTitle);
        const shown = title ? (await s.text(title).catch(() => '')).trim() : '';
        this.trace(`recipient address active: "${shown}"`);
        this.recipientOnAddress = recipient.phone;
        return shown || recipient.name;
      }
      const picked = await this.selectSavedFor(s, recipient);
      if (picked) return picked;
      await sleep(3000);
    }
    throw new RecipientUnsupportedError(
      'saved the address but Zomato never made it the active location — check the app before ordering',
    );
  }

  /**
   * Select a saved address belonging to `recipient`, if there is one.
   *
   * Zomato prints the contact on the card ("Phone number: +91-…"), so the
   * phone is the strong match and the name the fallback. Only an address that
   * actually names them counts — anything else delivers under the wrong
   * contact.
   */
  private async selectSavedFor(s: AppiumSession, recipient: Recipient): Promise<string | null> {
    const rows = walk(await this.tree(s));
    const hit = rows.find((n) => {
      const v = (n.text || n.desc).trim();
      if (!v || v.length > 140 || !n.bounds) return false;
      return v.replace(/\D/g, '').includes(recipient.phone) ||
        v.toLowerCase().includes(recipient.name.trim().toLowerCase());
    });
    if (!hit?.bounds) return null;

    // The matching leaf may be the phone line; tapping the card itself is what
    // selects it, so aim at the card this line belongs to.
    const card = cardFor(hit, (n) => /phone number/i.test(n.text || n.desc), 4) ?? hit;
    const b = card.bounds ?? hit.bounds;
    this.trace(`reusing saved address for ${recipient.name}`);
    await s.tap((b.x + b.x2) / 2, (b.y + b.y2) / 2);
    await sleep(9000);
    if (!/HomeActivity/i.test(await s.currentActivity())) {
      this.trace('tapping the saved address did not return home; will add a fresh one');
      return null;
    }
    this.recipientOnAddress = recipient.phone;
    const title = await s.findOrNull(UIA, SEL.locationTitle);
    return (title ? (await s.text(title).catch(() => '')).trim() : '') || recipient.name;
  }

  /** Point the add-address map at `location` using the screen's own search. */
  private async searchAreaOnForm(s: AppiumSession, location: string) {
    const entry = walk(await this.tree(s)).find(
      (n) => /search for area/i.test(n.text || n.desc) && !!n.bounds,
    );
    if (!entry?.bounds) {
      this.trace('no area search on the add-address screen; keeping the default pin');
      return;
    }
    await s.tap((entry.bounds.x + entry.bounds.x2) / 2, (entry.bounds.y + entry.bounds.y2) / 2);
    await sleep(4000);
    const field = await s.waitFor(UIA, SEL.locationSearchField, 12_000);
    if (!field) return;
    await s.click(field);
    await sleep(600);
    await s.sendKeys(field, location);
    await sleep(6000);
    await this.pickLocationSuggestion(s, location);
    // The banner that follows a pin move re-lays out the form; give it time
    // before anything reads a field's position.
    await sleep(4000);
  }

  /**
   * The restaurants Zomato lists for the current delivery location.
   *
   * Home cards carry no resource-ids, so each card is identified by its ETA
   * ("25-30 mins") and the rest is read from the same card subtree.
   */
  async listNearbyRestaurants(s: AppiumSession, limit = 20): Promise<NearbyRestaurant[]> {
    const out: NearbyRestaurant[] = [];
    const seen = new Set<string>();

    for (let screen = 0; screen < 6 && out.length < limit; screen++) {
      const root = await this.tree(s);
      for (const eta of walk(root)) {
        const etaText = (eta.text || eta.desc).trim();
        if (!/^\d+\s*[-\u2013]\s*\d+\s*mins?$/i.test(etaText)) continue;

        const card = cardFor(eta, (n) => /^\d+(\.\d+)?$/.test((n.text || n.desc).trim()), 5) ?? eta.parent;
        if (!card) continue;

        const texts = walk(card)
          .map((n) => (n.text || n.desc).trim())
          .filter(Boolean);
        // The name is the longest line that is not the rating, the ETA or an
        // offer blurb. Some cards only expose the name inside an accessibility
        // hint ("Double tap to add X to collections"), so unwrap that.
        const candidates = texts
          .filter((t) => t !== etaText && !/^\d+(\.\d+)?$/.test(t) && !/off|free|items at|₹/i.test(t))
          .map((t) => t.match(/^double tap to add (.+?) to collections$/i)?.[1]?.trim() ?? t)
          .filter((t) => !/^double tap|^tap to/i.test(t));
        const name = candidates.sort((a, b) => b.length - a.length)[0];
        if (!name || seen.has(name)) continue;
        seen.add(name);

        out.push({
          name,
          rating: texts.find((t) => /^\d(\.\d)?$/.test(t)) ?? null,
          eta: etaText,
          offer: texts.find((t) => /off|free|items at/i.test(t)) ?? null,
        });
        if (out.length >= limit) break;
      }
      await s.scrollDown();
      await sleep(1400);
    }
    return out;
  }

  /**
   * Signed in ⇔ the login page is NOT showing. Testing for absence is the
   * reliable direction: the login container has a stable id, whereas the
   * signed-in home screen varies with what Zomato decides to promote.
   */
  async isSessionValid(s: AppiumSession): Promise<boolean> {
    await this.dismissStartupPrompts(s);
    if (await s.findOrNull(UIA, SEL.loginContainer)) return false;
    if (await s.findOrNull(UIA, SEL.loginPhoneField)) return false;
    return true;
  }

  /**
   * Zomato hands over to Play Services for a location prompt on launch, and
   * may show permission dialogs on top of its own UI. None of them belong to
   * the app, so they are cleared before anything else is attempted.
   */
  private async dismissStartupPrompts(s: AppiumSession) {
    for (let round = 0; round < 6; round++) {
      // Matched case-INSENSITIVELY and as a set. The old exact-text list held
      // "Skip", and Play Services' account prompt renders "SKIP", so it was
      // never dismissed — it then steals focus from every later step.
      const el = await s.findOrNull(UIA, SEL.dismissablePrompt);
      if (el) {
        await s.click(el).catch(() => {});
        await sleep(2500);
        continue;
      }

      // Play Services' "Sign in with ease" (MinuteMaidActivity) can arrive
      // with no button this recognises. It is not Zomato's, so back out of it.
      const pkg = await s.currentPackage().catch(() => '');
      if (pkg && pkg !== ZOMATO_PACKAGE && /google|gms/i.test(pkg)) {
        await s.back().catch(() => {});
        await sleep(2500);
        continue;
      }

      // Zomato's own promo sheets ("Join Gold now") cover the home screen and
      // hide the address bar under them. A sheet always brings a full-screen
      // `touch_outside` scrim with it, which is how one is recognised.
      if (pkg === ZOMATO_PACKAGE && (await s.findOrNull(UIA, SEL.sheetScrim))) {
        await s.back().catch(() => {});
        await sleep(2500);
        continue;
      }
      return;
    }
  }

  /** Step 1 of login: submit the phone number so Zomato SMSes an OTP. */
  async requestOtp(s: AppiumSession, phone: string): Promise<void> {
    await this.dismissStartupPrompts(s);

    const field = await s.waitFor(UIA, SEL.loginPhoneField, 30_000);
    if (!field) throw new Error('Could not find the phone-number field — run `npm run calibrate`');

    // A real EditText here (Zomato's login is not Compose), so sendKeys works
    // and is more reliable than injecting keycodes.
    await s.click(field);
    await sleep(500);
    await s.sendKeys(field, phone);
    await sleep(800);

    // Ticking "remember my login" makes the saved session last longer, which
    // is the whole point of logging in once.
    const trust = await s.findOrNull(UIA, SEL.trustDevice);
    if (trust && (await s.attr(trust, 'checked')) === 'false') {
      await s.click(trust).catch(() => {});
      await sleep(500);
    }

    const go = await s.waitFor(UIA, SEL.loginContinue, 10_000);
    if (!go) throw new Error('Could not find the continue/send-OTP button');
    await s.click(go);
    await sleep(6000);

    await this.assertNotBlocked(s);

    const otp = await s.waitFor(UIA, SEL.otpField, 30_000);
    if (!otp) {
      await this.assertNotBlocked(s);
      throw new Error('No OTP screen appeared — Zomato may have silently refused this device');
    }
  }

  /** Step 2 of login: submit the code from the SMS. */
  async submitOtp(s: AppiumSession, otp: string): Promise<void> {
    const fields = await s.findAll(UIA, SEL.otpField);
    if (fields.length === 0) throw new Error('OTP screen is gone; restart the login');

    if (fields.length > 1) {
      // Six single-digit boxes: focus each and send one digit.
      for (let i = 0; i < Math.min(fields.length, otp.length); i++) {
        await s.tapAndType(fields[i]!, otp[i]!);
      }
    } else {
      await s.tapAndType(fields[0]!, otp);
    }
    await sleep(1500);

    const verify = await s.findOrNull(UIA, SEL.otpVerify);
    if (verify) await s.click(verify);

    // Some builds auto-submit; either way, wait for the home screen.
    for (let i = 0; i < 20; i++) {
      await sleep(2000);
      if (await this.isSessionValid(s)) return;
      await this.assertNotBlocked(s);
    }
    throw new Error('OTP submitted but the app never reached the home screen');
  }

  /**
   * Swiggy's app refuses to send an OTP from an emulator and shows a generic
   * error rather than naming the cause. If Zomato does the same, this turns
   * the silence into a diagnosis instead of a timeout.
   */
  private async assertNotBlocked(s: AppiumSession) {
    const banner = await s.findOrNull(UIA, SEL.blockedBanner);
    if (!banner) return;
    const text = await s.text(banner).catch(() => '');
    throw new AttestationBlockedError(
      `${text || 'device integrity check failed'} — an emulator (even un-rooted) may not be able to log in; ` +
        'a real handset would be needed',
    );
  }

  // ── Ordering ─────────────────────────────────────────────────────────────

  /**
   * Resolve the request against the live app and fill the cart. Leaves the
   * app on the cart screen. Must NOT confirm the order.
   */
  async buildCart(s: AppiumSession, req: OrderRequest): Promise<CartSummary> {
    if (!(await this.isSessionValid(s))) throw new SessionExpiredError();

    // Nothing carries over from a previous order: this run has to establish
    // the delivery contact for itself.
    this.recipientOnAddress = null;

    // The address decides which restaurants exist at all, so it is applied
    // before anything is searched — and when the order is for someone else,
    // their contact goes onto that address in the same step, because Zomato
    // delivers to whoever is named on it.
    if (req.recipient) {
      await this.setRecipientAddress(s, req.address, req.recipient);
    } else {
      await this.setDeliveryLocation(s, req.address);
    }
    let restaurantName = await this.openRestaurant(s, req);

    // Clear AFTER opening the restaurant: the "N items added" bar only renders
    // on a menu screen, so clearing from home silently no-ops and the
    // leftovers get ordered and paid for alongside this request. Emptying the
    // cart navigates away, so the menu is re-entered before adding anything.
    if (await this.clearCart(s)) {
      this.trace('cart cleared; re-entering the restaurant');
      await this.openDeliveryHome(s);
      restaurantName = await this.openRestaurant(s, req);
    }
    this.trace(`on menu for "${restaurantName}"`);

    const items: ResolvedItem[] = [];
    for (const want of req.items) items.push(await this.addItem(s, want.query, want.quantity));

    // What the CART says it holds, against what was asked for.
    //
    // Everything above trusts the menu cards; this is the first look at the
    // cart's own count, and it is the only thing that can catch a dish nobody
    // ordered. `subtotalPaise` below is computed from this bot's own claims,
    // so without this an extra item is invisible until it shows up on the bill
    // — and the budget cap would happily pay for it.
    //
    // Whether "N items added" counts units or distinct dishes is NOT
    // calibrated, so both readings are accepted and only a figure that is
    // neither is refused. That still catches a stray item under either
    // meaning, without failing every multi-quantity order on a guess.
    const units = items.reduce((sum, i) => sum + i.quantity, 0);
    const inCart = await this.cartBarCount(s);
    if (inCart !== null && inCart !== units && inCart !== items.length) {
      throw new Error(
        `the cart says "${inCart} items added" but this order is ${units} item(s) across ` +
          `${items.length} dish(es) — something is in the cart that was not ordered. Clear it in the ` +
          'app and retry',
      );
    }
    this.trace(`cart bar count: ${inCart ?? '(unreadable)'} (ordered ${units} across ${items.length})`);

    await this.openCart(s);
    const totalPaise = await this.readTotalPaise(s);
    const subtotalPaise = items.reduce((sum, i) => sum + i.pricePaise * i.quantity, 0);

    return {
      restaurantName,
      items,
      subtotalPaise,
      feesPaise: totalPaise - subtotalPaise,
      totalPaise,
    };
  }

  /**
   * Make the cart's delivery address usable, saving one if the account has none.
   *
   * Zomato will not show ANY payment method — cash included — until an address
   * is saved on the account. There is no "deliver here without saving" path.
   * The bot therefore fills Zomato's own form: the map pin is already where
   * setDeliveryLocation put it, so only the required "Address details*" (floor
   * / house no.) and a label are supplied.
   *
   * The form carries no resource-ids at all, so everything here is located by
   * text and geometry. The Home/Work/Other chips do not render until the
   * details field is non-empty.
   *
   * NOTE: this writes to the user's real Zomato account, and it is a single
   * slot that later orders overwrite — so every order made through this bot
   * carries the ACCOUNT OWNER's name and phone to the restaurant and rider,
   * not the requesting user's.
   */
  /**
   * On the "Select an address" sheet, make the requested location the one that
   * will be delivered to.
   *
   * The account holds ONE address slot, so a request for a different area
   * EDITS that entry rather than adding another. This matters because Zomato
   * delivers to the saved address, not to the map pin — without the edit, a
   * new area's order would arrive at the previous order's door.
   */
  private async pickOrRepointAddress(
    s: AppiumSession,
    addr: DeliveryAddress,
    recipient?: Recipient,
  ): Promise<void> {
    const wanted = addr.location.split(',')[0]!.trim().toLowerCase();
    const list = await this.tree(s);

    // Already have one covering this area? Just use it — unless the order is
    // for someone else, in which case the saved entry must also carry THEIR
    // contact, or it would deliver under the account owner's name.
    const match = walk(list).find((n) => {
      const v = (n.text || n.desc).trim().toLowerCase();
      if (!n.bounds || !v.includes(wanted) || v.length >= 160) return false;
      if (/search for|add address/.test(v)) return false;
      return !recipient || mentionsRecipient(v, recipient);
    });
    if (match?.bounds) {
      this.trace(`saved address already covers "${wanted}"`);
      await s.tap((match.bounds.x + match.bounds.x2) / 2, (match.bounds.y + match.bounds.y2) / 2);
      await sleep(7000);
      this.recipientOnAddress = recipient?.phone ?? null;
      return;
    }

    // Otherwise repoint the existing entry: "..." → Edit Address.
    const savedHeader = walk(list).find((n) => /^saved addresses$/i.test((n.text || n.desc).trim()));
    if (savedHeader) {
      const baseY = savedHeader.bounds?.y ?? 0;
      // The card carries three round controls — overflow, share, camera. The
      // leftmost on the topmost row is the overflow menu holding Edit.
      const overflow = walk(list)
        .filter((n) => {
          const b = n.bounds;
          if (!b || b.y <= baseY) return false;
          const w = b.x2 - b.x;
          return w > 80 && w < 140 && b.y2 - b.y > 80;
        })
        .sort((a, b) => a.bounds!.y - b.bounds!.y || a.bounds!.x - b.bounds!.x)[0];

      if (overflow?.bounds) {
        await s.tap((overflow.bounds.x + overflow.bounds.x2) / 2, (overflow.bounds.y + overflow.bounds.y2) / 2);
        await sleep(4000);

        let edit: UiNode | undefined;
        for (let i = 0; i < 8 && !edit; i++) {
          edit = walk(await this.tree(s)).find((n) => /edit address/i.test((n.text || n.desc).trim()) && !!n.bounds);
          if (!edit) await sleep(1500);
        }
        if (edit?.bounds) {
          this.trace('repointing the saved address via Edit Address');
          await s.tap((edit.bounds.x + edit.bounds.x2) / 2, (edit.bounds.y + edit.bounds.y2) / 2);
          await sleep(8000);
          await this.retargetAddressForm(s, addr, recipient);
          return;
        }
      }
    }

    // No saved address at all: add one.
    const add = walk(list).find((n) => /^add address$/i.test((n.text || n.desc).trim()) && !!n.bounds);
    if (!add?.bounds) throw new Error('Could not add or edit a delivery address');
    this.trace('no saved address; adding one');
    await s.tap((add.bounds.x + add.bounds.x2) / 2, (add.bounds.y + add.bounds.y2) / 2);
    await sleep(8000);
    await this.retargetAddressForm(s, addr, recipient);
  }

  /**
   * On the address form, move it to `addr.location` using the form's own
   * search box, then fill the details and save.
   */
  private async retargetAddressForm(
    s: AppiumSession,
    addr: DeliveryAddress,
    recipient?: Recipient,
  ): Promise<void> {
    const searchHint = walk(await this.tree(s)).find(
      (n) => /search for area/i.test(n.text || n.desc) && !!n.bounds,
    );
    if (searchHint?.bounds) {
      await s.tap((searchHint.bounds.x + searchHint.bounds.x2) / 2, (searchHint.bounds.y + searchHint.bounds.y2) / 2);
      await sleep(4000);
      const field = await s.waitFor(UIA, SEL.locationSearchField, 12_000);
      if (field) {
        await s.click(field);
        await sleep(600);
        await s.sendKeys(field, addr.location);
        await sleep(6000);
        await this.pickLocationSuggestion(s, addr.location);
      }
    }
    await this.fillAddressForm(s, addr, recipient);

    // Saving usually drops back onto the saved-address sheet with the entry
    // now updated; it still has to be chosen before payment appears.
    for (let i = 0; i < 6; i++) {
      if (await s.findOrNull(UIA, SEL.codButton)) return;
      if (await s.findOrNull(UIA, SEL.addressListTitle)) {
        const wanted = addr.location.split(',')[0]!.trim().toLowerCase();
        const row = walk(await this.tree(s)).find((n) => {
          const v = (n.text || n.desc).trim().toLowerCase();
          return !!n.bounds && v.includes(wanted) && v.length < 160 && !/search for|add address/.test(v);
        });
        if (row?.bounds) {
          this.trace('selecting the updated address');
          await s.tap((row.bounds.x + row.bounds.x2) / 2, (row.bounds.y + row.bounds.y2) / 2);
          await sleep(7000);
          return;
        }
      }
      await sleep(2500);
    }
  }

  /**
   * Leave the app on a screen offering payment, i.e. past the address gate.
   * Returns once the "Pay on delivery" control is present.
   */
  private async reachPayment(s: AppiumSession, addr: DeliveryAddress, recipient?: Recipient) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.findCod(s)) {
        // A recipient this run has not yet written onto the address is the
        // same problem as a stale location: the food would go out under the
        // wrong contact. Both are fixed the same way — through the form.
        const contactOk = !recipient || this.recipientOnAddress === recipient.phone;
        if ((await this.deliveringTo(s, addr)) && contactOk) return;
        // Payment is offered, but the single saved address may still point at
        // the previous order's area — and Zomato delivers THERE, not to the
        // map pin. Repoint it before anything can be committed.
        this.trace('saved address does not match the request; repointing');
        const row = await this.findDeliveryRow(s);
        if (!row?.bounds) throw new Error('Could not open the delivery address from the cart');
        await s.tap((row.bounds.x + row.bounds.x2) / 2, (row.bounds.y + row.bounds.y2) / 2);
        await sleep(7000);
        await this.pickOrRepointAddress(s, addr, recipient);
        continue;
      }

      // The cart CTA is a single control whose label changes with what is
      // still missing: "Select address at next step" until an address exists,
      // then "Change payment method". Tapping the latter navigates AWAY from
      // the pay-on-delivery footer, so only the address form is followed.
      const cta = await s.findOrNull(UIA, SEL.addressAction);
      if (cta) {
        const label = (await s.text(cta).catch(() => '')) || '';
        this.trace(`cart CTA: "${label}"`);
        if (/address/i.test(label)) {
          await s.click(cta);
          await sleep(9000);
        }
      }

      if (/LocationActivity/i.test(await s.currentActivity())) {
        // Either the saved-address list, or the add/edit form directly. A
        // transient state that is neither just means the screen is still
        // settling, so leave it for the next pass rather than forcing it.
        if (await s.findOrNull(UIA, SEL.addressListTitle)) {
          await this.pickOrRepointAddress(s, addr, recipient);
        } else if (await s.findOrNull(UIA, SEL.addressDetailsHint)) {
          await this.retargetAddressForm(s, addr, recipient);
        }
      }
      await sleep(3000);
    }
    if (!(await this.findCod(s))) {
      throw new Error('Zomato never offered a payment option for this cart');
    }
    await this.assertDeliveringTo(s, addr);
    if (recipient) await this.assertRecipient(s, recipient);
  }

  /**
   * The pay-on-delivery control, which sits in a footer below the fold on a
   * long cart — so absence is only real after scrolling.
   */
  private async findCod(s: AppiumSession): Promise<string | null> {
    for (let i = 0; i < 5; i++) {
      const el = await s.findOrNull(UIA, SEL.codButton);
      if (el) return el;
      await s.scrollDown();
      await sleep(1500);
    }
    return null;
  }

  /**
   * The pay-on-delivery control together with the label it actually shows.
   *
   * The label is read three ways because the element endpoint cannot be
   * trusted here: on a footer that is plainly rendering "Pay on delivery",
   * Appium's `/element/{id}/text` came back EMPTY (observed 2026-08-15), while
   * the page source carried the string perfectly well. Since the caller
   * refuses to tap a button it cannot identify, a false empty would block
   * every cash order — and papering over it with a default would defeat the
   * check instead.
   */
  private async codControl(s: AppiumSession): Promise<{ el: string; label: string } | null> {
    const el = await this.findCod(s);
    if (!el) return null;
    let label = ((await s.text(el).catch(() => '')) ?? '').trim();
    if (!label) label = ((await s.attr(el, 'content-desc').catch(() => '')) ?? '').trim();
    if (!label) {
      const node = walk(await this.tree(s)).find(
        (n) => n.id === 'button_section1_text_1' && !!(n.text || n.desc).trim(),
      );
      label = ((node?.text || node?.desc) ?? '').trim();
      if (label) this.trace(`COD label recovered from the page source: "${label}"`);
    }
    return { el, label };
  }

  /** The cart's "Delivery at X" row, which sits below the fold. */
  private async findDeliveryRow(s: AppiumSession): Promise<UiNode | undefined> {
    for (let i = 0; i < 8; i++) {
      const row = walk(await this.tree(s)).find(
        (n) => /^delivery at /i.test((n.text || n.desc).trim()) && !!n.bounds,
      );
      if (row) return row;
      await s.scrollDown();
      await sleep(1400);
    }
    return undefined;
  }

  /** Does checkout visibly show the requested location? */
  private async deliveringTo(s: AppiumSession, addr: DeliveryAddress): Promise<boolean> {
    // Verified against the component the geocoder ACCEPTED, and on TOKENS
    // rather than as a substring. Both halves matter: the app rewrites what it
    // was given (picking "Bazar Samiti Road" yields "…, Bazar Samiti, Rampur,
    // Patna, …"), so a verbatim `includes` refuses an address that is exactly
    // right — and this check is a hard stop, so a false negative kills good
    // orders. A trailing road-type word is dropped for the same reason; every
    // other token must still appear, so a different locality cannot pass.
    const wanted = (this.matchedArea ?? addr.location.split(',')[0]!).trim().toLowerCase();
    if (!wanted) return true;
    const tokens = wanted
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .filter((t, i, all) => !(i === all.length - 1 && /^(road|rd|street|st|marg|lane|path)$/.test(t)));
    if (!tokens.length) return true;
    return walk(await this.tree(s)).some((n) => {
      const line = (n.text || n.desc).toLowerCase();
      return tokens.every((t) => line.includes(t));
    });
  }

  /**
   * Refuse to order unless checkout is demonstrably delivering to the address
   * that was asked for.
   *
   * This matters because the account holds ONE saved address that orders
   * overwrite. Zomato delivers to that saved address, not to the map pin — so
   * a request for a different area can silently be delivered to whatever the
   * previous order saved. Checkout often shows only the label ("Delivery at
   * Other"), which proves nothing about where that is.
   *
   * Sending someone's food to a stranger's door is worse than failing, so an
   * unverifiable address is a hard stop rather than a warning.
   */
  private async assertDeliveringTo(s: AppiumSession, addr: DeliveryAddress) {
    if (await this.deliveringTo(s, addr)) {
      this.trace(`checkout confirms delivery to "${addr.location}"`);
      return;
    }
    const shown = walk(await this.tree(s))
      .map((n) => (n.text || n.desc).trim())
      .find((t) => /^delivery at /i.test(t)) ?? '(not shown)';
    throw new Error(
      `Refusing to order: checkout shows "${shown}" and nothing on it mentions ` +
        `"${addr.location}", so the saved address could not be confirmed to point there. ` +
        'The food would go to the wrong place; fix the address in the app and retry.',
    );
  }

  /**
   * Refuse to order unless the delivery contact really is the recipient.
   *
   * Zomato prints the receiver on the cart's delivery row when an address
   * carries one, so that is the primary evidence. Not every build shows it —
   * in which case the fallback is what applyRecipient read back out of the
   * form during this run. Neither ⇒ the order would reach the recipient's
   * door with the account owner's name and number on it, and the rider would
   * ring the wrong person, so this is a hard stop.
   */
  private async assertRecipient(s: AppiumSession, recipient: Recipient) {
    const shown = walk(await this.tree(s)).some((n) =>
      mentionsRecipient((n.text || n.desc).toLowerCase(), recipient),
    );
    if (shown) {
      this.trace(`checkout confirms the receiver is ${recipient.name}`);
      return;
    }
    if (this.recipientOnAddress === recipient.phone) {
      this.trace('checkout does not echo the receiver; relying on the saved form values');
      return;
    }
    throw new RecipientUnsupportedError(
      `checkout does not show ${recipient.name} (${recipient.phone}) as the delivery contact, ` +
        "so the order would go out under the account owner's name and number",
    );
  }

  /** The home screen's address control, whichever id this build uses. */
  private async locationHeader(s: AppiumSession, timeoutMs = 20_000): Promise<string | null> {
    return (
      (await s.waitFor(UIA, SEL.locationHeader, timeoutMs)) ??
      (await s.findOrNull(UIA, SEL.locationHeaderAlt))
    );
  }

  /** The current screen as a navigable view tree. */
  private async tree(s: AppiumSession): Promise<UiNode> {
    return parseHierarchy(await s.source(), ZOMATO_PACKAGE);
  }

  /**
   * Click a node located in a parsed tree. UiSelector has no notion of "the
   * node I found in that XML", so it is re-addressed by resource-id plus its
   * index among same-id nodes, which is the order the source lists them in.
   */
  private async clickNode(s: AppiumSession, root: UiNode, node: UiNode): Promise<boolean> {
    if (node.id) {
      const idx = instanceOf(root, node);
      const el = await s.findOrNull(UIA, `new UiSelector().resourceId("${ZOMATO_PACKAGE}:id/${node.id}").instance(${idx})`);
      if (el) {
        await s.click(el);
        return true;
      }
    }
    // No usable id: fall back to tapping the centre of its bounds.
    if (node.bounds) {
      await s.tap((node.bounds.x + node.bounds.x2) / 2, (node.bounds.y + node.bounds.y2) / 2);
      return true;
    }
    return false;
  }

  /**
   * Empty the cart. Zomato keeps it server-side, so leftovers from an
   * abandoned run would be ordered and paid for alongside the real request.
   */
  /** @returns true if it actually removed something (caller must re-navigate). */
  private async clearCart(s: AppiumSession): Promise<boolean> {
    const bar = await this.cartBar(s);
    if (!bar) return false; // no bar ⇒ nothing in the cart
    await this.clickNode(s, bar.root, bar.action);
    await sleep(7000);

    // Decrement every line until they are all gone. Each removal re-renders
    // the list, so the tree is re-read every iteration.
    for (let i = 0; i < 30; i++) {
      const root = await this.tree(s);
      const minus = find(root, (n) => n.id === 'button_remove')[0];
      if (!minus) break;
      await this.clickNode(s, root, minus);
      await sleep(2500);
      // Removing the last item can pop a confirm dialog.
      const yes = await s.findOrNull(UIA, 'new UiSelector().textMatches("(?i)yes|remove|confirm")');
      if (yes) {
        await s.click(yes).catch(() => {});
        await sleep(2500);
      }
    }

    // Back to the menu, and verify the cart really is empty.
    await s.back().catch(() => {});
    await sleep(4000);
    if (await this.cartBar(s)) {
      throw new Error(
        'Could not empty the existing Zomato cart. Once checkout has been opened, the cart ' +
          "bar jumps to address selection and the cart view can't be reached — remove the " +
          'items in the app, or call removeItem() with the dish name.',
      );
    }
    return true;
  }

  /** Search for the restaurant and open its menu. */
  private async openRestaurant(s: AppiumSession, req: OrderRequest): Promise<string> {
    const term = req.restaurantHint ?? req.items[0]?.query;
    if (!term) throw new Error('Order has no restaurant hint and no items to search by');

    const entry = await s.waitFor(UIA, SEL.searchEntry, 20_000);
    if (!entry) throw new Error('Could not find the home search box');
    await s.click(entry);
    await sleep(3000);

    const box = await s.waitFor(UIA, SEL.searchField, 15_000);
    if (!box) throw new Error('Search page did not open');
    await s.click(box);
    await sleep(600);
    await s.sendKeys(box, term);
    await sleep(4500);

    // Tap the autosuggest entry, then the restaurant card on the results
    // page. Both are TextViews — and the selector MUST exclude EditText,
    // because the search field itself also holds the query text and tapping
    // that just reopens autosuggest.
    const suggestion = await s.waitFor(UIA, SEL.resultName(term), 15_000);
    if (!suggestion) throw new Error(`No Zomato result for "${term}"`);
    await s.click(suggestion);
    await sleep(5000);

    const card = await s.waitFor(UIA, SEL.resultName(term), 15_000);
    if (card) {
      await s.click(card);
      await sleep(7000);
    }

    const act = await s.currentActivity();
    if (!/MenuResCart/i.test(act)) {
      throw new Error(`Could not open "${term}" — ended up on ${act}`);
    }
    const title = await s.findOrNull(UIA, SEL.menuTitle);
    return title ? (await s.text(title).catch(() => term)).trim() || term : term;
  }

  /**
   * Find a dish on the menu and add it.
   *
   * Two things make this harder than it looks. Menus are virtualised, so a
   * dish does not exist in the hierarchy until scrolled into view. And the
   * ADD button must be the one belonging to the matched dish's own card —
   * picking the nearest by pixel distance adds the neighbouring dish, which
   * is how "Veg Taco" once became "Chicken Taco".
   */
  /**
   * The menu card belonging to `nameNode`, or null.
   *
   * Rejected outright if it covers more than one `dish_name`. Every control on
   * these cards is found by resource-id, and each card repeats those ids — so
   * the moment a "card" spans two dishes, `find(card, …)[0]` returns the
   * NEIGHBOUR's button. That is how the sibling Swiggy adapter added a ₹219
   * dish nobody ordered (2026-08-18); the anchoring here is tighter
   * (`dish_name` desc equality), but the structural hole was the same.
   *
   * The climb is NOT shortened to guard this. `cardFor` returns the SHALLOWEST
   * ancestor that holds a control, so a generous limit costs nothing and
   * capping it would only make legitimate cards unreachable — the one-dish
   * check is what makes the result safe. Returning null here fails the order
   * closed, which beats tapping a control that might belong to another dish.
   */
  private cardForDish(nameNode: UiNode): UiNode | null {
    const card = cardFor(
      nameNode,
      (n) => n.id === 'button_add' || n.id === 'dish_stepper' || n.id === 'button_remove',
    );
    if (!card) return null;
    if (find(card, (n) => n.id === 'dish_name').length > 1) return null;
    return card;
  }

  /**
   * How many of `dishName` the menu card says are in the cart, or null when
   * that cannot be read.
   *
   * The number comes from inside `dish_stepper`, never from the card at large:
   * a card also carries its rating and its price, so a bare integer taken from
   * anywhere in it could be either. A card still showing ADD means zero.
   */
  private async quantityOnCard(s: AppiumSession, dishName: string): Promise<number | null> {
    const root = await this.tree(s);
    const nameNode = find(root, (n) => n.id === 'dish_name' && n.desc === dishName)[0];
    if (!nameNode) return null;
    const card = this.cardForDish(nameNode);
    if (!card) return null;
    const stepper = find(card, (n) => n.id === 'dish_stepper')[0];
    if (!stepper) return find(card, (n) => n.id === 'button_add').length ? 0 : null;
    const digits = walk(stepper)
      .map((n) => (n.text || n.desc).trim())
      .find((v) => /^\d+$/.test(v));
    return digits ? Number(digits) : null;
  }

  private async addItem(s: AppiumSession, query: string, quantity: number): Promise<ResolvedItem> {
    const match = (await this.findDish(s, query)) ?? null;
    if (!match) throw new ItemUnresolvableError(query);

    // Converge on the requested quantity by READING the card's stepper, not by
    // counting taps. A blind count cannot tell "the cart already had one" from
    // "my tap missed" — both leave `added` looking right while the cart is
    // wrong, and nothing downstream reads the cart's own lines to catch it.
    // `removeItem` already works this way (the stepper collapsing back to ADD
    // is its verdict); this brings adding up to the same standard.
    let added = (await this.quantityOnCard(s, match.name)) ?? 0;
    if (added) this.trace(`"${match.name}" is already in the cart ×${added}`);

    for (let guard = 0; added < quantity && guard < quantity + 6; guard++) {
      // Re-read the tree each time: adding an item re-renders the card.
      const root = await this.tree(s);
      const nameNode = find(root, (n) => n.id === 'dish_name' && n.desc === match.name)[0];
      if (!nameNode) throw new Error(`"${match.name}" scrolled out of view before it could be added`);
      const card = this.cardForDish(nameNode);
      // Tap the ADD *label*, not `button_add`. Despite the name, button_add is
      // a narrow 70px strip to the RIGHT of the label (the stepper's "+" side)
      // and tapping its centre does nothing at all — which is why items were
      // silently never added and the failure only showed up later as "could
      // not open the cart". `text_view_title` carrying "ADD" is the control a
      // finger actually lands on.
      const add =
        (card && find(card, (n) => n.id === 'text_view_title' && /^add$/i.test(n.text || n.desc))[0]) ??
        (card && find(card, (n) => n.id === 'button_add')[0]) ??
        (card && find(card, (n) => n.id === 'dish_stepper')[0]);
      if (!add?.bounds) throw new Error(`No ADD control on the card for "${match.name}"`);

      // A card at the very bottom of the screen is CLIPPED — its control's box
      // ends exactly at the screen edge and the tap lands on nothing. Scroll it
      // clear and re-locate before tapping.
      const { height } = await s.windowSize();
      if (add.bounds.y2 >= height - 8 || add.bounds.y <= 8) {
        this.trace(`ADD for "${match.name}" is clipped at the screen edge; scrolling it clear`);
        await s.scrollDown();
        await sleep(1600);
        continue; // re-read the tree and try this quantity again
      }

      // By coordinates, deliberately: clickNode re-addresses by resource-id +
      // instance, and every card on screen shares these ids, so the index is
      // not trustworthy — it can add the neighbouring dish.
      await s.tap((add.bounds.x + add.bounds.x2) / 2, (add.bounds.y + add.bounds.y2) / 2);
      await sleep(4000);

      await this.confirmCustomisation(s, match.name);
      await this.dismissUpsell(s);

      const seen = await this.quantityOnCard(s, match.name);
      if (seen === null) {
        // The stepper could not be read on this screen. Fall back to counting
        // the tap — but SAY so, because a silent fallback is indistinguishable
        // from a verified add, and that is the whole failure this replaced.
        this.trace(`could not read the stepper for "${match.name}"; counting the tap instead`);
        added++;
      } else if (seen <= added) {
        throw new Error(
          `"${match.name}" still reads ${seen} after an ADD tap — the control is not responding, so ` +
            'the cart cannot be made to match the order',
        );
      } else {
        added = seen;
        this.trace(`"${match.name}" → ${added}`);
      }
    }
    if (added < quantity) {
      throw new Error(`Could only add ${added} of ${quantity} × "${match.name}"`);
    }

    // The in-menu search leaves the IME up, and the keyboard covers the cart
    // bar at the bottom of the screen — the item is added but nothing can see
    // it. Close the keyboard and the search overlay before moving on.
    await this.closeMenuSearch(s);

    return {
      query,
      matchedName: match.name,
      pricePaise: match.pricePaise,
      quantity,
      confidence: match.confidence,
    };
  }

  /**
   * Remove a dish from the cart using its own menu card.
   *
   * More reliable than going through the cart screen: once checkout has been
   * visited, the cart bar's Continue jumps straight to address selection and
   * the cart view becomes unreachable that way. The menu card, by contrast,
   * always shows a "- qty +" stepper for anything in the cart, and reverts to
   * "ADD" when the last one is removed — which is also the confirmation that
   * it worked.
   */
  async removeItem(s: AppiumSession, dishName: string): Promise<boolean> {
    // Retry the whole approach: a single pass can start from a screen where
    // the dish card is not rendered (the cart fragment, a stale search), and
    // silently do nothing. The cart bar is the only trustworthy verdict.
    for (let attempt = 0; attempt < 3; attempt++) {
      const hit = await this.findDish(s, dishName);
      if (hit) {
        for (let round = 0; round < 30; round++) {
          const root = await this.tree(s);
          const nameNode = find(root, (n) => n.id === 'dish_name' && n.desc === hit.name)[0];
          if (!nameNode) break;
          const card = this.cardForDish(nameNode);
          const minus = card && find(card, (n) => n.id === 'button_remove')[0];
          if (!minus?.bounds) break; // stepper has collapsed back to ADD
          // Tap by coordinates, not resource-id + instance: every stepper on
          // screen shares those ids, so the index is unreliable.
          await s.tap((minus.bounds.x + minus.bounds.x2) / 2, (minus.bounds.y + minus.bounds.y2) / 2);
          await sleep(2500);
        }
      }

      await this.closeMenuSearch(s);
      await sleep(1500);
      if (!(await this.cartBar(s))) {
        this.trace(`cart is empty after removing "${dishName}"`);
        return true;
      }
      this.trace(`still items in the cart after attempt ${attempt + 1}; retrying`);
      await s.back().catch(() => {});
      await sleep(2500);
    }
    return false;
  }

  /**
   * Locate a dish on the open menu.
   *
   * Uses the restaurant's own in-menu search rather than scrolling: menus run
   * to hundreds of virtualised rows, and a dish far down the list simply never
   * enters the hierarchy within any sane scroll budget. Scrolling remains as a
   * fallback for builds where that search is missing.
   */
  private async findDish(
    s: AppiumSession,
    query: string,
  ): Promise<{ name: string; confidence: number; pricePaise: number } | null> {
    this.trace(`findDish("${query}") on ${await s.currentActivity()}`);
    const entry = await s.findOrNull(UIA, SEL.menuSearchEntry);
    this.trace(`  in-menu search entry: ${entry ? 'found' : 'absent'}`);
    if (entry) {
      await s.click(entry);
      await sleep(4000);
      const field = await s.waitFor(UIA, 'new UiSelector().className("android.widget.EditText")', 12_000);
      if (field) {
        await s.click(field);
        await sleep(500);
        await s.sendKeys(field, query);
        await sleep(5000);
        const root = await this.tree(s);
        const candidates = find(root, (n) => n.id === 'dish_name' && !!n.desc).map((n) => n.desc);
        this.trace(`  filtered candidates: ${candidates.length ? candidates.join(' | ') : '(none)'}`);
        const hit = this.bestOnScreen(root, query);
        this.trace(`  best: ${hit ? `${hit.name} @${hit.pricePaise} conf=${hit.confidence.toFixed(2)}` : 'none'}`);
        if (hit) return hit;
      }
      // Nothing matched the filter; drop back to the full menu.
      await s.back().catch(() => {});
      await sleep(2500);
    }

    // The BACK above usually drops the IME with the search overlay, but not
    // always — and scrolling with it up glide-types the swipe into the search
    // field, which silently corrupts the filter and makes the dish "missing".
    // hideKeyboard() is safe HERE (unlike on the address sheet): the menu is a
    // full activity, so a stray back-press semantic does not tear it down.
    if (await s.keyboardShown()) {
      await s.hideKeyboard();
      await sleep(1200);
    }
    for (let screen = 0; screen < 20; screen++) {
      const hit = this.bestOnScreen(await this.tree(s), query);
      if (hit) return hit;
      await s.scrollDown();
      await sleep(1300);
    }
    return null;
  }

  /** Dismiss the keyboard and the in-menu search overlay, if either is up. */
  private async closeMenuSearch(s: AppiumSession) {
    if (await s.keyboardShown()) {
      await s.hideKeyboard();
      await sleep(1500);
    }
    if (await this.cartBar(s)) return; // bar visible ⇒ nothing else to close
    await s.back().catch(() => {});
    await sleep(3000);
  }

  /** Best acceptable dish among the cards currently in the hierarchy. */
  private bestOnScreen(
    root: UiNode,
    query: string,
  ): { name: string; confidence: number; pricePaise: number } | null {
    let best: { name: string; confidence: number; pricePaise: number } | null = null;
    for (const nameNode of find(root, (n) => n.id === 'dish_name' && !!n.desc)) {
      // Hard gate before scoring: a veg/non-veg (or protein) mismatch is the
      // wrong dish outright, however well the rest of the name matches.
      if (dietConflict(query, nameNode.desc)) continue;
      const confidence = score(query, nameNode.desc);
      if (confidence < MIN_CONFIDENCE) continue;
      if (best && confidence <= best.confidence) continue;

      const card = this.cardForDish(nameNode);
      if (!card) continue;
      const pricePaise = this.priceOf(card);
      if (pricePaise === null) continue;
      best = { name: nameNode.desc, confidence, pricePaise };
    }
    return best;
  }

  /**
   * The payable price on a dish card.
   *
   * A card may carry several price nodes and they do not all mean the same
   * thing, so the order below is the whole point:
   *
   *   dish_discount_text     "Get for ₹205" — the offer price, beats everything
   *   dish_final_price       "₹949"         — what is charged today
   *   dish_final_unit_price  older builds' name for the same thing
   *   dish_original_price    "₹1669"        — struck through; a LAST resort
   *
   * `dish_final_price` was missing from this list, and that alone broke every
   * order: cards using it resolved to no price, `bestOnScreen` skipped them,
   * and an exact name match still came back "item_unresolvable". Reading
   * `dish_original_price` instead would have been worse than failing — it
   * overstates the cart and corrupts the budget check.
   */
  private priceOf(card: UiNode): number | null {
    const read = (id: string) => {
      const n = find(card, (x) => x.id === id && !!(x.desc || x.text))[0];
      if (!n) return null;
      try {
        return parsePaise(n.desc || n.text);
      } catch {
        return null;
      }
    };
    return (
      read('dish_discount_text') ??
      read('dish_final_price') ??
      read('dish_final_unit_price') ??
      read('dish_original_price')
    );
  }

  /** Customisable dishes open a sheet that must be confirmed. */
  private async confirmCustomisation(s: AppiumSession, dish: string) {
    const sheet = await s.findOrNull(UIA, SEL.customiseConfirm);
    if (!sheet) return;
    await s.click(sheet).catch(() => {});
    await sleep(4000);
    // A required choice the bot cannot make would leave the sheet up.
    if (await s.findOrNull(UIA, SEL.customiseConfirm)) {
      throw new Error(`"${dish}" needs a required customisation this bot can't choose`);
    }
  }

  /** After adding, Zomato pushes a "you will love pairing it with" sheet. */
  private async dismissUpsell(s: AppiumSession) {
    const sheet = await s.findOrNull(UIA, SEL.upsellSheet);
    if (!sheet) return;
    await s.back().catch(() => {});
    await sleep(2500);
  }

  /**
   * Clear the Zomato Gold sheet if it is covering the screen, and say whether
   * anything was dismissed.
   *
   * Dismissed by its ✕ — deliberately NOT by any button on it, because the
   * primary one is "Add Gold to cart" and tapping that buys the subscription.
   * BACK is the fallback; if neither works the caller is told, rather than
   * being left to conclude that whatever is underneath does not exist. That is
   * exactly what happened before this existed: the cart opened, this sheet
   * covered it, and the run reported "Could not open the Zomato cart" with
   * five later steps failing behind it (2026-08-18).
   */
  private async dismissGoldSheet(s: AppiumSession): Promise<boolean> {
    const showing = async () =>
      GOLD_SHEET.test(
        walk(await this.tree(s))
          .map((n) => (n.text || n.desc).trim())
          .join(' | '),
      );
    if (!(await showing())) return false;
    this.trace('Zomato Gold sheet is up; dismissing it (never its button)');

    // BACK first, and deliberately so: it closes a modal without touching
    // anything on it, where hunting for a ✕ risks tapping a same-looking icon
    // that belongs to the screen underneath (the cart has one on its "Coupon
    // not applied" row). Only if the sheet survives is its own close control
    // sought, and then by content-desc alone — never by a bare glyph, and
    // never by anything whose own text is the subscription CTA.
    await s.back().catch(() => {});
    await sleep(3000);
    if (!(await showing())) return true;

    const closer = walk(await this.tree(s)).find(
      (n) =>
        !!n.bounds &&
        /close|cross|dismiss/i.test(n.desc) &&
        !SUBSCRIPTION_TRAP.test((n.text || n.desc).trim()),
    );
    if (closer?.bounds) {
      await s.tap((closer.bounds.x + closer.bounds.x2) / 2, (closer.bounds.y + closer.bounds.y2) / 2);
      await sleep(3000);
    }
    return true;
  }

  /**
   * Open the cart via the bottom bar.
   *
   * The bar is a pair: title="N items added" and right_title="Continue".
   * `right_title` alone is NOT a usable anchor — Zomato reuses that id for
   * bill rows and offer rows, so the first match is often something else
   * entirely. Anchor on the "items added" label and take the action control
   * from the same bar.
   */
  private async cartBar(s: AppiumSession): Promise<{ root: UiNode; action: UiNode } | null> {
    const root = await this.tree(s);
    const label = find(root, (n) => /^\d+\s+items?\s+added$/i.test((n.desc || n.text).trim()))[0];
    if (!label) return null;
    const bar = cardFor(label, (n) => n.id === 'right_title');
    const action = bar && find(bar, (n) => n.id === 'right_title')[0];
    return action ? { root, action } : null;
  }

  /**
   * The number on the cart bar ("3 items added"), or null if the bar is not up.
   *
   * Null is not "empty": the bar is absent on screens that are not a menu, and
   * treating that as zero would report an emptied cart that is actually full.
   */
  private async cartBarCount(s: AppiumSession): Promise<number | null> {
    const label = find(await this.tree(s), (n) =>
      /^\d+\s+items?\s+added$/i.test((n.desc || n.text).trim()),
    )[0];
    if (!label) return null;
    const m = /^(\d+)/.exec((label.desc || label.text).trim());
    return m ? Number(m[1]) : null;
  }

  private async openCart(s: AppiumSession) {
    await this.closeMenuSearch(s);
    for (let attempt = 0; attempt < 4; attempt++) {
      const bar = await this.cartBar(s);
      if (!bar) {
        await sleep(2500);
        continue;
      }
      await this.clickNode(s, bar.root, bar.action);
      await sleep(8000);
      // The Gold sheet slides up over the cart as it opens, and while it is
      // there every read is of the sheet — so clear it BEFORE judging whether
      // the cart appeared.
      await this.dismissGoldSheet(s);
      // Tapping the bar does not always land on the cart — verify by the bill,
      // otherwise later steps read an empty screen and conclude, wrongly, that
      // no payment is on offer.
      if (await this.onCart(s)) return;
      this.trace('cart did not open on that tap; retrying');
    }
    if (await this.dismissGoldSheet(s)) {
      if (await this.onCart(s)) return;
    }
    if (await this.onCart(s)) return;
    throw new Error('Could not open the Zomato cart');
  }

  /** Are we looking at the cart? The bill line is the tell. */
  private async onCart(s: AppiumSession): Promise<boolean> {
    return walk(await this.tree(s)).some((n) =>
      /total bill|to pay/i.test((n.text || n.desc).trim()),
    );
  }

  private async readTotalPaise(s: AppiumSession): Promise<number> {
    // The bill line is a SINGLE node holding label and amounts together, e.g.
    // "Total Bill \u20b9465.12 \u20b9229.22" — struck-through original first,
    // payable second. So the last amount in the string is what is charged.
    // It sits below the fold, hence the scroll.
    for (let attempt = 0; attempt < 8; attempt++) {
      const root = await this.tree(s);
      for (const n of find(root, (x) => /total bill|grand total|to pay/i.test((x.text || x.desc)))) {
        const raw = (n.text || n.desc).trim();
        const amounts = raw.match(/\u20b9\s?[\d,]+(?:\.\d+)?/g);
        if (!amounts?.length) continue;
        try {
          return parsePaise(amounts[amounts.length - 1]!);
        } catch {
          /* keep looking */
        }
      }
      await s.scrollDown();
      await sleep(1500);
    }
    throw new Error('Could not read the bill total from the cart');
  }

  /**
   * Confirm and pay. THIS COMMITS THE ORDER — real food, and either real money
   * off the wallet now or real cash owed on delivery. Called once, never
   * auto-retried.
   *
   * Continues from where buildCart left off: cart filled, on the cart screen.
   */
  async placeOrder(s: AppiumSession, req: OrderRequest): Promise<PlacedOrder> {
    await this.reachPayment(s, req.address, req.recipient);
    return req.payment === 'zomato_money'
      ? this.payWithZomatoMoney(s, req)
      : this.payOnDelivery(s, req);
  }

  /**
   * Pay from the Zomato Money wallet. THIS COMMITS THE ORDER and the money
   * leaves the wallet immediately — unlike cash on delivery, there is no gap in
   * which a person could refuse the food.
   *
   * The wallet is the one prepaid method a bot can finish on its own: the
   * balance is already held by Zomato, so spending it needs no bank round-trip,
   * no CVV and no 3DS OTP. Everything else on that screen does.
   *
   * Every step that could go wrong takes the SAME exit — a
   * PaymentUnavailableError raised before anything is tapped — because the
   * alternative, quietly falling back to the cash button sitting next to it,
   * would put a stranger's cash obligation on someone's doorstep.
   */
  private async payWithZomatoMoney(s: AppiumSession, req: OrderRequest): Promise<PlacedOrder> {
    // Price it from the cart footer first: once the payment screen is open the
    // bill breakdown is gone, and the cap has to be checked against a figure
    // read on a screen we can still verify the address on.
    const cartTotalPaise = await this.payableTotalPaise(s);
    this.assertWithinCap(cartTotalPaise, req);

    await this.openPaymentScreen(s);

    const wallet = await this.findWalletRow(s);
    if (!wallet) {
      throw new PaymentUnavailableError(
        'zomato_money',
        'the payment screen lists no "Zomato Money" option — the wallet may not be ' +
          'enabled on this account, or this build hides it until it has a balance',
      );
    }
    if (wallet.balancePaise === null) {
      throw new PaymentUnavailableError(
        'zomato_money',
        `found the wallet row (${JSON.stringify(wallet.label)}) but no balance on it, so there is ` +
          'no way to know it covers the bill',
      );
    }
    this.trace(`Zomato Money balance: ${rupees(wallet.balancePaise)}`);

    // Partial wallet payment is not usable unattended: Zomato would apply what
    // there is and ask for the rest by card or UPI, which needs an OTP nobody
    // is here to type. So the balance must cover the whole bill.
    if (wallet.balancePaise < cartTotalPaise) {
      throw new PaymentUnavailableError(
        'zomato_money',
        `balance ${rupees(wallet.balancePaise)} does not cover the bill ${rupees(cartTotalPaise)} — ` +
          'top the wallet up in the app, or order with "payment": "cod"',
        wallet.balancePaise,
      );
    }

    await this.selectWallet(s, wallet);

    // The CTA carries the figure that will actually be charged, and it is not
    // always the cart's: a wallet promo or a re-applied offer can move it
    // between screens. Whatever it says is what the cap is judged against.
    const cta = await this.findPayCta(s);
    if (!cta?.bounds) {
      throw new PaymentUnavailableError(
        'zomato_money',
        'no pay button appeared after selecting the wallet',
        wallet.balancePaise,
      );
    }
    const ctaText = (cta.text || cta.desc).trim();
    const chargedPaise = parseAmountPaise(ctaText) ?? cartTotalPaise;
    this.assertWithinCap(chargedPaise, req);
    if (chargedPaise > wallet.balancePaise) {
      throw new PaymentUnavailableError(
        'zomato_money',
        `the pay button asks for ${rupees(chargedPaise)}, more than the ${rupees(wallet.balancePaise)} in the wallet`,
        wallet.balancePaise,
      );
    }

    this.trace(`about to commit: "${ctaText}" for ${chargedPaise} paise from Zomato Money`);
    await s.tap((cta.bounds.x + cta.bounds.x2) / 2, (cta.bounds.y + cta.bounds.y2) / 2);

    // Past this point the order may exist even if the confirmation is never
    // read, and the wallet may already have been debited.
    const confirmed = await s.waitFor(UIA, SEL.orderConfirmed, 90_000);
    if (!confirmed) {
      throw new Error(
        'Tapped pay with Zomato Money but saw no confirmation screen — CHECK THE APP and the ' +
          'wallet balance before retrying, the order may have gone through and the money may already be spent',
      );
    }
    return {
      platformOrderId: await this.readOrderId(s),
      totalPaise: chargedPaise,
      paymentMethod: 'zomato_money',
      walletBalancePaise: wallet.balancePaise,
    };
  }

  /**
   * Open the list of payment methods, i.e. get off the cart's two-button
   * footer and onto the screen where the wallet lives.
   *
   * "Pay now" (`button_section2_text_1`) is the door, and it is deliberately
   * checked by its LABEL before being tapped: it sits directly beside the cash
   * button that commits an order, and the two swap places between builds.
   */
  private async openPaymentScreen(s: AppiumSession): Promise<void> {
    if (await this.onPaymentScreen(s)) return;

    const payNow = await s.findOrNull(UIA, SEL.payNowButton);
    if (payNow) {
      const label = (await s.text(payNow).catch(() => '')) || '';
      // "Pay on delivery" in this slot would be the COD commit — never tapped
      // here, since this method must not place anything.
      if (/delivery|cash/i.test(label)) {
        throw new PaymentUnavailableError(
          'zomato_money',
          `the "pay now" slot reads "${label}", which is the cash-on-delivery commit — refusing to tap it`,
        );
      }
      this.trace(`opening payment methods via "${label || 'Pay now'}"`);
      await s.click(payNow);
      // Generously: this screen fetches the account's methods over the network,
      // and a fixed 8s wait read the still-loading cart as "no payment screen"
      // on a perfectly good tap. Polling to 30s costs nothing when it is quick.
      if (await this.waitForPaymentScreen(s, 30_000)) return;

      // The tap may simply not have landed — `button_section2_text_1` is the
      // LABEL inside the red button, the same shape as the ADD control that
      // silently did nothing until it was aimed at the label instead. Aim at
      // the button's own box once before giving up.
      const box = walk(await this.tree(s)).find((n) => n.id === 'button_section2_text_1' && !!n.bounds);
      if (box?.bounds) {
        this.trace('retrying "Pay now" by its bounds');
        await s.tap((box.bounds.x + box.bounds.x2) / 2, (box.bounds.y + box.bounds.y2) / 2);
        if (await this.waitForPaymentScreen(s, 20_000)) return;
      }
    }

    // Some builds route through the cart CTA instead, which reads "Change
    // payment method" once an address exists.
    const cta = await s.findOrNull(UIA, SEL.addressAction);
    if (cta) {
      const label = (await s.text(cta).catch(() => '')) || '';
      if (/payment/i.test(label)) {
        this.trace(`opening payment methods via "${label}"`);
        await s.click(cta);
        if (await this.waitForPaymentScreen(s, 30_000)) return;
      }
    }
    if (await this.onPaymentScreen(s)) return;
    throw new PaymentUnavailableError(
      'zomato_money',
      'could not open the payment-methods screen from the cart',
    );
  }

  /** Poll for the payment screen, since it loads the account's methods over the network. */
  private async waitForPaymentScreen(s: AppiumSession, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this.onPaymentScreen(s)) return true;
      if (Date.now() >= deadline) return false;
      await sleep(2500);
    }
  }

  /**
   * Is a payment-method list on screen?
   *
   * Four independent tells, because the header wording varies by build. The
   * activity name is the strongest — but note what is NOT used: the cart's own
   * "Cash or UPI" subtitle. Treating a bare "UPI" as proof would call the CART
   * a payment screen, and the wallet would then be looked for on a screen that
   * has none.
   */
  private async onPaymentScreen(s: AppiumSession): Promise<boolean> {
    if (/payment|checkout\.pay/i.test(await s.currentActivity().catch(() => ''))) return true;
    if (await s.findOrNull(UIA, SEL.paymentScreenTitle)) return true;
    if (await s.findOrNull(UIA, SEL.zomatoMoneyRow)) return true;
    return !!(await s.findOrNull(UIA, SEL.paymentMethodList));
  }

  /**
   * The Zomato Money row, its balance, and the card it belongs to.
   *
   * The balance is read from the wallet's own card subtree rather than from the
   * first ₹ on screen — the payment list is full of other amounts (the bill
   * header, "₹50 cashback" strips, other methods' offers) and picking the wrong
   * one would authorise a payment the wallet cannot actually cover.
   *
   * Below-the-fold rows are real, so absence only counts after scrolling.
   */
  private async findWalletRow(
    s: AppiumSession,
  ): Promise<{ node: UiNode; card: UiNode; label: string; balancePaise: number | null } | null> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const root = await this.tree(s);
      const node = walk(root).find((n) => WALLET_NAME.test(n.text || n.desc) && !!n.bounds);
      if (node) {
        // Climb to the smallest subtree that also holds an amount or a toggle:
        // that is the row, and nothing in it belongs to a neighbouring method.
        const card =
          cardFor(node, (n) => parseAmountPaise(n.text || n.desc) !== null || isToggle(n), 5) ??
          node.parent ??
          node;
        const label = (node.text || node.desc).trim();
        const balancePaise = walk(card)
          .map((n) => (n.text || n.desc).trim())
          // "₹500 off" and similar promos are not balances.
          .filter((v) => v && !/off\b|cashback|save|discount/i.test(v))
          .map(parseAmountPaise)
          .find((p): p is number => p !== null) ?? null;
        return { node, card, label, balancePaise };
      }
      await s.scrollDown();
      await sleep(1500);
    }
    return null;
  }

  /**
   * Make Zomato Money the selected method, and prove it.
   *
   * "Prove it" is the point: the pay button charges whatever is selected, and
   * the default selection on that screen is usually a saved card or UPI. A tap
   * that silently missed would otherwise be discovered as a card payment that
   * hangs waiting for an OTP — or worse, one that goes through.
   */
  private async selectWallet(
    s: AppiumSession,
    wallet: { node: UiNode; card: UiNode; label: string },
  ): Promise<void> {
    // Scoped to the wallet's own card, and to wordings that actually mean "not
    // enough". A bare "Add money" link sits beside the wallet whatever the
    // balance is, so treating that as a shortfall would refuse every order.
    const shortfall = walk(wallet.card)
      .map((n) => (n.text || n.desc).trim())
      .find((v) => /insufficient|not enough|low balance/i.test(v));
    if (shortfall) {
      throw new PaymentUnavailableError('zomato_money', `the wallet row says "${shortfall}"`);
    }

    if (walletSelected(wallet.card)) {
      this.trace('Zomato Money is already the selected method');
      return;
    }

    // Prefer the row's own toggle/radio; fall back to the row itself, which is
    // tappable on builds that render the control as an undecorated view.
    const target = walk(wallet.card).find((n) => isToggle(n) && !!n.bounds) ?? wallet.node;
    const b = target.bounds ?? wallet.node.bounds;
    if (!b) throw new PaymentUnavailableError('zomato_money', 'the wallet row has no tappable bounds');
    await s.tap((b.x + b.x2) / 2, (b.y + b.y2) / 2);
    await sleep(4000);

    for (let attempt = 0; attempt < 3; attempt++) {
      const root = await this.tree(s);
      const again = walk(root).find((n) => WALLET_NAME.test(n.text || n.desc));
      const card = again
        ? (cardFor(again, (n) => isToggle(n) || parseAmountPaise(n.text || n.desc) !== null, 5) ??
          again.parent ??
          again)
        : null;
      if (card && walletSelected(card)) {
        this.trace('Zomato Money selected');
        return;
      }
      // Some builds show no state on the row at all and instead rewrite the
      // pay button — "Pay ₹197.72 using Zomato Money". That is just as good a
      // proof, and on those builds it is the only one available.
      if (walk(root).some((n) => /pay\b/i.test(n.text || n.desc) && WALLET_NAME.test(n.text || n.desc))) {
        this.trace('pay button names Zomato Money');
        return;
      }
      await sleep(2500);
    }
    throw new PaymentUnavailableError(
      'zomato_money',
      'tapped the Zomato Money row but the screen never showed it as the selected method — ' +
        'refusing to press pay, because that would charge whatever is selected instead',
    );
  }

  /**
   * The button that commits a wallet payment.
   *
   * Anything mentioning delivery or cash is excluded outright: on this screen
   * that is the COD commit, and tapping it would place an order the caller
   * asked to pay for from the wallet.
   */
  private async findPayCta(s: AppiumSession): Promise<UiNode | undefined> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const hit = walk(await this.tree(s)).find((n) => {
        const v = (n.text || n.desc).trim();
        if (!v || v.length > 60 || !n.bounds) return false;
        if (/on delivery|cash|add money|recharge/i.test(v)) return false;
        return /^(pay|proceed to pay|make payment|place order|confirm (and )?pay)\b/i.test(v);
      });
      if (hit) return hit;
      await s.scrollDown();
      await sleep(1500);
    }
    return undefined;
  }

  /** The bill as the cart's own footer states it, falling back to the bill row. */
  private async payableTotalPaise(s: AppiumSession): Promise<number> {
    const amountEl = await s.findOrNull(UIA, SEL.toPayAmount);
    return amountEl ? parsePaise(await s.text(amountEl)) : this.readTotalPaise(s);
  }

  /** The caller's ceiling, re-checked against a live figure. */
  private assertWithinCap(totalPaise: number, req: OrderRequest): void {
    if (totalPaise > req.maxTotalPaise) {
      throw new Error(`Total ${totalPaise} exceeds cap ${req.maxTotalPaise} at payment time`);
    }
  }

  /** The order id off the confirmation screen; "unknown" is not fatal. */
  private async readOrderId(s: AppiumSession): Promise<string> {
    const idEl = await s.findOrNull(UIA, 'new UiSelector().textMatches("(?i).*order.*(id|#).*")');
    return idEl ? (await s.text(idEl).catch(() => '')).trim() || 'unknown' : 'unknown';
  }

  /**
   * Confirm and pay by cash on delivery. THIS COMMITS THE ORDER — real food,
   * real money on delivery.
   */
  private async payOnDelivery(s: AppiumSession, req: OrderRequest): Promise<PlacedOrder> {
    const control = await this.codControl(s);
    if (!control) throw new Error('Zomato is not offering Cash on Delivery for this order');
    const { el: cod, label } = control;
    // No default. This check exists to stop the bot committing an order through
    // a button it has not identified, and defaulting an unreadable label to
    // "Pay on delivery" made it pass on exactly the evidence it was meant to
    // demand. An unreadable button is an unidentified button.
    if (!/delivery/i.test(label)) {
      throw new Error(
        `Expected a pay-on-delivery button, found ${label ? `"${label}"` : 'one whose label could not be read'} — refusing to tap it`,
      );
    }

    // The amount shown beside the button is the authoritative figure, and this
    // is the LAST check before the order is committed.
    const totalPaise = await this.payableTotalPaise(s);
    this.trace(`about to commit: ${label} for ${totalPaise} paise`);
    this.assertWithinCap(totalPaise, req);

    await s.click(cod);

    // Past this point the order may exist even if the confirmation is never
    // read, so callers MUST treat any failure below as "possibly placed".
    const confirmed = await s.waitFor(UIA, SEL.orderConfirmed, 90_000);
    if (!confirmed) {
      throw new Error(
        'Tapped pay-on-delivery but saw no confirmation screen — CHECK THE APP before retrying, ' +
          'the order may have gone through',
      );
    }

    return {
      platformOrderId: await this.readOrderId(s),
      totalPaise,
      paymentMethod: 'cod',
    };
  }
}

export { NoSuchElementError };
