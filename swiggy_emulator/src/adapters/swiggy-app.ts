/**
 * Swiggy ANDROID APP adapter — one job: put an address on the account with
 * somebody else's name and number on it.
 *
 * ── Why this exists at all ────────────────────────────────────────────────
 * The Swiggy website has no "ordering for someone else" control anywhere: its
 * save-address form is map, Door/Flat, Area, Landmark, label, and nothing else
 * (verified 2026-08-06). The Android app does have one —
 * `AddressFormActivityV2` opens with a **Receiver Details** section whose "Use
 * my account details" checkbox, once unticked, reveals *Receiver name* and
 * *Receiver's number*.
 *
 * This file was written when the project ordered through the website and the
 * app only wrote the address. That split is gone: the app drives the whole
 * order now. The header used to claim the app "CANNOT place the order" because
 * `ViewCartLynxActivity` "exposes no accessibility tree at all". That was
 * measured on a screen that had not finished loading — the same activity dumps
 * 26 nodes with a readable bill once polled (2026-08-17). See
 * `src/mobile/lynx.ts`.
 *
 * ── Two things about this screen ──────────────────────────────────────────
 *  1. The form is Compose: the fields carry no resource-ids, only
 *     content-desc, and `sendKeys` writes to an accessibility mirror the app
 *     never reads. Tap the field, then inject with `adb shell input`.
 *  2. That same content-desc echoes the typed value back —
 *     "Text Field, Receiver name *, Anita Kumari" — which is the only
 *     trustworthy confirmation that a write landed. Every field here is read
 *     back after typing, because a silently-empty receiver means the food
 *     turns up under the account owner's name.
 *
 * Selectors were captured live; see `.calibration/app-address-facts.json`.
 */
import { AppiumSession, sleep, type Caps } from '../mobile/appium.js';
import { parseHierarchy, walk, type UiNode } from '../mobile/hierarchy.js';
import { RecipientUnsupportedError, type DeliveryAddress, type Recipient } from '../core/types.js';
import { SWIGGY_PACKAGE } from '../mobile/lynx.js';

export { SWIGGY_PACKAGE };

const ID = (name: string) => `new UiSelector().resourceId("${SWIGGY_PACKAGE}:id/${name}")`;

const SEL = {
  // --- home (HomeActivity) ---
  addressWidget: ID('address_selector_area'),
  /** Cold-start bottom sheet: "Select Delivery Address" over the home screen. */
  startupAddressSheet: ID('select_location'),
  startupSheetManual: 'new UiSelector().textContains("Enter Location Manually")',
  addressTitle: ID('title_tv'),
  /** Present on the signed-in home screen; absent on the login screen. */
  profile: ID('profile_iv'),

  // --- login (LoginActivityV2) — used only to detect a signed-out app ---
  loginPhoneField: ID('phoneNumberField'),

  // --- address list (SearchLocationActivityV3) ---
  addNewAddress: 'new UiSelector().descriptionMatches("(?i)add new\\\\s*\\naddress|add new address")',
  addressSearchHint: 'new UiSelector().textContains("Search an area or address")',

  // --- map step (AddressActivityV5) ---
  /**
   * Identified by content-desc, not resource-id: the same control reports
   * both on some builds and only the description on others, and anchoring on
   * the id alone made the map step look like it had no confirm button.
   */
  confirmPin: 'new UiSelector().description("confirm_and_proceed_button")',
  confirmPinById: ID('confirm_and_proceed_button'),

  // --- the form (AddressFormActivityV2), all Compose ---
  receiverHeader: 'new UiSelector().text("Receiver Details")',
  saveButton: ID('save_address_button'),
  /** Same control, described rather than id'd — builds differ (see confirmPin). */
  saveButtonByDesc: 'new UiSelector().description("save_address_button")',
} as const;

const UIA = '-android uiautomator' as const;

/** Activity names, which is how progress through the flow is verified. */
const ACT = {
  // `HomeIcon` is the launcher alias a cold start lands on — same screen, and
  // it is where the "Select Delivery Address" sheet appears.
  home: /HomeActivity|HomeIcon/i,
  login: /LoginActivity/i,
  list: /SearchLocationActivity/i,
  map: /AddressActivityV5/i,
  form: /AddressFormActivity/i,
} as const;

/**
 * A Compose text field, as the hierarchy exposes it: everything lives in the
 * content-desc, in the form "Text Field[is editing], <label>[, <value>]".
 */
interface Field {
  node: UiNode;
  label: string;
  value: string;
}

function parseField(node: UiNode): Field | null {
  const desc = node.desc;
  if (!/^Text Field/i.test(desc)) return null;
  // Drop the "Text Field" / "Text Fieldis editing" prefix, then the first
  // remaining segment is the label and whatever follows is the current value.
  const rest = desc.replace(/^Text Field(is editing)?,\s*/i, '');
  const [label, ...value] = rest.split(',');
  return {
    node,
    label: (label ?? '').trim(),
    // The join keeps any commas that belong to the value itself ("Flat 3B,
    // Sun Apartments"). What must come off is the accessibility chatter the
    // app appends to a focused field — ", Insertion point at the end" — which
    // otherwise makes a perfectly good write fail its own read-back.
    value: value
      .join(',')
      .replace(/,?\s*insertion point[^,]*$/i, '')
      .replace(/,?\s*is editing$/i, '')
      .trim()
      .replace(/,$/, '')
      .trim(),
  };
}

export class SwiggyAppAdapter {
  readonly platform = 'swiggy' as const;

  /**
   * The part of the requested locality that Swiggy's geocoder actually matched.
   *
   * Read by the caller to verify the saved address afterwards: checking the
   * home screen for a component the geocoder never accepted would fail a run
   * that in fact landed exactly where it was asked to.
   */
  private matchedArea: string | null = null;
  get areaMatched(): string | null {
    return this.matchedArea;
  }

  private readonly debug = process.env.SWIGGY_DEBUG === '1';
  private trace(msg: string) {
    if (this.debug) console.error(`  [swiggy-app] ${msg}`);
  }

  /**
   * Attach to the device. `noReset` is what carries the one-time OTP login
   * forward — without it every session starts logged out.
   */
  async openSession(deviceName = process.env.ANDROID_DEVICE ?? 'emulator-5554'): Promise<AppiumSession> {
    const caps: Caps = {
      deviceName,
      udid: deviceName,
      appPackage: SWIGGY_PACKAGE,
      noReset: true,
    };
    const s = await AppiumSession.create(caps);
    await this.ensureForeground(s);
    return s;
  }

  /** Make sure Swiggy is actually in front. */
  async ensureForeground(s: AppiumSession): Promise<void> {
    const up = async () => (await s.currentPackage().catch(() => '')) === SWIGGY_PACKAGE;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await up()) {
        await sleep(1500);
        await this.dismissStartupPrompts(s);
        return;
      }
      await s
        .shell('monkey', ['-p', SWIGGY_PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1'])
        .catch(() => {});
      await sleep(7000);
    }
    if (!(await up())) throw new Error('Swiggy would not come to the foreground on this device');
  }

  /**
   * Play Services fronts the app with a phone-number hint sheet and permission
   * dialogs. None of them are Swiggy's, so they are cleared first — the hint
   * sheet in particular sits on top of the login screen and makes a signed-in
   * app look signed out.
   */
  private async dismissStartupPrompts(s: AppiumSession) {
    for (let round = 0; round < 4; round++) {
      const pkg = await s.currentPackage().catch(() => '');
      if (pkg === SWIGGY_PACKAGE) return;
      if (!/google|gms/i.test(pkg)) return;
      await s.back().catch(() => {});
      await sleep(2500);
    }
  }

  /**
   * Signed in ⇔ the login screen is NOT showing. Testing for absence is the
   * reliable direction: the login field has a stable id, whereas what the home
   * screen renders varies with whatever Swiggy is promoting.
   */
  async isSessionValid(s: AppiumSession): Promise<boolean> {
    await this.ensureForeground(s);
    if (await s.findOrNull(UIA, SEL.loginPhoneField)) return false;
    return !ACT.login.test(await s.currentActivity());
  }

  /**
   * Put `addr` on the account with `recipient` as the delivery contact, and
   * leave it as the active delivery location.
   *
   * This is step one of an order for someone else: everything downstream —
   * which restaurants exist, where the food goes, whose phone the rider
   * calls — follows from it.
   *
   * @returns the address label Swiggy ended up with, which is what the web
   *          checkout card will be titled.
   */
  async saveRecipientAddress(
    s: AppiumSession,
    addr: DeliveryAddress,
    recipient: Recipient,
  ): Promise<string> {
    if (!(await this.isSessionValid(s))) {
      throw new RecipientUnsupportedError(
        'the Swiggy app on this device is signed out — run the app login before ordering for someone else',
      );
    }

    // A cold start opens on a "Select Delivery Address" sheet rather than the
    // home screen. If the person already has an address THERE, choosing it is
    // the whole job.
    const fromSheet = await this.selectFromStartupSheet(s, recipient, addr);
    if (fromSheet) return fromSheet;

    await this.openAddressList(s);

    // Reuse an address already saved for this person. Without this, every
    // order for the same recipient would add another near-identical entry to
    // the account's address book.
    const existing = await this.selectExisting(s, recipient, addr);
    if (existing) return existing;

    await this.startNewAddress(s);
    await this.searchArea(s, addr.locality);
    await this.confirmPin(s);
    await this.fillForm(s, addr, recipient);
    return this.confirmSaved(s, recipient, { flat: addr.flat, name: recipient.name });
  }

  /**
   * Get back to the home screen, wherever the app was left.
   *
   * A previous run — or a person poking at the phone — can leave Swiggy on the
   * menu or, worse, on the cart, whose Lynx WebView has no accessibility tree
   * at all and so looks like a blank screen to everything here. Backing out is
   * tried first because it preserves the cart; a force-stop is the fallback,
   * and it is safe (the login lives in app data, not in the process).
   */
  private async goHome(s: AppiumSession) {
    await this.ensureForeground(s);
    for (let i = 0; i < 6; i++) {
      if (ACT.home.test(await s.currentActivity())) return;
      await s.back().catch(() => {});
      await sleep(3000);
      await this.dismissStartupPrompts(s);
    }
    this.trace('could not back out to home; restarting the app');
    await s.shell('am', ['force-stop', SWIGGY_PACKAGE]).catch(() => {});
    await sleep(3000);
    await this.ensureForeground(s);
    for (let i = 0; i < 8; i++) {
      if (ACT.home.test(await s.currentActivity())) return;
      await sleep(3000);
    }
    throw new RecipientUnsupportedError('the Swiggy app would not return to its home screen');
  }

  /**
   * Deal with the cold-start "Select Delivery Address" sheet.
   *
   * It lists the saved addresses, so a recipient who already has one is
   * selected here and nothing else needs doing. Otherwise it is dismissed via
   * "Enter Location Manually", which lands on the address list — exactly where
   * the flow was heading anyway.
   *
   * @returns the label it selected, or null if there was nothing to select.
   */
  private async selectFromStartupSheet(
    s: AppiumSession,
    recipient: Recipient,
    addr: DeliveryAddress,
  ): Promise<string | null> {
    await this.goHome(s);
    if (!(await s.findOrNull(UIA, SEL.startupAddressSheet))) return null;
    this.trace('cold-start address sheet is up');

    const row = walk(await this.tree(s)).find((n) => {
      const v = (n.text || n.desc).trim().toLowerCase();
      if (!v || v.length > 120 || !n.bounds) return false;
      if (/select delivery address|enter location manually|add address/.test(v)) return false;
      return this.addressMatches(v, recipient, addr);
    });

    if (row?.bounds) {
      this.trace(`sheet lists "${(row.text || row.desc).trim()}" — selecting it`);
      await this.tapNode(s, row);
      await sleep(9000);
      const title = await s.findOrNull(UIA, SEL.addressTitle);
      const label = title ? (await s.text(title).catch(() => '')).trim() : '';
      return label || recipient.name;
    }

    const manual = await s.findOrNull(UIA, SEL.startupSheetManual);
    if (manual) {
      await s.click(manual).catch(() => {});
      await sleep(7000);
    }
    return null;
  }

  /** Home → the saved-address screen. */
  private async openAddressList(s: AppiumSession) {
    // "Enter Location Manually" may already have taken us there.
    if (ACT.list.test(await s.currentActivity())) {
      this.trace('already on the address list');
      return;
    }
    await this.goHome(s);
    const widget = await s.waitFor(UIA, SEL.addressWidget, 25_000);
    if (!widget) throw new RecipientUnsupportedError('could not find the address bar on the Swiggy home screen');
    await s.click(widget);
    await sleep(6000);
    if (!ACT.list.test(await s.currentActivity())) {
      throw new RecipientUnsupportedError('tapping the address bar did not open the address list');
    }
    this.trace('address list open');
  }

  /**
   * Make an already-saved address for this recipient the active one.
   *
   * Swiggy names an address after its receiver by default ("Save address as"
   * is pre-filled with the receiver's name), so the saved list is searched by
   * that name. Only an entry that actually names them counts — picking a
   * near-miss would deliver under someone else's contact.
   *
   * @returns the label it selected, or null if there is nothing to reuse.
   */
  private async selectExisting(
    s: AppiumSession,
    recipient: Recipient,
    addr: DeliveryAddress,
  ): Promise<string | null> {
    const row = walk(await this.tree(s)).find((n) => {
      const v = (n.text || n.desc).trim().toLowerCase();
      if (!v || v.length > 120 || !n.bounds) return false;
      if (/add new|use current|request address|search an area|saved address/.test(v)) return false;
      return this.addressMatches(v, recipient, addr);
    });
    if (!row?.bounds) return null;

    this.trace(`reusing saved address "${(row.text || row.desc).trim()}"`);
    await this.tapNode(s, row);
    await sleep(9000);

    // Selecting one returns to home with it active; if it didn't, treat the
    // reuse as failed and let the caller create a fresh address instead.
    if (!ACT.home.test(await s.currentActivity())) {
      this.trace('tapping the saved address did not return home; falling back to a new one');
      return null;
    }
    const title = await s.findOrNull(UIA, SEL.addressTitle);
    const label = title ? (await s.text(title).catch(() => '')).trim() : '';
    return label || recipient.name;
  }

  /**
   * Is this saved-address line the right one to reuse?
   *
   * It must name the recipient AND sit in the requested locality. The locality
   * half is not fussiness: Swiggy's web checkout only offers addresses near
   * the delivery pin, so reusing this person's address in another part of the
   * city leaves the order with no selectable address at all — which surfaced
   * as "no saved Swiggy address names <them>" on a run where the app step had
   * just succeeded.
   */
  private addressMatches(line: string, recipient: Recipient, addr: DeliveryAddress): boolean {
    const namesThem =
      line.includes(recipient.name.trim().toLowerCase()) ||
      line.replace(/\D/g, '').includes(recipient.phone);
    if (!namesThem) return false;
    const locality = addr.locality.split(',')[0]!.trim().toLowerCase();
    return !locality || line.includes(locality);
  }

  /** "Add New Address" — always a fresh entry, never an edit. */
  private async startNewAddress(s: AppiumSession) {
    // The tile's content-desc carries a newline ("Add New\nAddress"), so it is
    // matched loosely and by node rather than by an exact selector string.
    // The tile is not always on the screen we arrive at: dismissing the
    // cold-start sheet via "Enter Location Manually" lands on a SEARCH overlay
    // that has no tiles. Backing out of it returns to the list that does.
    let tile: UiNode | undefined;
    for (let attempt = 0; attempt < 3 && !tile; attempt++) {
      tile = walk(await this.tree(s)).find(
        (n) => !!n.bounds && /add new\s*address/i.test((n.desc || n.text).replace(/\s+/g, ' ')),
      );
      if (tile) break;

      // The hierarchy only contains what is ON SCREEN, and the list keeps its
      // scroll position between visits — with a saved address present it comes
      // back scrolled to "SAVED ADDRESSES", leaving the tiles above the fold
      // and invisible to any selector. Scroll to the top before concluding
      // they are missing.
      const { width, height } = await s.windowSize();
      for (let i = 0; i < 3; i++) {
        await s.swipe(width / 2, height * 0.3, width / 2, height * 0.8, 400);
        await sleep(900);
      }
      tile = walk(await this.tree(s)).find(
        (n) => !!n.bounds && /add new\s*address/i.test((n.desc || n.text).replace(/\s+/g, ' ')),
      );
      if (tile) break;

      this.trace('no "Add New Address" tile here; backing out to the address list');
      await s.back().catch(() => {});
      await sleep(4000);
      if (!ACT.list.test(await s.currentActivity())) {
        await this.openAddressList(s);
      }
    }
    if (!tile?.bounds) throw new RecipientUnsupportedError('no "Add New Address" control on the address list');
    await this.tapNode(s, tile);
    await sleep(8000);
    if (!ACT.map.test(await s.currentActivity())) {
      throw new RecipientUnsupportedError('"Add New Address" did not open the map step');
    }
    this.trace('map step open');
  }

  /**
   * Point the map at the requested locality using Swiggy's own search, so the
   * pin is geocoded rather than guessed at from coordinates.
   */
  private async searchArea(s: AppiumSession, locality: string) {
    const entry = walk(await this.tree(s)).find(
      (n) => !!n.bounds && /search an area or address/i.test(n.text || n.desc),
    );
    if (!entry?.bounds) {
      this.trace('no search box on the map step; keeping the default pin');
      return;
    }
    await this.tapNode(s, entry);
    await sleep(4000);

    const field = walk(await this.tree(s)).find((n) => /EditText/i.test(n.cls) && !!n.bounds);
    if (!field?.bounds) {
      this.trace('search box did not open a field; keeping the default pin');
      return;
    }
    await this.typeAt(s, field.bounds, locality);
    await sleep(6000);

    // Take the first suggestion that actually looks like a place: the search
    // field itself repeats the typed text, and tapping that does nothing.
    //
    // Every component of the locality is tried, most specific first, because
    // Swiggy's geocoder does not know all of them: "R.K Colony, Bazar Samiti
    // Road, Patna" returns nothing for "R.K Colony" while finding "Bazar Samiti
    // Road" perfectly well (2026-08-18), and matching only the first component
    // failed the whole run on a location Swiggy was offering on screen.
    //
    // The LAST component is skipped when there are others: it is the city, and
    // a suggestion matching only "Patna" would put the pin anywhere in it —
    // the wrong-part-of-the-city failure this check exists to prevent.
    const parts = locality
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const candidates = parts.length > 1 ? parts.slice(0, -1) : parts;
    const suggestions = walk(await this.tree(s)).filter((n) => {
      const v = (n.text || n.desc).trim().toLowerCase();
      if (!v || v.length > 90 || !n.bounds) return false;
      if (/EditText/i.test(n.cls)) return false;
      return !/search an area|use current|add new|request address/.test(v);
    });

    let row: UiNode | undefined;
    let matched: string | undefined;
    for (const part of candidates) {
      const wanted = part.toLowerCase();
      row = suggestions.find((n) => (n.text || n.desc).trim().toLowerCase().includes(wanted));
      if (row?.bounds) {
        matched = part;
        break;
      }
    }
    if (!row?.bounds || !matched) {
      const offered = suggestions
        .map((n) => (n.text || n.desc).trim())
        .filter((v) => v.length > 3)
        .slice(0, 6);
      throw new RecipientUnsupportedError(
        `Swiggy found no location matching "${locality}" — it matched none of ${JSON.stringify(candidates)}. ` +
          `On screen it offered: ${JSON.stringify(offered)}. Re-run with a "locality" Swiggy geocodes`,
      );
    }
    this.matchedArea = matched;
    if (matched !== candidates[0]) {
      this.trace(`"${candidates[0]}" is unknown to Swiggy; matched on "${matched}" instead`);
    }
    this.trace(`picked location suggestion "${(row.text || row.desc).trim()}"`);
    await this.tapNode(s, row);
    await sleep(8000);
  }

  private async confirmPin(s: AppiumSession) {
    // Picking a searched area sometimes takes the app straight to the form,
    // skipping the pin-confirm step entirely — that is success, not failure.
    if (ACT.form.test(await s.currentActivity())) {
      this.trace('already on the address form; no pin to confirm');
      return;
    }
    const confirm =
      (await s.waitFor(UIA, SEL.confirmPin, 30_000)) ?? (await s.findOrNull(UIA, SEL.confirmPinById));
    if (!confirm) {
      if (ACT.form.test(await s.currentActivity())) return;
      throw new RecipientUnsupportedError('the map step showed no confirm button');
    }
    await s.click(confirm);
    await sleep(9000);
    if (!ACT.form.test(await s.currentActivity())) {
      throw new RecipientUnsupportedError('confirming the pin did not open the address form');
    }
    this.trace('address form open');
  }

  /**
   * Fill the form: receiver details first (the whole point), then the address
   * itself. Each field is read back out of its content-desc after typing.
   */
  private async fillForm(s: AppiumSession, addr: DeliveryAddress, recipient: Recipient) {
    if (!(await s.waitFor(UIA, SEL.receiverHeader, 15_000))) {
      throw new RecipientUnsupportedError(
        'the Swiggy address form has no "Receiver Details" section — the app may have been updated',
      );
    }

    await this.useSomeoneElse(s);
    await this.setField(s, /receiver name/i, recipient.name);
    await this.setField(s, /receiver.?s.? number/i, recipient.phone);
    await this.pickLabelTab(s, addr.label);
    // Match on the one word that survives Swiggy's variants of this label —
    // it has shipped as both "Building / Floor *" and "House / Flat / Floor *".
    await this.setField(s, /floor/i, addr.flat);
    if (addr.area) await this.setField(s, /street/i, addr.area).catch(() => {});
    // "Save address as" is REQUIRED, and the save button does not render at
    // all until the form is valid — an empty one looked exactly like "the
    // address form has no save button". Swiggy usually pre-fills it with the
    // receiver's name, but not always (picking a label tab can clear it), so
    // it is filled in explicitly when empty.
    //
    // The receiver's name is also the right default: it is what the web
    // checkout titles the address card, which is what the web adapter matches
    // the recipient on.
    // Only touched when the order asked for a specific label. Typing here
    // otherwise was a REGRESSION: it leaves focus and the keyboard on the last
    // field, and the run that completed successfully let Swiggy's own
    // pre-fill (the receiver's name) stand and found the save button fine.
    if (addr.customLabel) {
      // Not fatal — the label names the address card, it does not decide where
      // the food goes — but not silent either. Swallowing it entirely meant a
      // run asked for "Father" and saved under Swiggy's own prefill ("Rajesh
      // Kumar") with nothing said, which then breaks `useSavedAddress` on the
      // next run because the label it was told to expect does not exist.
      await this.setField(s, /save address as/i, addr.customLabel).catch((e: unknown) => {
        console.error(
          `  ! could not label this address "${addr.customLabel}" (${
            e instanceof Error ? e.message : String(e)
          }) — it keeps whatever name Swiggy prefilled`,
        );
      });
    }
  }

  /**
   * Untick "Use my account details" — this IS the "order for someone else"
   * control. Ticked, the order carries the account owner's name and number.
   */
  private async useSomeoneElse(s: AppiumSession) {
    const box = walk(await this.tree(s)).find((n) => /^(Checked|Unchecked)$/i.test(n.desc) && !!n.bounds);
    if (!box?.bounds) {
      throw new RecipientUnsupportedError('could not find the "Use my account details" checkbox');
    }
    if (/^Checked$/i.test(box.desc)) {
      await this.tapNode(s, box);
      await sleep(3000);
    }
    // The receiver fields only exist once it is off, so their presence is the
    // confirmation that the tick actually cleared.
    const fields = await this.fields(s);
    if (!fields.some((f) => /receiver name/i.test(f.label))) {
      throw new RecipientUnsupportedError(
        'unticking "Use my account details" did not reveal the receiver fields',
      );
    }
    this.trace('receiver details enabled');
  }

  /** Home / Work / Other, mapped onto Swiggy's House / Office / Other tabs. */
  private async pickLabelTab(s: AppiumSession, label: DeliveryAddress['label']) {
    const wanted = label === 'Home' ? /house tab/i : label === 'Work' ? /office tab/i : /other tab/i;
    const tab = walk(await this.tree(s)).find((n) => wanted.test(n.desc) && !!n.bounds);
    if (!tab?.bounds) return; // not fatal: the address still saves under the default
    if (/selected/i.test(tab.desc)) return;
    await this.tapNode(s, tab);
    await sleep(2500);
  }

  /**
   * Scroll this form one screen WITHOUT letting the gesture reach the keyboard.
   *
   * Gboard reads a swipe across itself as GLIDE TYPING and inserts words into
   * whatever field has focus, while the form underneath does not move at all —
   * so the scroll fails AND the data is corrupted. It turned
   * "Ground Floor, Manimala Bhawan" into "Ground Floor, Manimala Bhawan to TT
   * to TT to" (2026-08-18), caught only by the read-back before saving.
   *
   * `s.scrollDown()` starts its swipe at 75% of screen height, which is inside
   * the keyboard whenever the IME is up, so it must never be used on this
   * screen. This starts at 55% and refuses to swipe at all until the keyboard
   * is down.
   */
  private async scrollForm(s: AppiumSession): Promise<void> {
    if (await s.keyboardShown()) {
      await s.hideKeyboard(true).catch(() => {});
      await sleep(1500);
      if (await s.keyboardShown()) {
        throw new RecipientUnsupportedError(
          'the keyboard will not close on the address form — refusing to scroll, because the swipe ' +
            'would be glide-typed into the address field',
        );
      }
    }
    const { width, height } = await s.windowSize();
    await s.swipe(width / 2, height * 0.55, width / 2, height * 0.2, 500);
    await sleep(1200);
  }

  /**
   * Type `value` into the field whose label matches, then prove it landed.
   *
   * A Compose field that silently drops input looks identical to one that
   * took it, and for the receiver's number that difference is the rider
   * calling a stranger. So this always reads the value back.
   */
  private async setField(s: AppiumSession, label: RegExp, value: string) {
    // Unticking "Use my account details" inserts two fields and pushes the
    // rest of the form down, so let the layout settle before reading any
    // position off it.
    await sleep(1500);

    let got = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      // Only what is ON SCREEN is in the hierarchy, and with the IME up most
      // of this form is not. Scroll for the field before declaring it absent.
      let field = (await this.fields(s)).find((f) => label.test(f.label));
      for (let scrolls = 0; scrolls < 5 && !field; scrolls++) {
        await this.scrollForm(s);
        field = (await this.fields(s)).find((f) => label.test(f.label));
      }
      if (!field?.node.bounds) {
        throw new RecipientUnsupportedError(`the address form has no field matching ${label}`);
      }

      await this.typeAt(s, field.node.bounds, value);
      // The keyboard is the proof the tap actually focused the field. Without
      // it the text goes nowhere and the read-back below just says "".
      if (!(await s.keyboardShown())) {
        this.trace(`tap on ${label} did not focus it; retrying`);
        await sleep(1500);
        continue;
      }
      // Not hideKeyboard(): UiAutomator2 implements it as a back press, which
      // would leave the form. The hierarchy reads fine with the IME up.
      await sleep(1200);

      got = (await this.fields(s)).find((f) => label.test(f.label))?.value ?? '';
      const ok = /^\d+$/.test(value)
        ? got.replace(/\D/g, '').endsWith(value)
        : got.toLowerCase() === value.toLowerCase();
      if (ok) {
        this.trace(`${label} = ${got}`);
        return;
      }
      // `adb shell input text` occasionally interleaves characters ("Test
      // Recipient" came back as "Tesecipientt"). It is intermittent, so the
      // field is cleared and retyped rather than failing the order outright —
      // and it still has to read back correctly to count.
      this.trace(`${label} came back as "${got}"; retyping`);
    }

    throw new RecipientUnsupportedError(
      `field ${label} did not hold what was typed (wanted "${value}", got "${got}")`,
    );
  }

  /**
   * Save, clear Swiggy's "Confirm Details" dialog, and verify the app came
   * back to a home screen showing the new address.
   */
  private async confirmSaved(
    s: AppiumSession,
    recipient: Recipient,
    expected: { flat: string; name: string },
  ): Promise<string> {
    // Drop the keyboard first: it covers the bottom of the form, and what is
    // covered is not in the hierarchy at all, so the save button was not there
    // to be found. NOT with a back press — that was tried and it closed the
    // form itself. Tapping an inert section header defocuses the field and
    // drops the IME while leaving the form alone.
    for (let attempt = 0; attempt < 2 && (await s.keyboardShown()); attempt++) {
      const header = walk(await this.tree(s)).find(
        (n) =>
          !!n.bounds &&
          /^(receiver details|location details|delivery instructions)$/i.test((n.text || n.desc).trim()),
      );
      if (!header) break;
      await this.tapNode(s, header);
      await sleep(2000);
    }
    // The header tap is not always enough (a header can be scrolled off), and
    // what follows MUST NOT run with the IME up — see the swipe below. ESCAPE
    // closes the keyboard without the back-press semantics that would tear the
    // form down; the driver's own hide_keyboard is tried first.
    if (await s.keyboardShown()) {
      await s.hideKeyboard(true).catch(() => {});
      await sleep(1500);
    }
    if (!ACT.form.test(await s.currentActivity())) {
      throw new RecipientUnsupportedError('the address form went away before it could be saved');
    }

    // Still possibly below the fold — only what is on screen is in the
    // hierarchy, so scroll for it before giving up.
    // Give it time before touching anything: the button renders once the form
    // validates, which lags the last keystroke. An immediate lookup here was a
    // regression — the run that worked used this wait.
    let save =
      (await s.waitFor(UIA, SEL.saveButton, 15_000)) ?? (await s.findOrNull(UIA, SEL.saveButtonByDesc));
    for (let i = 0; i < 6 && !save; i++) {
      // Same rule as every other scroll on this form, and for the same reason:
      // a swipe that reaches the keyboard is glide-typed into the address
      // instead of scrolling. This loop is where that was first diagnosed —
      // it produced BOTH a corrupted "Maa Kamru Palace to to to to to" and the
      // "no save button" failure that was blamed on Swiggy (2026-08-17).
      await this.scrollForm(s);
      save =
        (await s.findOrNull(UIA, SEL.saveButton)) ?? (await s.findOrNull(UIA, SEL.saveButtonByDesc));
    }
    if (!save) throw new RecipientUnsupportedError('the address form has no save button');

    // Last look at the fields BEFORE committing them. Everything between typing
    // and this point — dismissing the IME, scrolling for the button — is a
    // gesture that can land somewhere unintended, and a corrupted line here is
    // saved onto the account and delivered to. Cheap to check, expensive to
    // discover from a rider standing at the wrong building.
    const onForm = await this.fields(s);
    for (const [pattern, wanted] of [
      [/floor/i, expected.flat],
      [/receiver name/i, expected.name],
    ] as const) {
      const field = onForm.find((f) => pattern.test(f.label));
      if (!field) continue; // scrolled out of view; the read-back at type time stands
      const got = field.value.trim();
      if (got.toLowerCase() !== wanted.trim().toLowerCase()) {
        throw new RecipientUnsupportedError(
          `the address form now reads "${got}" where "${wanted}" was typed — something was ` +
            'entered into it after the fact, so the address is not safe to save',
        );
      }
    }

    await s.click(save);
    await sleep(8000);

    // The dialog restates the receiver — a free last check that the contact
    // about to be written is the requested one, before it is written.
    const dialog = walk(await this.tree(s));
    if (dialog.some((n) => /confirm details/i.test(n.text || n.desc))) {
      const shown = dialog.map((n) => (n.text || n.desc).trim()).join(' | ');
      if (!shown.toLowerCase().includes(recipient.name.toLowerCase())) {
        throw new RecipientUnsupportedError(
          `Swiggy's confirm dialog does not name ${recipient.name} — refusing to save the address`,
        );
      }
      const confirm = dialog.find((n) => /^confirm(,\s*button)?$/i.test(n.desc.trim()) && !!n.bounds);
      if (!confirm?.bounds) throw new RecipientUnsupportedError('could not find Confirm on the details dialog');
      await this.tapNode(s, confirm);
      await sleep(12_000);
    }

    for (let i = 0; i < 6; i++) {
      if (ACT.home.test(await s.currentActivity())) {
        const title = await s.findOrNull(UIA, SEL.addressTitle);
        const label = title ? (await s.text(title).catch(() => '')).trim() : '';
        this.trace(`saved; active address is "${label}"`);
        return label || recipient.name;
      }
      await sleep(3000);
    }
    throw new RecipientUnsupportedError(
      'saved the address but the app never returned to the home screen — check it by hand before ordering',
    );
  }

  // ── plumbing ─────────────────────────────────────────────────────────────

  private async tree(s: AppiumSession): Promise<UiNode> {
    return parseHierarchy(await s.source(), SWIGGY_PACKAGE);
  }

  /** Every Compose text field currently on screen, with its label and value. */
  private async fields(s: AppiumSession): Promise<Field[]> {
    return walk(await this.tree(s))
      .map(parseField)
      .filter((f): f is Field => f !== null && !!f.node.bounds);
  }

  private async tapNode(s: AppiumSession, n: UiNode) {
    const b = n.bounds!;
    await s.tap((b.x + b.x2) / 2, (b.y + b.y2) / 2);
  }

  /** Focus a Compose field by its box, clear it, and type. */
  private async typeAt(s: AppiumSession, b: NonNullable<UiNode['bounds']>, value: string) {
    await s.tap((b.x + b.x2) / 2, (b.y + b.y2) / 2);
    await sleep(1200);
    for (let i = 0; i < 60; i++) await s.shell('input', ['keyevent', 'KEYCODE_DEL']);
    if (/^\d+$/.test(value)) {
      // Digits as keycodes: `input text` goes through an accessibility mirror
      // that Compose fields do not always read.
      await s.shell('input', ['keyevent', ...[...value].map((d) => `KEYCODE_${d}`)]);
    } else {
      // ONE CHARACTER AT A TIME. Injecting the whole string returned
      // "Flat 3B, SuApartmentsn", and six-character bursts still produced
      // "Flat 3B,  ApartmentsS" — this Compose field falls behind fast input
      // and reorders what it receives. Per-character is slow (a few seconds
      // for an address line) and is the only thing that has proved reliable.
      for (const ch of value) {
        await s.shell('input', ['text', ch === ' ' ? '%s' : ch]);
        await sleep(220);
      }
    }
    await sleep(1500);
  }
}
