/**
 * Build and price a cart without going through the API — handy when
 * calibrating, since it prints the resolved dish and its confidence.
 *
 *   npm run quote -- "Domino's Pizza" "Tandoori Loaded Veg Taco"
 *   ZOMATO_DEBUG=1 npm run quote -- ...        # trace the navigation
 *
 * Builds a REAL cart on the account (emptying any existing one first), but
 * never places an order.
 */
import { ZomatoAdapter } from '../src/adapters/zomato.js';
import { rupees } from '../src/core/types.js';

const adapter = new ZomatoAdapter();
const s = await adapter.openSession('emulator-5554');

try {
  const cart = await adapter.buildCart(s, {
    restaurantHint: process.argv[2] ?? "Domino's Pizza",
    items: [{ query: process.argv[3] ?? 'Tandoori Loaded Veg Taco', quantity: 1 }],
    maxTotalPaise: 100_000,
    address: { location: process.argv[4] ?? 'Kankarbagh, Patna', label: 'Other' as const },
    payment: 'cod',
  });

  console.log('\n===== CART =====');
  console.log('restaurant:', cart.restaurantName);
  for (const i of cart.items) {
    console.log(`  ${i.matchedName}  x${i.quantity}  ${rupees(i.pricePaise)}  (query="${i.query}" conf=${i.confidence.toFixed(2)})`);
  }
  console.log('subtotal:', rupees(cart.subtotalPaise));
  console.log('fees:    ', rupees(cart.feesPaise));
  console.log('TOTAL:   ', rupees(cart.totalPaise));
} catch (err) {
  console.log(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await s.quit();
}
