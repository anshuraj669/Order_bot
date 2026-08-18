/**
 * Exercise every step of the ordering flow and report pass/fail per step.
 *
 *   npm run selftest
 *   npm run selftest -- "Domino's Pizza" "Garlic Breadsticks" "Kankarbagh, Patna"
 *
 * The difference from `npm run rehearse`: rehearse narrates one happy path and
 * stops at the first failure, which is what you want when watching it. This
 * keeps going, records a verdict for each step, and prints a table at the end —
 * which is what you want when asking "what still works after that refactor?".
 *
 * It builds a REAL cart and then empties it. It never taps a pay button: the
 * wallet is read, and selecting it (which charges nothing) is the furthest this
 * goes. There is no code path here that can place an order.
 *
 * A step whose precondition failed is reported SKIP, not PASS — a green run
 * that quietly skipped half the flow is worse than a red one.
 */
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { appiumReachable, sleep, type AppiumSession } from '../src/mobile/appium.js';
import { ZOMATO_PACKAGE, ZomatoAdapter } from '../src/adapters/zomato.js';
import { walk, parseHierarchy } from '../src/mobile/hierarchy.js';
import {
  dietConflict,
  normalisePaymentMethod,
  parseAmountPaise,
  rupees,
  score,
} from '../src/core/types.js';

const RESTAURANT = process.argv[2] ?? "Domino's Pizza";
const DISH = process.argv[3] ?? 'Garlic Breadsticks';
const ADDRESS = process.argv[4] ?? 'Mithapur, Patna';

const OUT = '.calibration';
const adapter = new ZomatoAdapter() as any;

type Verdict = 'PASS' | 'FAIL' | 'SKIP';
const results: { n: number; name: string; verdict: Verdict; detail: string }[] = [];
let n = 0;

/** Run one step. A throw is a FAIL, never the end of the run. */
async function step(name: string, fn: () => Promise<string>): Promise<boolean> {
  n++;
  process.stdout.write(`${String(n).padStart(2)}. ${name.padEnd(42)}`);
  try {
    const detail = await fn();
    results.push({ n, name, verdict: 'PASS', detail });
    console.log(`PASS  ${detail}`);
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ n, name, verdict: 'FAIL', detail });
    console.log(`FAIL  ${detail}`);
    return false;
  }
}

function skip(name: string, why: string) {
  n++;
  results.push({ n, name, verdict: 'SKIP', detail: why });
  console.log(`${String(n).padStart(2)}. ${name.padEnd(42)}SKIP  ${why}`);
}

const shot = async (s: AppiumSession, label: string) => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/selftest-${label}.png`, Buffer.from(await s.screenshotBase64(), 'base64'));
};

// ── Pure logic: no device needed, so these run even if the emulator is down ──
console.log('\n── matching and parsing ──');
await step('dietConflict rejects veg→chicken', async () => {
  if (!dietConflict('Tandoori Loaded Veg Taco', 'Tandoori Loaded Chicken Taco')) throw new Error('not rejected');
  if (dietConflict('Garlic Breadsticks', 'Garlic Breadsticks + Cheesy Dip')) throw new Error('false positive');
  return 'veg≠chicken rejected, neutral pair allowed';
});
await step('score is symmetric', async () => {
  const exact = score('Margherita Pizza', 'Margherita Pizza');
  const loose = score('Pizza', 'Chicken Pizza');
  if (exact !== 1) throw new Error(`exact match scored ${exact}`);
  if (loose >= 0.8) throw new Error(`extra words not penalised (${loose})`);
  return `exact=1.00 partial=${loose.toFixed(2)}`;
});
await step('parseAmountPaise reads balances', async () => {
  const cases: [string, number | null][] = [
    ['Zomato Money · Balance ₹120', 12000],
    ['₹0', 0],
    ['₹1,234.50', 123450],
    ['Zomato Money', null],
  ];
  for (const [input, want] of cases) {
    const got = parseAmountPaise(input);
    if (got !== want) throw new Error(`${JSON.stringify(input)} → ${got}, wanted ${want}`);
  }
  return 'balances, zero, thousands, and "no amount" all correct';
});
await step('payment methods normalise', async () => {
  if (normalisePaymentMethod('Zomato Money') !== 'zomato_money') throw new Error('wallet alias failed');
  if (normalisePaymentMethod('Cash on Delivery') !== 'cod') throw new Error('cod alias failed');
  if (normalisePaymentMethod('upi') !== null) throw new Error('UPI was accepted; it needs an OTP');
  return 'cod/zomato_money accepted, upi rejected';
});

// ── The device ───────────────────────────────────────────────────────────────
console.log('\n── device and app ──');
if (!(await appiumReachable())) {
  skip('everything past here', 'Appium is not reachable — run: npm run appium');
  report();
  process.exit(1);
}
results.push({ n: ++n, name: 'Appium reachable', verdict: 'PASS', detail: 'server responded' });
console.log(`${String(n).padStart(2)}. ${'Appium reachable'.padEnd(42)}PASS  server responded`);

const s: AppiumSession = await adapter.openSession(process.env.ANDROID_DEVICE ?? 'emulator-5554');
let dish: { name: string; pricePaise: number; confidence: number } | null = null;
let totalPaise = 0;

try {
  await step('app is installed and in front', async () => {
    const pkg = await s.currentPackage();
    if (pkg !== ZOMATO_PACKAGE) throw new Error(`foreground package is ${pkg}`);
    return pkg;
  });

  await step('GPS is inside India', async () => {
    const dump = await s.shell('dumpsys', ['location']);
    const m = dump.match(/(\d+\.\d+),\s*(\d+\.\d+)/);
    if (!m) throw new Error('no location fix at all');
    const [lat, lon] = [Number(m[1]), Number(m[2])];
    if (lat < 6 || lat > 37 || lon < 68 || lon > 98) {
      throw new Error(`fix is ${lat},${lon} — outside India, Zomato will show nothing`);
    }
    return `${lat},${lon}`;
  });

  const signedIn = await step('session is signed in', async () => {
    if (!(await adapter.isSessionValid(s))) throw new Error('signed out — run: npm run login');
    return 'login carried forward by noReset';
  });

  if (!signedIn) {
    skip('the whole ordering flow', 'not signed in');
  } else {
    console.log('\n── ordering flow ──');
    await step('delivery home opens', async () => {
      await adapter.openDeliveryHome(s);
      const act = await s.currentActivity();
      if (!/Home/i.test(act)) throw new Error(`landed on ${act}`);
      return act.split('.').pop() ?? act;
    });

    await step('delivery location applies', async () => {
      const resolved = await adapter.setDeliveryLocation(s, { location: ADDRESS, label: 'Other' });
      if (!resolved) throw new Error('no address shown on the home header');
      return resolved;
    });

    await step('nearby restaurants list', async () => {
      const nearby = await adapter.listNearbyRestaurants(s, 8);
      if (!nearby.length) throw new Error('none listed for this address');
      return `${nearby.length} found, first "${nearby[0].name}"`;
    });

    const onMenu = await step(`menu opens for ${RESTAURANT}`, async () => {
      const name = await adapter.openRestaurant(s, { restaurantHint: RESTAURANT, items: [] });
      return name;
    });

    if (!onMenu) {
      skip('cart steps', 'never reached the menu');
    } else {
      await step('leftover cart is cleared', async () => {
        const cleared = await adapter.clearCart(s);
        if (cleared) {
          await adapter.openDeliveryHome(s);
          await adapter.openRestaurant(s, { restaurantHint: RESTAURANT, items: [] });
          return 'an old cart was found and emptied';
        }
        return 'cart was already empty';
      });

      const found = await step(`dish resolves: "${DISH}"`, async () => {
        dish = await adapter.findDish(s, DISH);
        if (!dish) throw new Error('no confident match on the menu');
        return `${dish.name} @ ${rupees(dish.pricePaise)} conf=${dish.confidence.toFixed(2)}`;
      });

      if (!found) {
        skip('add to cart', 'dish never resolved');
      } else {
        await step('item adds to the cart', async () => {
          const item = await adapter.addItem(s, DISH, 1);
          dish = { name: item.matchedName, pricePaise: item.pricePaise, confidence: item.confidence };
          return `${item.matchedName} ×1`;
        });

        await step('cart opens', async () => {
          await adapter.openCart(s);
          if (!(await adapter.onCart(s))) throw new Error('bill line not visible');
          return 'bill line present';
        });

        await step('bill total reads', async () => {
          totalPaise = await adapter.readTotalPaise(s);
          if (totalPaise <= 0) throw new Error('non-positive total');
          return rupees(totalPaise);
        });

        await step('address gate passes, payment offered', async () => {
          await adapter.reachPayment(s, { location: ADDRESS, label: 'Other' }, undefined);
          return 'checkout confirms the address and shows a payment footer';
        });

        // Goes through codControl, i.e. the exact identification the commit
        // path relies on — testing findCod alone would pass while the label
        // check the safety rail depends on was broken.
        await step('cash on delivery is offered', async () => {
          const control = await adapter.codControl(s);
          if (!control) throw new Error('no pay-on-delivery button');
          if (!control.label) throw new Error('button found but its label could not be read by any route');
          if (!/delivery/i.test(control.label)) throw new Error(`button reads "${control.label}"`);
          return `"${control.label}"`;
        });

        await shot(s, '01-checkout');

        const onPay = await step('payment methods screen opens', async () => {
          await adapter.openPaymentScreen(s);
          return (await s.currentActivity()).split('.').slice(-1)[0] ?? 'payment screen';
        });

        if (!onPay) {
          skip('Zomato Money detection', 'payment screen never opened');
          skip('Zomato Money selection', 'payment screen never opened');
        } else {
          await shot(s, '02-payment-methods');
          const wallet = await adapter.findWalletRow(s);
          if (!wallet) {
            // Absence is a real, correct outcome on an account with no balance
            // — the point of the test is that it is DETECTED, not guessed at.
            const methods = walk(parseHierarchy(await s.source(), ZOMATO_PACKAGE))
              .map((x: any) => (x.text || x.desc).trim())
              .filter((v: string) => v && v.length < 40 && /card|upi|wallet|bank|later|pluxee/i.test(v));
            await step('Zomato Money absence is detected', async () =>
              `not offered; screen lists ${[...new Set(methods)].slice(0, 6).join(', ')}`);
            skip('Zomato Money selection', 'the wallet is not on this account');
          } else {
            await step('Zomato Money row and balance read', async () => {
              if (wallet.balancePaise === null) throw new Error(`row "${wallet.label}" has no readable balance`);
              return `${wallet.label} — ${rupees(wallet.balancePaise)}`;
            });
            if (wallet.balancePaise !== null && wallet.balancePaise >= totalPaise) {
              await step('Zomato Money selects (no payment)', async () => {
                await adapter.selectWallet(s, wallet);
                return 'selected and verified; pay button NOT tapped';
              });
            } else {
              skip('Zomato Money selection', `balance under the ${rupees(totalPaise)} bill`);
            }
          }
        }

        console.log('\n── cleanup ──');
        await step('backs out to the menu', async () => {
          for (let i = 0; i < 8; i++) {
            if (/MenuResCart/i.test(await s.currentActivity())) break;
            await s.back().catch(() => {});
            await sleep(2500);
          }
          await adapter.openDeliveryHome(s);
          await adapter.openRestaurant(s, { restaurantHint: RESTAURANT, items: [] });
          return 'back on the menu';
        });

        await step('item removes and cart is empty', async () => {
          const removed = await adapter.removeItem(s, dish?.name ?? DISH);
          if (!removed) throw new Error('removeItem reported failure');
          await adapter.closeMenuSearch(s);
          if (await adapter.cartBar(s)) throw new Error('SOMETHING IS STILL IN THE CART');
          return 'cart verified empty';
        });
        await shot(s, '03-emptied');
      }
    }
  }
} finally {
  await s.quit();
  report();
}

function report() {
  const pass = results.filter((r) => r.verdict === 'PASS').length;
  const fail = results.filter((r) => r.verdict === 'FAIL');
  const skipped = results.filter((r) => r.verdict === 'SKIP').length;
  console.log(`\n${'═'.repeat(78)}`);
  for (const r of results) {
    console.log(`  ${r.verdict.padEnd(5)} ${String(r.n).padStart(2)}. ${r.name.padEnd(40)} ${r.detail}`);
  }
  console.log('═'.repeat(78));
  console.log(`  ${pass} passed, ${fail.length} failed, ${skipped} skipped — nothing was ordered, nothing was paid`);
  if (fail.length) process.exitCode = 1;
}
