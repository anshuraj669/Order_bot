/**
 * Place a Swiggy order through the ANDROID APP on the emulator.
 *
 *   npm run order -- order.json              # price it and STOP (default)
 *   npm run order -- order.json --confirm    # actually pay. SPENDS REAL MONEY.
 *
 * Reads one JSON file describing the order (see `order.example.json` and the
 * README). Everything the bot needs is in that file; nothing is configured on
 * the side.
 *
 * ── The safety rails, and why each exists ──────────────────────────────────
 *  • Without `--confirm` it walks the entire flow, reports the live bill, and
 *    exits before paying. That is the default because a malformed call must
 *    never be able to spend money.
 *  • `maxTotal` is checked against the bill the CART shows, and again against
 *    the figure on the pay button, because Swiggy applies offers at bill level
 *    and the two can differ.
 *  • With `"payment": "swiggy_money"` the wallet must be shown as SELECTED and
 *    its balance must cover the whole bill. A partial wallet payment asks for
 *    the rest by card, which needs an OTP nobody is here to type.
 *  • The pay button is matched on its own text and must name the wallet
 *    ("Pay ₹151 with Swiggy Money"). If it does not, this stops rather than
 *    tapping a button that would charge something else.
 *  • The Swiggy One upsell is always refused. Its accept button is labelled
 *    "Add to cart", identical to a dish's; accepting buys a ₹1-for-3-months
 *    subscription that then auto-renews at full price.
 *  • A dish is added from ITS OWN card, never the first ADD on screen — that
 *    mistake once queued a ₹999 pizza for a ₹109 breadsticks request.
 */
import 'dotenv/config';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { AppiumSession, sleep, type Caps } from '../src/mobile/appium.js';
import { cardFor, walk, type UiNode } from '../src/mobile/hierarchy.js';
import { SwiggyAppAdapter } from '../src/adapters/swiggy-app.js';
import {
  dismissOverlays,
  SUBSCRIPTION_TRAP,
  SWIGGY_PACKAGE,
  waitForLynxTree,
} from '../src/mobile/lynx.js';
import {
  DeliveryAddressSchema,
  normalisePaymentMethod,
  parseAmountPaise,
  RecipientSchema,
  rupees,
} from '../src/core/types.js';

const UIA = '-android uiautomator' as const;
const OUT = '.calibration';

/** The order file. This shape IS the documented input format. */
const OrderFileSchema = z
  .object({
    restaurant: z.string().min(2),
    items: z.array(z.union([z.string().min(2), z.object({ name: z.string().min(2), quantity: z.number().int().min(1).max(10).default(1) })])).min(1),
    maxTotal: z.number().positive(),
    payment: z.string().default('swiggy_money'),
    /**
     * Deliver to an address ALREADY saved on the account, chosen by its label
     * ("Friend", "Home", …). Preferred over `address`+`recipient` when the
     * address exists: it selects a known-good entry instead of re-filling
     * Swiggy's form, which is the step that has been fragile.
     */
    useSavedAddress: z.string().min(1).optional(),
    // Swiggy's form has exactly three tabs — Home, Work, Other — and "Other"
    // is the one that carries a free-text name. So any other label ("Friend",
    // "Hostel", "Mum's") is not an error and is not rewritten: it becomes the
    // custom name on the Other tab, which is where the app itself would put it.
    address: z
      .preprocess((v) => {
        if (!v || typeof v !== 'object') return v;
        const a = { ...(v as Record<string, unknown>) };
        const raw = typeof a['label'] === 'string' ? a['label'] : undefined;
        if (raw && !['Home', 'Work', 'Other'].includes(raw)) {
          a['label'] = 'Other';
          a['customLabel'] ??= raw;
        }
        return a;
      }, DeliveryAddressSchema)
      .optional(),
    recipient: RecipientSchema.optional(),
  })
  // Both together or neither. Swiggy stores the delivery contact ON the
  // address, so there is no way to honour one without the other: an address
  // with no recipient would carry the account owner's name, and a recipient
  // with no address would be written onto whichever address happens to be
  // selected. Either mismatch sends someone's food out under the wrong name or
  // to the wrong door, so it is refused rather than guessed.
  .refine((o) => !!o.address === !!o.recipient, {
    message:
      'give "address" and "recipient" together, or neither. Omit both to deliver to the address ' +
      'the app already has selected, under the account owner\'s name',
    path: ['address'],
  });

const file = process.argv[2];
const CONFIRM = process.argv.includes('--confirm');
if (!file) {
  console.error('usage: npm run order -- <order.json> [--confirm]');
  process.exit(2);
}
const order = OrderFileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
const payment = normalisePaymentMethod(order.payment);
if (!payment) {
  console.error(`unsupported payment ${JSON.stringify(order.payment)} — use "swiggy_money" or "cod"`);
  process.exit(2);
}
const items = order.items.map((i) => (typeof i === 'string' ? { name: i, quantity: 1 } : i));
const maxTotalPaise = Math.round(order.maxTotal * 100);

const label = (n: UiNode) => (n.text || n.desc).trim();
const rule = (t: string) => console.log(`\n${'─'.repeat(70)}\n▶ ${t}\n${'─'.repeat(70)}`);
let shot = 0;
async function snap(s: AppiumSession, name: string) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/order-${String(++shot).padStart(2, '0')}-${name}.png`, Buffer.from(await s.screenshotBase64(), 'base64'));
}

const caps: Caps = {
  deviceName: process.env.ANDROID_DEVICE ?? 'emulator-5554',
  udid: process.env.ANDROID_DEVICE ?? 'emulator-5554',
  appPackage: SWIGGY_PACKAGE,
  noReset: true,
};

const s = await AppiumSession.create(caps);
const appAdapter = new SwiggyAppAdapter();
const added: string[] = [];

try {
  // ── Home, past the location picker ────────────────────────────────────────
  rule('Home');
  await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.HomeActivity`]).catch(() => {});
  await sleep(6000);
  await dismissOverlays(s);
  if (/SearchLocation/i.test(await s.currentActivity())) {
    const picker = await waitForLynxTree(s, 20_000, 3);
    const marker = walk(picker).find((n) => /^selected$/i.test(label(n)));
    const row = marker && cardFor(marker, (n) => /tv_area_name|action /i.test(n.desc), 6);
    const tap = row && walk(row).find((n) => !!n.bounds && label(n).length > 3);
    if (tap?.bounds) {
      await s.tap((tap.bounds.x + tap.bounds.x2) / 2, (tap.bounds.y + tap.bounds.y2) / 2);
      await sleep(7000);
      await dismissOverlays(s);
    }
  }
  const home = await waitForLynxTree(s);
  if (walk(home).some((n) => /phone number|log ?in|sign ?up/i.test(label(n)))) {
    throw new Error('the Swiggy app is signed out — sign in on the emulator by hand first');
  }
  // ── Delivery address and contact ──────────────────────────────────────────
  // Runs BEFORE anything is searched, and that order is not cosmetic: the
  // active address decides which restaurants Swiggy even lists, what delivery
  // costs, and — because the contact is stored on the address — whose phone the
  // rider calls. Setting it afterwards would price a cart against one address
  // and deliver to another.
  if (order.useSavedAddress) {
    const want = order.useSavedAddress.toLowerCase();
    rule(`Delivering to the saved address labelled "${order.useSavedAddress}"`);
    // NOT `am start .activities.SearchLocationActivityV3` — that intent is
    // silently ignored and leaves the app on home, so the label lookup below
    // searched a screen full of restaurant promos and reported "no saved
    // address labelled Friend". The address list is reached by tapping the
    // home screen's address widget, which is what openAddressList does.
    // Retried, because one attempt is flaky in exactly one situation: when the
    // previous run left the app on the cart, `am start HomeActivity` returns
    // before the Lynx home has painted, and the address bar is not in the tree
    // yet — "could not find the address bar on the Swiggy home screen" on a
    // device sitting on a perfectly good home screen (2026-08-18). Relaunching
    // home and waiting for the tree to populate is what the retry adds.
    const openList = (appAdapter as unknown as { openAddressList(x: AppiumSession): Promise<void> })
      .openAddressList.bind(appAdapter);
    for (let attempt = 1; ; attempt++) {
      try {
        await openList(s);
        break;
      } catch (e) {
        if (attempt >= 3) throw e;
        console.log(`   home not ready (${(e as Error).message}); relaunching and retrying`);
        await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.HomeActivity`]).catch(() => {});
        await sleep(6000);
        await dismissOverlays(s);
        await waitForLynxTree(s, 25_000, 5);
      }
    }
    await sleep(3000);
    const list = await waitForLynxTree(s, 25_000, 3);
    if (!walk(list).some((n) => /saved addresses|select your location|add new/i.test(label(n)))) {
      throw new Error(
        `could not open the saved-address list (still on ${await s.currentActivity()}) — ` +
          'refusing to guess which address is selected',
      );
    }

    // Match the LABEL, then tap the card it belongs to — the label itself is
    // often an inert text node, and the tappable row is its container.
    const labelNode = walk(list).find((n) => label(n).toLowerCase() === want);
    if (!labelNode) {
      const saved = walk(list)
        .map(label)
        .filter((v) => v && v.length < 60)
        .slice(0, 12);
      throw new Error(
        `no saved address labelled "${order.useSavedAddress}". On screen: ${JSON.stringify(saved)}`,
      );
    }
    const row = cardFor(labelNode, (n) => /tv_area_name|action /i.test(n.desc) || /,/.test(label(n)), 6) ?? labelNode;
    const tapTarget = walk(row).find((n) => !!n.bounds && label(n).length > 3) ?? labelNode;
    if (!tapTarget.bounds) throw new Error('the saved address row has no tappable bounds');
    await s.tap((tapTarget.bounds.x + tapTarget.bounds.x2) / 2, (tapTarget.bounds.y + tapTarget.bounds.y2) / 2);
    await sleep(8000);
    await dismissOverlays(s);

    // Show what the app now says it will deliver to, so a wrong pick is visible
    // here rather than at someone's door.
    const active = walk(await waitForLynxTree(s, 25_000, 3))
      .map(label)
      .filter((v) => /,/.test(v) && v.length > 12)
      .slice(0, 2);
    console.log(`   ✓ selected; app now shows: ${JSON.stringify(active)}`);
  } else if (order.address && order.recipient) {
    rule(`Delivery: ${order.recipient.name} (${order.recipient.phone}) at ${order.address.locality}`);
    const applied = await appAdapter.saveRecipientAddress(s, order.address, order.recipient);
    console.log(`   app reports the active address as: "${applied}"`);

    // Prove it took. saveRecipientAddress reads its own fields back, but the
    // thing that actually matters is what the HOME screen now says it will
    // deliver to — if that does not name the recipient or their locality, the
    // order would go somewhere else entirely.
    await dismissOverlays(s);
    const check = walk(await waitForLynxTree(s, 25_000, 3))
      .map(label)
      .join(' | ')
      .toLowerCase();
    // The component Swiggy's geocoder actually accepted — not always the first
    // one. "R.K Colony, Bazar Samiti Road, Patna" geocodes on "Bazar Samiti
    // Road", and demanding "R.K Colony" on the home screen would fail a run
    // that landed exactly where it was asked to. Still an explicit component
    // of the requested locality, never a free pass.
    const wantsArea = (appAdapter.areaMatched ?? order.address.locality.split(',')[0]!)
      .trim()
      .toLowerCase();

    // The LOCALITY is the check that matters, and it is required — not "name
    // or locality", which is what this used to accept. The address label is
    // just a name the account chose ("Yash Verma"), so matching on it proved
    // only that some address belonging to that person was selected, and a run
    // reported success while the app was pointed at a different part of the
    // city. Where the food goes is decided by the address line, so that is
    // what has to be verified.
    // Checked on TOKENS, not as a substring. Swiggy's suggestion title and the
    // line it then shows are not the same string: picking "Bazar Samiti Road"
    // produces "…, Bazar Samiti, Rampur, Patna, Bihar, India", so a verbatim
    // match failed a run whose saved address was exactly right (2026-08-18).
    // A trailing road-type word is dropped for the same reason — it is the
    // part Swiggy rewrites. Every other token must still appear, so a
    // different locality cannot slip through.
    const areaTokens = wantsArea
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .filter((t, i, all) => !(i === all.length - 1 && /^(road|rd|street|st|marg|lane|path)$/.test(t)));
    const onScreen = walk(await waitForLynxTree(s, 25_000, 3)).map(label);
    const shownLine =
      onScreen.find((v) => {
        const line = v.toLowerCase();
        return areaTokens.length ? areaTokens.every((t) => line.includes(t)) : line.includes(wantsArea);
      }) ?? '';
    if (!shownLine) {
      // Show the address the app is ACTUALLY pointed at. Filtering on "has a
      // comma" listed restaurant cards instead, which told the operator
      // nothing about where the food would go.
      const nearby = onScreen
        .filter((v) => /selected address is|delivering to/i.test(v))
        .concat(onScreen.filter((v) => /,/.test(v) && v.length > 12))
        .slice(0, 3);
      throw new Error(
        `the app does not show "${wantsArea}" as the delivery area after saving the address ` +
          `(label it reports: "${applied}"; address lines on screen: ${JSON.stringify(nearby)}). ` +
          'Refusing to order — the food would go to whatever address is actually selected.',
      );
    }
    console.log(`   ✓ delivering to: "${shownLine}"`);
  } else {
    const shown = walk(home).find((n) => /deliver|home|work|other/i.test(label(n)) && label(n).length < 60);
    console.log(`   no address given — delivering to whatever the app has selected${shown ? `: "${label(shown)}"` : ''}`);
    console.log("   (the order will carry the ACCOUNT OWNER's name and number)");
  }

  // ── Empty whatever is already in the cart ─────────────────────────────────
  // Swiggy keeps the cart server-side, so an abandoned run leaves items that
  // would be ordered and PAID FOR alongside this request. It also makes a
  // retry safe: without this, running twice adds everything twice.
  rule('Clearing any existing cart');
  await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.ViewCartLynxActivity`]).catch(() => {});
  await sleep(7000);
  await dismissOverlays(s);
  // The deep link is ignored as often as not, and when it is, this step used to
  // shrug and report the cart "unverified" — which is how a Paneer Lababdar
  // from a crashed run survived into the next one (2026-08-18). The cart bar
  // that Swiggy pins to the bottom of the menu opens it reliably, so try that
  // before giving up. Its content-desc carries the whole state ("1  Item added
  // in cart with subtotal of ₹219 rupees"), which the text form does not.
  if (!/ViewCart/i.test(await s.currentActivity())) {
    const bar = walk(await waitForLynxTree(s, 15_000, 3)).find(
      (n) => /^(view cart|\d+\s*items? added)|items? added in cart/i.test(label(n)) && !!n.bounds,
    );
    if (bar?.bounds) {
      console.log(`   cart deep link ignored; tapping the cart bar ("${label(bar)}")`);
      await s.tap((bar.bounds.x + bar.bounds.x2) / 2, (bar.bounds.y + bar.bounds.y2) / 2);
      await sleep(8000);
      await dismissOverlays(s);
    }
  }
  if (/ViewCart/i.test(await s.currentActivity())) {
    for (let i = 0; i < 20; i++) {
      const c = await waitForLynxTree(s, 15_000, 3);
      const minus = walk(c).find((n) => /^[-−]$/.test(label(n)) && !!n.bounds);
      if (!minus?.bounds) break;
      await s.tap((minus.bounds.x + minus.bounds.x2) / 2, (minus.bounds.y + minus.bounds.y2) / 2);
      await sleep(3000);
      await dismissOverlays(s);
    }
    // Emptying the last line navigates away from the cart entirely, which is
    // itself the confirmation that nothing is left.
    const stillCart = /ViewCart/i.test(await s.currentActivity());
    const leftovers = stillCart && walk(await waitForLynxTree(s, 10_000, 3)).some((n) => /^[-−]$/.test(label(n)));
    if (leftovers) throw new Error('could not empty the existing cart — clear it in the app and re-run');
    console.log('   ✓ cart is empty');
  } else {
    // NOT proof of an empty cart. This deep link is ignored the same way the
    // address-list one is, so a full cart looks identical to an empty one from
    // here — it reported "empty" while a paratha from a crashed run was still
    // in it. The quantity convergence below is what actually makes the cart
    // match the order, and the line-by-line check before payment is what
    // proves it.
    console.log('   ? cart state unverified (the cart screen would not open) — quantities are reconciled per dish below');
  }

  // ── Restaurant ────────────────────────────────────────────────────────────
  rule(`Opening "${order.restaurant}"`);
  // Re-read the screen: the address step above navigates through the picker and
  // the form, so the tree captured before it is stale by now.
  const onHome = await waitForLynxTree(s);
  const search = walk(onHome).find((n) => /search for/i.test(label(n)) && !!n.bounds);
  if (!search?.bounds) throw new Error('no search control on the home screen');
  await s.tap((search.bounds.x + search.bounds.x2) / 2, (search.bounds.y + search.bounds.y2) / 2);
  await sleep(4000);
  const box = await s.waitFor(UIA, 'new UiSelector().className("android.widget.EditText")', 15_000);
  if (!box) throw new Error('the search screen never showed a text field');
  await s.click(box);
  await sleep(800);
  await s.sendKeys(box, order.restaurant);
  await sleep(2000);
  await s.shell('input', ['keyevent', 'KEYCODE_ENTER']);
  await sleep(6000);

  const results = await waitForLynxTree(s);
  // Excludes the EditText and anything above it: Swiggy's search field holds
  // the query text and is clickable, so matching it just refocuses the box.
  const needle = order.restaurant.toLowerCase().split(' ')[0]!;
  const candidates = walk(results).filter(
    (n) => label(n).toLowerCase().includes(needle) && !/EditText/i.test(n.cls) && !!n.bounds && n.bounds.y > 450,
  );
  // Swiggy mixes Restaurants and Dishes in one result list, so several nodes
  // carry the name — a section heading, a dish row from that kitchen, the card
  // itself. Taking the first matched "Bonkers Cafe" landed on one that does
  // nothing, and the run died with "ended up on SearchActivity". A restaurant
  // CARD is the one whose subtree also carries a rating or an ETA; that is the
  // tell, and it is what gets tapped.
  const isRestaurantCard = (n: UiNode) =>
    /^\d(\.\d)?$/.test(label(n)) || /\d+\s*[-–]\s*\d+\s*mins?/i.test(label(n)) || /mins/i.test(label(n));
  const hit =
    candidates.find((n) => !!cardFor(n, isRestaurantCard, 6)) ?? candidates[0];
  if (!hit?.bounds) throw new Error(`no search result for "${order.restaurant}"`);
  console.log(`   result: "${label(hit)}" at y=${hit.bounds.y}${cardFor(hit, isRestaurantCard, 6) ? ' (card has a rating/ETA)' : ' (no rating nearby — best guess)'}`);
  await s.tap((hit.bounds.x + hit.bounds.x2) / 2, (hit.bounds.y + hit.bounds.y2) / 2);
  await sleep(7000);
  await dismissOverlays(s);
  if (!/MenuV2/i.test(await s.currentActivity())) {
    throw new Error(`could not open "${order.restaurant}" — ended up on ${await s.currentActivity()}`);
  }
  await snap(s, 'menu');

  // ── Items ─────────────────────────────────────────────────────────────────
  for (const item of items) {
    rule(`Adding ${item.quantity} × "${item.name}"`);
    const menu = await waitForLynxTree(s);
    if (SUBSCRIPTION_TRAP.test(walk(menu).map(label).join(' | '))) {
      throw new Error('the Swiggy One upsell is covering the menu — refusing to tap anything');
    }
    const isFirstAdd = (n: UiNode) => /^add$/i.test(label(n)) || /^add button$/i.test(n.desc.trim());
    const isIncrement = (n: UiNode) => /^add one more$/i.test(n.desc.trim()) || /^\+$/.test(label(n));
    const isDecrement = (n: UiNode) => /^remove one quantity$/i.test(n.desc.trim()) || /^[-−]$/.test(label(n));
    /**
     * The wrapper around a row's ADD / − 1 + controls: `content-desc="add
     * button"` in both states. Exactly one per menu row, which makes it the
     * honest way to ask "does this card cover more than one dish?" — counting
     * `isFirstAdd` nodes cannot, because in the ADD state a single row matches
     * twice (the wrapper AND the "ADD" label inside it).
     */
    const isAddWrapper = (n: UiNode) => /^add button$/i.test(n.desc.trim());
    /** "Garlic Breadsticks Dish" → "Garlic Breadsticks"; null for anything else. */
    const rowName = (n: UiNode) => /^(.*?)\s+Dish$/i.exec(n.desc.trim())?.[1]?.trim() ?? null;

    /**
     * The dish's own menu ROW, or null.
     *
     * Swiggy wraps every real row in a ViewGroup whose content-desc is the dish
     * name followed by "Dish", and that container — never a bare title match —
     * is the only thing this tool will tap. The promo strips do NOT carry one:
     * neither "Want to repeat?" nor "Suggested pairings for …" nor the
     * post-add carousel names its cards that way. Both live failures came from
     * treating their tiles as rows (2026-08-17: a "+" meant for the 2nd
     * paratha hit a suggestion; 2026-08-18: "Lacha Paratha" matched the
     * clipped "Want to repeat?" tile, whose own card renders no stepper, so
     * the ancestor walk from it landed on the neighbouring PANEER LABABDAR and
     * added that instead).
     *
     * A row must also carry its OWN add control. A horizontally-scrolled tile
     * that is half off-screen still reports clamped bounds, so "is it visible"
     * cannot be read from geometry — but a clipped card renders no stepper,
     * which is the same question answered honestly.
     */
    const rowFor = (root: UiNode, name: string): UiNode | null => {
      const wanted = name.toLowerCase();
      const words = wanted.split(/\s+/);
      const rows = walk(root).filter(
        (n) => !!n.bounds && !!rowName(n) && walk(n).some(isAddWrapper),
      );
      const named = (n: UiNode) => rowName(n)!.toLowerCase();
      return (
        rows.find((n) => named(n) === wanted) ??
        // The container name can differ from the title the menu renders (a
        // truncated title, a trailing size). Shortest wins, which keeps
        // "Lacha Paratha" off "2 Pcs of Chicken Kadhai with 2 Lacha Paratha".
        rows
          .filter((n) => words.every((w) => named(n).includes(w)))
          .sort((a, b) => named(a).length - named(b).length)[0] ??
        null
      );
    };

    // Finding a dish is retried, because a single attempt is flaky: run 7 hit
    // '"Lacha Paratha" is not on this menu' on the same menu where run 6 added
    // it. The in-menu search overlay sometimes does not take the tap, and the
    // menu is virtualised, so the dish is simply not in the tree yet. Scrolling
    // is the fallback for when the search will not open at all.
    const findDish = async (name: string): Promise<UiNode | null> => {
      const match = (root: UiNode) => rowFor(root, name);

      for (let round = 0; round < 3; round++) {
        const here = await waitForLynxTree(s);
        const already = match(here);
        if (already) return already;

        const entry = walk(here).find((n) => /search for dishes/i.test(label(n)) && !!n.bounds);
        if (entry?.bounds) {
          await s.tap((entry.bounds.x + entry.bounds.x2) / 2, (entry.bounds.y + entry.bounds.y2) / 2);
          await sleep(4000);
          const field = await s.waitFor(UIA, 'new UiSelector().className("android.widget.EditText")', 12_000);
          if (field) {
            await s.click(field);
            await sleep(700);
            for (let i = 0; i < 40; i++) await s.shell('input', ['keyevent', 'KEYCODE_DEL']);
            await s.sendKeys(field, name);
            await sleep(6000);
            const hit = match(await waitForLynxTree(s));
            if (hit) return hit;
          }
          // Search opened but did not surface it — leave the overlay so the
          // scroll fallback below is scanning the real menu.
          await s.back().catch(() => {});
          await sleep(2500);
        }

        for (let screen = 0; screen < 8; screen++) {
          const hit = match(await waitForLynxTree(s, 12_000, 3));
          if (hit) return hit;
          await s.scrollDown();
          await sleep(1300);
        }
      }
      return null;
    };

    // Converge on the requested quantity rather than tapping a fixed number of
    // times. Blind taps cannot tell "the cart already had one" from "my tap
    // missed" — the previous version aborted on a leftover paratha claiming the
    // taps were not landing, when the tap was fine and the cart was dirty.
    // Reading the stepper each time handles both, and also fixes a cart the
    // clearing step failed to empty.
    const dishNode = await findDish(item.name);
    if (!dishNode) throw new Error(`"${item.name}" is not on this menu (searched and scrolled)`);

    const dishName = rowName(dishNode) ?? label(dishNode);

    /**
     * The dish's row as it stands RIGHT NOW — re-read after every tap, because
     * adding an item re-renders the list around it.
     *
     * There is deliberately no fallback here. A row this tool cannot name is a
     * row it will not tap: guessing one by climbing ancestors is what added a
     * Paneer Lababdar (see rowFor above), and "no card" costs a stopped run
     * while "wrong card" costs someone else's dinner.
     */
    const cardNow = async () => {
      const card = rowFor(await waitForLynxTree(s), dishName);
      if (!card) {
        throw new Error(
          `lost the menu row for "${dishName}" — it is no longer on screen with its own add control, ` +
            'and this refuses to tap a card it cannot name',
        );
      }
      // One row, one stepper, one dish.
      if (walk(card).filter(isAddWrapper).length > 1 || walk(card).filter((n) => !!rowName(n)).length > 1) {
        throw new Error(
          `the row for "${dishName}" spans more than one dish — refusing to tap, it could add the wrong food`,
        );
      }
      return card;
    };
    const countIn = (card: UiNode): number => {
      if (!walk(card).some(isIncrement)) return 0; // still showing ADD ⇒ not in the cart
      // Read the number from inside the stepper, not from the first digits in
      // the card: a row also carries its rating, and on a combo row ("5 (7)")
      // that rating is the first bare integer in the tree.
      const stepper = walk(card).find(isAddWrapper) ?? card;
      const n = walk(stepper)
        .map(label)
        .find((v) => /^\d+$/.test(v));
      return n ? Number(n) : 0;
    };

    let card = await cardNow();
    let have = countIn(card);
    if (have) console.log(`   already in the cart: ${have} × "${dishName}"`);

    for (let guard = 0; have !== item.quantity && guard < item.quantity + 8; guard++) {
      const up = have < item.quantity;
      const control = walk(card).find((n) => (up ? (have === 0 ? isFirstAdd(n) || isIncrement(n) : isIncrement(n)) : isDecrement(n)) && !!n.bounds);
      if (!control?.bounds) throw new Error(`no ${up ? 'add' : 'remove'} control on the card for "${dishName}"`);
      await s.tap((control.bounds.x + control.bounds.x2) / 2, (control.bounds.y + control.bounds.y2) / 2);
      await sleep(4500);

      // Customisable dishes interpose a sheet; "Add Item | ₹109.50" confirms it.
      const sheet = await waitForLynxTree(s, 15_000, 3);
      const confirm = walk(sheet).find(
        (n) => /^add item\b/i.test(label(n)) && !SUBSCRIPTION_TRAP.test(label(n)) && !!n.bounds,
      );
      if (confirm?.bounds) {
        await s.tap((confirm.bounds.x + confirm.bounds.x2) / 2, (confirm.bounds.y + confirm.bounds.y2) / 2);
        await sleep(4500);
      }
      await dismissOverlays(s);

      card = await cardNow();
      const now = countIn(card);
      if (now === have) {
        throw new Error(
          `"${dishName}" still reads ${now} after a ${up ? 'add' : 'remove'} tap — the control is ` +
            'not responding, so the cart cannot be made to match the order',
        );
      }
      have = now;
      console.log(`   "${dishName}" → ${have}`);
    }
    if (have !== item.quantity) {
      throw new Error(`could not reach ${item.quantity} × "${dishName}" (stuck at ${have})`);
    }
    added.push(dishName);
  }

  // ── Cart ──────────────────────────────────────────────────────────────────
  rule('Cart');
  const bar = walk(await waitForLynxTree(s)).find(
    (n) => /^(view cart|\d+ items? added)/i.test(label(n)) && !!n.bounds,
  );
  if (bar?.bounds) {
    await s.tap((bar.bounds.x + bar.bounds.x2) / 2, (bar.bounds.y + bar.bounds.y2) / 2);
  } else {
    await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.ViewCartLynxActivity`]).catch(() => {});
  }
  await sleep(7000);
  await dismissOverlays(s);
  const cart = await waitForLynxTree(s);
  await snap(s, 'cart');

  // Swiggy slips a ₹1 Swiggy One trial into the cart on its own. It renews at
  // full price later, so it is reported loudly rather than quietly paid for.
  // Narrow on purpose: a bare /swiggy one/ also matches the savings banner
  // ("₹51 saved! Including Swiggy One benefits"), which is not a charge. That
  // false alarm fired on a cart with no trial in it, and a warning that cries
  // wolf is a warning people stop reading.
  if (walk(cart).some((n) => /one added at ₹1|swiggy one\b[^|]{0,40}₹\s*1\b|add(ed)? swiggy one/i.test(label(n)))) {
    console.log('   ⚠ Swiggy added a ₹1 Swiggy One trial to this cart. It AUTO-RENEWS at full');
    console.log('     price. Remove it in the app before confirming, or accept that charge.');
  }

  // Second, independent check on the delivery contact, read where it actually
  // counts. Swiggy prints "You are ordering for <name>" on the cart when an
  // address carries a receiver; if the cart does not name them, the order would
  // reach the door under the account owner's name and the rider would call the
  // wrong person.
  if (order.recipient) {
    const cartText = walk(cart).map(label).join(' | ').toLowerCase();
    const named =
      cartText.includes(order.recipient.name.toLowerCase()) ||
      cartText.replace(/\D/g, '').includes(order.recipient.phone);
    if (!named) {
      throw new Error(
        `the cart does not name ${order.recipient.name} as the person being ordered for — ` +
          "refusing to pay, the order would go out under the account owner's name",
      );
    }
    const line = walk(cart).map(label).find((v) => /ordering for/i.test(v));
    console.log(`   ✓ cart confirms the contact${line ? `: "${line}"` : ''}`);
  }

  // WHAT IS IN THE CART, line by line, against what was asked for.
  //
  // Swiggy writes each line's whole state into one content-desc — "Veg Item
  // Garlic Breadsticks Quantity 1 Item Total 99" — so the quantity is readable
  // and there is no excuse for paying without checking it. The first completed
  // order could only report "2 items", which said nothing about whether all
  // four parathas made it.
  const cartLines = walk(cart)
    .map((n) => (n.desc || n.text).trim())
    .filter((v) => /quantity\s+\d+/i.test(v));
  for (const item of items) {
    const words = item.name.toLowerCase().split(/\s+/);
    const line = cartLines.find((v) => words.every((w) => v.toLowerCase().includes(w)));
    if (!line) {
      throw new Error(
        `"${item.name}" is not in the cart (lines found: ${JSON.stringify(cartLines.slice(0, 4))}) — ` +
          'refusing to pay for a cart that does not match the order',
      );
    }
    const qty = Number(line.match(/quantity\s+(\d+)/i)?.[1] ?? '0');
    if (qty !== item.quantity) {
      throw new Error(
        `the cart holds ${qty} × "${item.name}" but the order asked for ${item.quantity} — ` +
          'refusing to pay for the wrong quantity',
      );
    }
    console.log(`   ✓ ${qty} × ${item.name}`);
  }

  // ...and what is in the cart that NOBODY ASKED FOR.
  //
  // The loop above only proves the requested dishes are right; it is blind to
  // anything else in the cart. That blindness is what let the 2026-08-17 run
  // reach "3 Items added" while the order named one dish — a stray tap on the
  // "People usually pair this with" carousel had queued a suggestion, and only
  // the stepper mismatch happened to stop it. With the carousel bug fixed this
  // should never fire; it stays because the cap alone would happily pay for
  // someone else's Chicken Chilli inside a ₹250 budget.
  const extras = cartLines.filter((line) => {
    const v = line.toLowerCase();
    if (/swiggy one/i.test(v)) return false; // reported separately above
    return !items.some((i) => i.name.toLowerCase().split(/\s+/).every((w) => v.includes(w)));
  });
  if (extras.length) {
    throw new Error(
      `the cart holds ${extras.length} line(s) the order did not ask for: ${JSON.stringify(extras)} — ` +
        'refusing to pay for food nobody ordered. Empty the cart in the app and re-run',
    );
  }

  // THE BILL. There is no "Total" or "To Pay" label anywhere on this screen —
  // that assumption is what made this read "(not read)" and silently skip the
  // cap check. The figure lives on the cart's own CTA: "Pay ₹151 using Swiggy
  // Money" (the payment screen words it "with"), so that is what is parsed.
  const payLine = walk(cart)
    .map(label)
    .find((v) => /^pay\s*₹?\s*[\d,.]+\s*(using|with)\b/i.test(v));
  // Swiggy's cart footer does not always carry a "Pay ₹N using …" CTA: on the
  // 2026-08-18 build the button's accessibility label is just "Make payment,
  // tap to go to payment" and the figure lives on the bill link beside it, as
  // "View detailed bill, Cart total is 227 Rupees" — no ₹ sign, so the generic
  // amount parser cannot see it either. That is why a cart plainly showing
  // ₹227 read "(not read)" and skipped the first half of the cap check. The
  // struck-through "To Pay ₹278 ₹227" button is deliberately NOT used: it
  // carries both the before- and after-offer figures with no way to tell them
  // apart, and it is laid out at zero height anyway.
  const billDesc = walk(cart)
    .map(label)
    .find((v) => /cart total is\s*[\d,.]+\s*rupees/i.test(v));
  const billFromDesc = billDesc
    ? parseAmountPaise(`₹${/cart total is\s*([\d,.]+)/i.exec(billDesc)![1]!}`)
    : null;
  const cartTotalPaise =
    (payLine ? parseAmountPaise(payLine) : null) ??
    billFromDesc ??
    walk(cart)
      .map(label)
      .filter((v) => /to pay|grand total|bill total/i.test(v))
      .map(parseAmountPaise)
      .find((p): p is number => p !== null) ??
    null;
  console.log(`   bill on the cart: ${cartTotalPaise === null ? '(not read)' : rupees(cartTotalPaise)}${payLine ? ` — from "${payLine}"` : ''}`);
  if (cartTotalPaise === null && CONFIRM) {
    // Unreadable is not the same as within budget. Paying here would leave the
    // cap enforced in only one place instead of two.
    throw new Error('could not read the bill on the cart — refusing to pay with the budget unverified');
  }
  if (cartTotalPaise !== null && cartTotalPaise > maxTotalPaise) {
    throw new Error(`bill ${rupees(cartTotalPaise)} exceeds your cap ${rupees(maxTotalPaise)}`);
  }

  // ── Payment ───────────────────────────────────────────────────────────────
  rule('Payment');
  // Matched on the ACCESSIBILITY label, which is not what the button says. The
  // cart's green CTA reads "Proceed to Pay" on screen but exposes "Make
  // payment, tap to go to payment" to the tree — so a regex built from the
  // visible words found nothing, the payment screen never opened, and the
  // wallet then read "(not offered)" because it was being looked for on the
  // cart (2026-08-18).
  const payEntry = walk(cart).find(
    (n) =>
      /change payment method|payment options|proceed to pay|currently paying|make payment|go to payment/i.test(
        label(n),
      ) && !!n.bounds,
  );
  if (payEntry?.bounds) {
    await s.tap((payEntry.bounds.x + payEntry.bounds.x2) / 2, (payEntry.bounds.y + payEntry.bounds.y2) / 2);
    await sleep(7000);
    await dismissOverlays(s);
  }
  const pay = await waitForLynxTree(s);
  await snap(s, 'payment');

  // The balance is NOT on the row's own text. Swiggy renders "Swiggy Money"
  // and "₹78" as sibling nodes and puts the pair on the CARD's content-desc as
  // "Swiggy Money, 78" — no ₹ sign, which the generic amount parser cannot
  // see. So a wallet plainly showing ₹78 was reported as "(not read)", and the
  // run blamed the selector instead of the balance (2026-08-18).
  const walletRow = walk(pay).find((n) => /swiggy\s*money/i.test(label(n)));
  const walletCard = walk(pay).find((n) => /swiggy\s*money\s*,\s*[\d,.]+/i.test(n.desc));
  const walletText = [walletRow ? label(walletRow) : '', walletCard?.desc.trim() ?? '']
    .filter(Boolean)
    .join(' | ');
  const fromCard = walletCard
    ? parseAmountPaise(`₹${/swiggy\s*money\s*,\s*([\d,.]+)/i.exec(walletCard.desc)![1]!}`)
    : null;
  // Last resort: a ₹ figure laid out on the same line as the wallet's label.
  const sameLine =
    walletRow?.bounds &&
    walk(pay).find(
      (n) =>
        n !== walletRow &&
        !!n.bounds &&
        /^₹\s*[\d,.]+$/.test(label(n)) &&
        n.bounds.y < walletRow.bounds!.y2 &&
        n.bounds.y2 > walletRow.bounds!.y,
    );
  const balancePaise =
    fromCard ??
    (walletText ? parseAmountPaise(walletText) : null) ??
    (sameLine ? parseAmountPaise(label(sameLine)) : null);
  console.log(`   wallet row: ${walletText || '(not offered)'}`);
  console.log(`   balance:    ${balancePaise === null ? '(not read)' : rupees(balancePaise)}`);

  // The pay button carries the figure that will actually be charged.
  const payBtn = walk(pay).find((n) => /^pay ₹?[\d,.]+ with /i.test(label(n)) && !!n.bounds);
  const chargedPaise = payBtn ? parseAmountPaise(label(payBtn)) : null;
  console.log(`   pay button: ${payBtn ? `"${label(payBtn)}"` : '(none found)'}`);

  if (payment === 'swiggy_money') {
    if (!walletRow) throw new Error('Swiggy Money is not offered on this account');
    if (balancePaise === null) throw new Error('could not read the wallet balance');
    // Balance BEFORE selection, and against the cart bill when the pay button
    // has not appeared yet. A wallet that cannot cover the bill leaves its
    // toggle off, so checking selection first blames the selector for what is
    // really an empty wallet: a ₹78 balance against a ₹227 bill was reported
    // as 'the wallet row does not say "Selected"' (2026-08-18).
    const owed = chargedPaise ?? cartTotalPaise;
    if (owed !== null && balancePaise < owed) {
      throw new Error(
        `Swiggy Money holds ${rupees(balancePaise)} but the bill is ${rupees(owed)} — top the wallet up in ` +
          'the app, or order with "payment": "cod". Partial wallet payment is refused because the remainder ' +
          'needs a card OTP nobody is here to type',
      );
    }
    if (!/selected/i.test(walletText)) {
      throw new Error(
        `the wallet row does not say "Selected" (${JSON.stringify(walletText)}) — refusing to pay. On builds ` +
          'that show a toggle instead of the word, switch Swiggy Money on in the app and re-run',
      );
    }
    if (payBtn && !/swiggy\s*money/i.test(label(payBtn))) {
      throw new Error(`the pay button says "${label(payBtn)}" — that is not the wallet, refusing`);
    }
  }
  if (chargedPaise !== null && chargedPaise > maxTotalPaise) {
    throw new Error(`pay button asks ${rupees(chargedPaise)}, over your cap ${rupees(maxTotalPaise)}`);
  }

  if (!CONFIRM) {
    rule('STOPPING — nothing was ordered, nothing was paid');
    console.log(`   ${added.join(', ')} are in the cart, priced at ${chargedPaise === null ? '?' : rupees(chargedPaise)}.`);
    console.log('   Re-run with --confirm to place it, or clear the cart in the app.');
  } else {
    if (!payBtn?.bounds) throw new Error('no pay button to press');
    rule(`PLACING THE ORDER — ${label(payBtn)}`);
    await s.tap((payBtn.bounds.x + payBtn.bounds.x2) / 2, (payBtn.bounds.y + payBtn.bounds.y2) / 2);
    // Past this point the order may exist even if the confirmation is missed.
    await sleep(15_000);
    await snap(s, 'placed');
    const after = walk(await waitForLynxTree(s, 60_000, 3)).map(label).join(' | ');
    console.log(`   screen now: ${after.slice(0, 300)}`);
    console.log('   ✓ pay was tapped. VERIFY IN THE APP — and if this errored, assume it MAY have gone through.');
  }
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  await snap(s, 'failed').catch(() => {});
  if (added.length) console.error(`  NOTE: ${added.join(', ')} may still be in the cart — clear it in the app.`);
  process.exitCode = 1;
} finally {
  await s.quit();
}
