/**
 * Walk the whole Swiggy APP ordering flow and record every screen — WITHOUT
 * placing an order.
 *
 *   npm run probe
 *   npm run probe -- "Domino's Pizza" "Garlic Breadsticks"
 *
 * home → search → restaurant → add item → cart → payment options → Swiggy Money
 *
 * At each step it dismisses whatever overlay is up, waits for the Lynx tree to
 * populate (see src/mobile/lynx.ts for why that wait is the whole ballgame),
 * dumps the hierarchy and a screenshot to `.calibration/`, and prints what the
 * screen exposes. That output is the calibration data an app ordering adapter
 * needs; right now the app path has none, because this project drove the
 * website until 2026-08-17.
 *
 * ── What it will not do ────────────────────────────────────────────────────
 * It never taps a control whose label matches /place order|pay now|proceed to
 * pay/ — there is no code path here that can commit an order. It also refuses
 * the Swiggy One upsell explicitly: that modal's accept button is labelled
 * "Add to cart", identical to a dish's, and tapping it buys a ₹1-for-3-months
 * subscription that auto-renews. It is skipped, never accepted.
 *
 * It DOES add a real item to a real cart (there is no other way to reach a
 * payment screen) and removes it again at the end, reporting honestly if it
 * could not.
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { AppiumSession, sleep, type Caps } from '../src/mobile/appium.js';
import { cardFor, parseHierarchy, walk, type UiNode } from '../src/mobile/hierarchy.js';
import {
  dismissOverlays,
  SUBSCRIPTION_TRAP,
  SWIGGY_PACKAGE,
  textNodeCount,
  waitForLynxTree,
} from '../src/mobile/lynx.js';
import { parseAmountPaise, rupees } from '../src/core/types.js';

const RESTAURANT = process.argv[2] ?? "Domino's Pizza";
const DISH = process.argv[3] ?? 'Garlic Breadsticks';
const OUT = '.calibration';
const UIA = '-android uiautomator' as const;

const rule = (t: string) => console.log(`\n${'─'.repeat(70)}\n▶ ${t}\n${'─'.repeat(70)}`);
const label = (n: UiNode) => (n.text || n.desc).trim();

let step = 0;
async function record(s: AppiumSession, name: string): Promise<UiNode> {
  const root = await waitForLynxTree(s);
  const xml = await s.source();
  mkdirSync(OUT, { recursive: true });
  const tag = `${String(++step).padStart(2, '0')}-${name}`;
  writeFileSync(`${OUT}/probe-${tag}.xml`, xml);
  writeFileSync(`${OUT}/probe-${tag}.png`, Buffer.from(await s.screenshotBase64(), 'base64'));
  console.log(`   activity: ${await s.currentActivity()}`);
  console.log(`   tree:     ${(xml.length / 1024).toFixed(1)}KB, ${walk(root).length} nodes, ${textNodeCount(root)} with text`);
  const seen = walk(root).map(label).filter((v) => v && v.length < 44);
  console.log(`   text:     ${[...new Set(seen)].slice(0, 14).join(' | ') || '(none)'}`);
  console.log(`   saved:    ${OUT}/probe-${tag}.{xml,png}`);
  return root;
}

const caps: Caps = {
  deviceName: process.env.ANDROID_DEVICE ?? 'emulator-5554',
  udid: process.env.ANDROID_DEVICE ?? 'emulator-5554',
  appPackage: SWIGGY_PACKAGE,
  noReset: true,
};

const s = await AppiumSession.create(caps);
let added = false;

try {
  rule('1. Home');
  await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.HomeActivity`]).catch(() => {});
  await sleep(6000);
  await dismissOverlays(s);

  // A cold start often lands on "Select Your Location"
  // (.activities.SearchLocationActivityV3) rather than home, and every later
  // step then fails looking for a search box that is not there. Resolve it by
  // choosing the address the account ALREADY has selected — which changes
  // nothing about where the food would go.
  if (/SearchLocation/i.test(await s.currentActivity())) {
    const picker = await waitForLynxTree(s, 20_000, 3);
    const marker = walk(picker).find((n) => /^selected$/i.test(label(n)));
    const target =
      (marker && cardFor(marker, (n) => /tv_area_name|action /i.test(n.desc), 6)) ??
      walk(picker).find((n) => /saved addresses/i.test(label(n)))?.parent;
    const row = target && walk(target).find((n) => !!n.bounds && label(n).length > 3);
    if (row?.bounds) {
      console.log(`   on the location picker; choosing the already-selected address "${label(row)}"`);
      await s.tap((row.bounds.x + row.bounds.x2) / 2, (row.bounds.y + row.bounds.y2) / 2);
      await sleep(7000);
      await dismissOverlays(s);
    }
  }
  const home = await record(s, 'home');
  if (walk(home).some((n) => /phone number|log ?in|sign ?up/i.test(label(n)))) {
    rule('STOPPED: the app is signed out — attestation blocks OTP login on an emulator');
    process.exit(1);
  }

  rule(`2. Search "${RESTAURANT}"`);
  const search = walk(home).find((n) => /search for/i.test(label(n)) && !!n.bounds);
  if (!search?.bounds) throw new Error('no search control on the home screen');
  await s.tap((search.bounds.x + search.bounds.x2) / 2, (search.bounds.y + search.bounds.y2) / 2);
  await sleep(4000);
  const box = await s.waitFor(UIA, 'new UiSelector().className("android.widget.EditText")', 15_000);
  if (!box) throw new Error('the search screen never showed a text field');
  await s.click(box);
  await sleep(800);
  await s.sendKeys(box, RESTAURANT);
  await sleep(2000);
  await s.shell('input', ['keyevent', 'KEYCODE_ENTER']);
  await sleep(6000);
  const results = await record(s, 'search-results');

  rule(`3. Open "${RESTAURANT}"`);
  // MUST exclude the EditText, and MUST be below it. Swiggy's search field
  // holds the query text too ("Domino's Pizza") and is itself clickable, so a
  // naive "first node containing the name" match lands on the search box and
  // merely refocuses it — measured 2026-08-17: the field at [84,258][793,389]
  // versus the real result, a non-clickable TextView at [294,1271][975,1331].
  // The Zomato adapter carries the identical warning; the two apps behave the
  // same way here.
  const needle = RESTAURANT.toLowerCase().split(' ')[0]!;
  const resultCard = walk(results).find(
    (n) =>
      label(n).toLowerCase().includes(needle) &&
      !/EditText/i.test(n.cls) &&
      !!n.bounds &&
      n.bounds.y > 450,
  );
  if (!resultCard?.bounds) throw new Error(`no result matching "${RESTAURANT}" below the search field`);
  console.log(`   tapping "${label(resultCard)}" at y=${resultCard.bounds.y} (${resultCard.cls.split('.').pop()})`);
  await s.tap(
    (resultCard.bounds.x + resultCard.bounds.x2) / 2,
    (resultCard.bounds.y + resultCard.bounds.y2) / 2,
  );
  await sleep(7000);
  await dismissOverlays(s);
  const menu = await record(s, 'menu');

  rule(`4. Add "${DISH}"`);
  const screenText = walk(menu).map(label).join(' | ');
  if (SUBSCRIPTION_TRAP.test(screenText)) {
    throw new Error('the Swiggy One upsell is covering the menu — refusing to tap anything here');
  }

  // Filter the menu with the restaurant's own dish search. Menus run to
  // hundreds of virtualised rows, so the requested dish is usually not in the
  // hierarchy at all until it is searched for.
  const dishSearch = walk(menu).find((n) => /search for dishes/i.test(label(n)) && !!n.bounds);
  if (dishSearch?.bounds) {
    await s.tap((dishSearch.bounds.x + dishSearch.bounds.x2) / 2, (dishSearch.bounds.y + dishSearch.bounds.y2) / 2);
    await sleep(3500);
    const field = await s.waitFor(UIA, 'new UiSelector().className("android.widget.EditText")', 12_000);
    if (field) {
      await s.click(field);
      await sleep(600);
      await s.sendKeys(field, DISH);
      await sleep(5000);
    }
  }
  const filtered = await record(s, 'dish-search');

  // THE FIX. The previous run tapped the first ADD on the menu and opened a
  // customisation sheet for "Big Big 6in1 Cheeseburst - Veg" (₹999) when the
  // request said Garlic Breadsticks. The ADD must come from the matched dish's
  // OWN card — the same rule zomato.ts states, for the same reason: nearest-by-
  // position adds the neighbouring dish, and the user pays for food they did
  // not ask for.
  const wanted = DISH.toLowerCase().split(/\s+/);
  const dishNode = walk(filtered)
    .filter((n) => {
      const v = label(n).toLowerCase();
      return !!v && v.length < 60 && !/EditText/i.test(n.cls) && wanted.every((w) => v.includes(w));
    })
    .sort((a, b) => label(a).length - label(b).length)[0];
  if (!dishNode) throw new Error(`"${DISH}" is not on this menu (after filtering)`);
  console.log(`   matched dish: "${label(dishNode)}"`);

  const isAdd = (n: UiNode) => /^add$/i.test(label(n)) || /^add button$/i.test(n.desc.trim());
  const dishCard = cardFor(dishNode, isAdd, 8);
  if (!dishCard) throw new Error(`found "${label(dishNode)}" but no ADD control in its card`);
  const addBtn = walk(dishCard).find((n) => isAdd(n) && !!n.bounds);
  if (!addBtn?.bounds) throw new Error('the dish card exposes no tappable ADD');
  console.log(`   ADD from this dish's own card at y=${addBtn.bounds.y}`);
  await s.tap((addBtn.bounds.x + addBtn.bounds.x2) / 2, (addBtn.bounds.y + addBtn.bounds.y2) / 2);
  await sleep(5000);
  added = true;

  // Customisable dishes open a sheet that must be confirmed with "Add Item".
  // Distinct from the Swiggy One modal's "Add to cart", which is a subscription.
  const sheet = await waitForLynxTree(s, 15_000, 3);
  const confirm = walk(sheet).find((n) => /^add item$/i.test(label(n)) && !!n.bounds);
  if (confirm?.bounds) {
    console.log(`   customisation sheet is up — confirming with "${label(confirm)}"`);
    await s.tap((confirm.bounds.x + confirm.bounds.x2) / 2, (confirm.bounds.y + confirm.bounds.y2) / 2);
    await sleep(5000);
  }
  await dismissOverlays(s);
  await record(s, 'after-add');

  rule('5. Cart');
  // Anchor on the bar's own wording. A bare /cart/ also matches "Add to cart"
  // and menu chrome, which is how the last run "opened the cart" without
  // leaving the menu.
  const cartBar = walk(await waitForLynxTree(s)).find(
    (n) => /^(view cart|\d+ items? added|view cart .*)$/i.test(label(n)) && !!n.bounds,
  );
  if (cartBar?.bounds) {
    await s.tap((cartBar.bounds.x + cartBar.bounds.x2) / 2, (cartBar.bounds.y + cartBar.bounds.y2) / 2);
  } else {
    await s.shell('am', ['start', '-n', `${SWIGGY_PACKAGE}/.activities.ViewCartLynxActivity`]).catch(() => {});
  }
  await sleep(6000);
  await dismissOverlays(s);
  const cart = await record(s, 'cart');
  const bill = walk(cart)
    .map(label)
    .map(parseAmountPaise)
    .filter((p): p is number => p !== null);
  console.log(`   amounts on the cart: ${bill.map(rupees).join(', ') || '(none read)'}`);

  rule('6. Payment options — is Swiggy Money there?');
  const payEntry = walk(cart).find(
    (n) => /payment|pay using|choose payment|proceed to pay/i.test(label(n)) && !!n.bounds,
  );
  if (!payEntry?.bounds) {
    console.log('   no payment control on the cart — it may sit below the fold, or need an address first');
  } else {
    console.log(`   tapping "${label(payEntry)}" (opens the method list; commits nothing)`);
    await s.tap((payEntry.bounds.x + payEntry.bounds.x2) / 2, (payEntry.bounds.y + payEntry.bounds.y2) / 2);
    await sleep(7000);
    await dismissOverlays(s);
    const pay = await record(s, 'payment-options');
    const wallet = walk(pay).find((n) => /swiggy\s*money/i.test(label(n)));
    if (wallet) {
      const card2 = wallet.parent ? walk(wallet.parent).map(label).join(' ') : label(wallet);
      const balance = parseAmountPaise(card2);
      console.log(`   ✓ Swiggy Money IS offered — row reads "${label(wallet)}"`);
      console.log(`     balance parsed: ${balance === null ? '(none found)' : rupees(balance)}`);
      console.log('     NOT selecting it: with a zero balance Swiggy would ask for the rest by card.');
    } else {
      console.log('   ✗ Swiggy Money is NOT on the payment list (expected at a ₹0 balance)');
    }
  }

  rule('7. Cleanup');
  if (!added) {
    console.log('   nothing was added, so nothing to remove');
  } else {
    for (let i = 0; i < 6; i++) {
      const root = await waitForLynxTree(s, 15_000, 3);
      const minus = walk(root).find((n) => /^-$|remove|decrease/i.test(label(n)) && !!n.bounds);
      if (!minus?.bounds) break;
      await s.tap((minus.bounds.x + minus.bounds.x2) / 2, (minus.bounds.y + minus.bounds.y2) / 2);
      await sleep(3000);
    }
    const left = walk(await waitForLynxTree(s, 15_000, 3)).some((n) => /view cart|item added/i.test(label(n)));
    console.log(left ? '   ⚠ SOMETHING IS STILL IN THE CART — clear it in the app' : '   ✓ cart is empty');
  }
  await record(s, 'final');
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  await record(s, 'failed').catch(() => {});
  if (added) console.error('  NOTE: an item was added before this failed — check the cart in the app.');
  process.exitCode = 1;
} finally {
  await s.quit();
}
