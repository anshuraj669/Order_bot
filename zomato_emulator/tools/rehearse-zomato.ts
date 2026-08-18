/**
 * A full dress rehearsal of the ordering flow, with NO money involved.
 *
 *   npm run rehearse                                  # current address, first restaurant
 *   npm run rehearse -- "Domino's Pizza" "Tandoori Loaded Veg Taco"
 *   npm run rehearse -- "Domino's Pizza" "Garlic Breadsticks" "Kankarbagh, Patna"
 *
 * It walks every step the real order takes — address, nearby restaurants,
 * menu, add to cart, the bill, on to the checkout screen and into the payment
 * methods list (which it only READS, to report whether Zomato Money is offered
 * and covers the bill) — then STOPS, empties the cart and verifies it is empty.
 * No payment method is selected and the pay button is never located, let alone
 * tapped; this file contains no code that could tap it.
 *
 * Screenshots of each step land in `.calibration/rehearsal-*.png` so the flow
 * can be reviewed afterwards.
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { sleep, type AppiumSession } from '../src/mobile/appium.js';
import { ZOMATO_PACKAGE, ZomatoAdapter } from '../src/adapters/zomato.js';
import { find, parseHierarchy, walk } from '../src/mobile/hierarchy.js';
import { rupees } from '../src/core/types.js';

const RESTAURANT = process.argv[2] ?? null;
const DISH = process.argv[3] ?? null;
const ADDRESS = process.argv[4] ?? null;

const UIA = '-android uiautomator' as const;
const OUT = '.calibration';
const adapter = new ZomatoAdapter() as any;

let step = 0;
const shot = async (s: AppiumSession, label: string) => {
  mkdirSync(OUT, { recursive: true });
  const tag = `rehearsal-${String(++step).padStart(2, '0')}-${label}`;
  writeFileSync(`${OUT}/${tag}.png`, Buffer.from(await s.screenshotBase64(), 'base64'));
  return tag;
};

const rule = (title: string) => console.log(`\n${'─'.repeat(66)}\n▶ ${title}\n${'─'.repeat(66)}`);

const s: AppiumSession = await adapter.openSession(process.env.ANDROID_DEVICE ?? 'emulator-5554');

try {
  // ── 1. Where are we delivering? ──────────────────────────────────────────
  rule('1. Delivery address');
  if (ADDRESS) {
    const resolved = await adapter.setDeliveryLocation(s, { location: ADDRESS, label: 'Other' });
    console.log(`   set from "${ADDRESS}"`);
    console.log(`   → ${resolved}`);
  } else {
    await adapter.openDeliveryHome(s);
    const el = await s.findOrNull(UIA, `new UiSelector().resourceId("${ZOMATO_PACKAGE}:id/location_title")`);
    console.log(`   using the address already set: ${el ? await s.text(el) : '(unknown)'}`);
  }
  console.log(`   [${await shot(s, 'address')}]`);

  // ── 2. What delivers here? ───────────────────────────────────────────────
  rule('2. Restaurants delivering to this address');
  const nearby = await adapter.listNearbyRestaurants(s, 8);
  for (const r of nearby) {
    console.log(`   ${r.name.slice(0, 34).padEnd(36)} ${(r.rating ?? '-').padEnd(5)} ${(r.eta ?? '-').padEnd(13)} ${r.offer ?? ''}`);
  }
  const target = RESTAURANT ?? nearby[0]?.name;
  if (!target) throw new Error('no restaurants listed for this address');
  console.log(`   [${await shot(s, 'restaurants')}]`);

  // ── 3. Open the menu ─────────────────────────────────────────────────────
  rule(`3. Opening "${target}"`);
  const name = await adapter.openRestaurant(s, { restaurantHint: target, items: [] });
  console.log(`   on the menu for: ${name}`);
  if (await adapter.clearCart(s)) {
    console.log('   (an old cart was found and emptied first)');
    await adapter.openDeliveryHome(s);
    await adapter.openRestaurant(s, { restaurantHint: target, items: [] });
  }
  console.log(`   [${await shot(s, 'menu')}]`);

  // ── 4. Add the dish ──────────────────────────────────────────────────────
  const dish = DISH ?? 'Garlic Breadsticks';
  rule(`4. Adding "${dish}" to the cart`);
  const item = await adapter.addItem(s, dish, 1);
  console.log(`   matched:    ${item.matchedName}`);
  console.log(`   confidence: ${item.confidence.toFixed(2)}`);
  console.log(`   price:      ${rupees(item.pricePaise)}`);
  console.log(`   [${await shot(s, 'added')}]`);

  // ── 5. The cart and the real bill ────────────────────────────────────────
  rule('5. Cart and bill');
  await adapter.openCart(s);
  const totalPaise = await adapter.readTotalPaise(s);
  console.log(`   item total: ${rupees(item.pricePaise)}`);
  console.log(`   TO PAY:     ${rupees(totalPaise)}   (fees/taxes ${rupees(totalPaise - item.pricePaise)})`);
  console.log(`   [${await shot(s, 'cart')}]`);

  // ── 6. Proceed toward checkout — and stop ────────────────────────────────
  rule('6. Checkout screen (STOPPING HERE — nothing is ordered)');
  const proceed = await s.findOrNull(UIA, `new UiSelector().resourceId("${ZOMATO_PACKAGE}:id/tv_action_text")`);
  if (proceed) {
    const label = (await s.text(proceed).catch(() => '')) || '(button)';
    console.log(`   tapping: "${label}"`);
    await s.click(proceed);
    await sleep(8000);
  } else {
    console.log('   no proceed button found on the cart');
  }
  console.log(`   now on: ${await s.currentActivity()}`);
  console.log(`   [${await shot(s, 'checkout')}]`);

  // Report what checkout is offering, so the payment step can be calibrated
  // without ever committing to it.
  const root = parseHierarchy(await s.source(), ZOMATO_PACKAGE);
  const seen = new Set<string>();
  console.log('\n   what this screen offers:');
  for (const n of walk(root)) {
    const v = (n.text || n.desc).trim();
    if (!v || v.length > 60 || seen.has(v)) continue;
    if (!/cash|cod|pay|upi|card|wallet|address|deliver|place order|total|₹/i.test(v)) continue;
    seen.add(v);
    console.log(`     ${JSON.stringify(v).padEnd(48)} #${n.id}`);
  }

  // ── 6b. What can this account actually pay with? ─────────────────────────
  // Opens the payment-methods list and READS it: is Zomato Money offered, and
  // does it hold enough for this bill? Selecting a method is not done here and
  // the pay button is never located, let alone tapped.
  rule('6b. Payment methods (reading only — nothing is selected or paid)');
  try {
    await adapter.openPaymentScreen(s);
    const wallet = await adapter.findWalletRow(s);
    if (!wallet) {
      console.log('   Zomato Money: NOT offered on this screen');
      console.log('   → this account can only order with "payment": "cod"');
    } else {
      const bal = wallet.balancePaise;
      console.log(`   Zomato Money: "${wallet.label}"`);
      console.log(`   balance:      ${bal === null ? '(unreadable)' : rupees(bal)}`);
      console.log(`   this bill:    ${rupees(totalPaise)}`);
      console.log(
        bal === null
          ? '   → the balance could not be read, so a wallet order would be refused'
          : bal >= totalPaise
            ? '   → enough to cover it: "payment": "zomato_money" would work'
            : `   → short by ${rupees(totalPaise - bal)}; top up or use "cod"`,
      );
    }
  } catch (err) {
    console.log(`   could not open the payment methods: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Screenshot and dump WHATEVER is on screen, success or failure. On failure
  // this is the whole point of the step: the selectors past the cart footer are
  // uncalibrated, so the screen that did appear is the evidence needed to fix
  // them — and a step that fails silently teaches nothing.
  console.log(`   now on: ${await s.currentActivity()}`);
  console.log(`   [${await shot(s, 'payment-methods')}]`);
  const pay = parseHierarchy(await s.source(), ZOMATO_PACKAGE);
  const shown = new Set<string>();
  console.log('\n   what this screen offers:');
  for (const n of walk(pay)) {
    const v = (n.text || n.desc).trim();
    if (!v || v.length > 60 || shown.has(v)) continue;
    if (!/pay|upi|card|wallet|money|credit|bank|balance|₹|cash|select|add/i.test(v)) continue;
    shown.add(v);
    console.log(`     ${JSON.stringify(v).padEnd(48)} #${n.id}`);
  }

  // ── 7. Undo everything ───────────────────────────────────────────────────
  rule('7. Backing out and removing the item');
  // One extra press over what the checkout stop needed: the payment-methods
  // list is a screen deeper than where step 6 stopped.
  for (let i = 0; i < 7; i++) {
    if (/MenuResCart/i.test(await s.currentActivity())) break;
    await s.back().catch(() => {});
    await sleep(3000);
  }
  console.log(`   back on: ${await s.currentActivity()}`);

  // Re-enter the restaurant first: after checkout the menu screen is showing
  // the cart fragment, where the dish cards (and their steppers) are absent.
  await adapter.openDeliveryHome(s);
  await adapter.openRestaurant(s, { restaurantHint: target, items: [] });

  // Remove via the dish's own menu card. Going through the cart screen does
  // not work here: having opened checkout, the cart bar now jumps straight to
  // address selection.
  const removed = await adapter.removeItem(s, item.matchedName);
  console.log(`   removed "${item.matchedName}": ${removed}`);

  await adapter.closeMenuSearch(s);
  const stillThere = await adapter.cartBar(s);
  console.log(`   cart bar still present: ${!!stillThere}  ${stillThere ? '(SOMETHING IS STILL IN THE CART)' : '→ cart is empty'}`);
  console.log(`   [${await shot(s, 'emptied')}]`);

  if (stillThere) {
    rule('⚠ Flow reviewed, but the cart is NOT empty');
    console.log(`   Nothing was ordered and nothing was paid, but "${item.matchedName}" is`);
    console.log('   still in the cart. Remove it in the app before ordering anything else.');
    process.exitCode = 1;
  } else {
    rule('Done — nothing was ordered, nothing was paid');
    console.log(`   Walked the whole flow through to checkout for ${rupees(totalPaise)},`);
    console.log('   then removed the item. The cart is verified empty.');
  }
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  await shot(s, 'failed').catch(() => {});
  // Leave no food behind even on failure.
  await adapter.removeItem(s, DISH ?? '').catch(() => {});
  process.exitCode = 1;
} finally {
  await s.quit();
}
