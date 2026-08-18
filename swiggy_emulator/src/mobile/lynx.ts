/**
 * Driving Swiggy's Lynx screens.
 *
 * Swiggy's app is Lynx (ByteDance's cross-platform renderer) almost everywhere
 * now — home, search, cart and the Swiggy Money page all run inside
 * `.swiggylynx.ui.LynxActivity` or `.activities.ViewCartLynxActivity`. An
 * earlier attempt at this project concluded Lynx "exposes no accessibility tree
 * at all — a full hierarchy dump is 5KB with zero text nodes" and abandoned the
 * app for the website on that basis.
 *
 * That conclusion was wrong, and this file is why the app route is back.
 * Measured live on 2026-08-17, same device, same build:
 *
 *   cart, dumped 9s after launch     5.9KB   11 nodes    0 with text
 *   cart, polled until it settled   15.9KB   26 nodes    6 with text  (39 seen while polling)
 *   home, promo dismissed           51.0KB   81 nodes   19 with text
 *   Swiggy Money page               29.8KB   48 nodes   20 with text
 *
 * So a Lynx screen is not opaque — it is EMPTY UNTIL IT HAS LOADED, and it
 * loads well after the activity is resumed. A single dump taken on a fixed
 * timer catches the empty state and reads as "nothing here". Everything in this
 * file exists to stop that mistake being made again.
 */
import { sleep, type AppiumSession } from './appium.js';
import { parseHierarchy, walk, type UiNode } from './hierarchy.js';

export const SWIGGY_PACKAGE = 'in.swiggy.android';

/** How many nodes on screen carry any text or content-desc. */
export function textNodeCount(root: UiNode): number {
  return walk(root).filter((n) => (n.text || n.desc).trim().length > 0).length;
}

/**
 * Wait until a Lynx screen has actually rendered its accessibility tree, and
 * return the tree.
 *
 * `minText` is the bar for "this is populated". Five is deliberately low: a
 * nearly-empty cart still shows a title, a bill line and a button, and setting
 * the bar high would spin for 40s on a legitimately sparse screen.
 */
export async function waitForLynxTree(
  s: AppiumSession,
  timeoutMs = 40_000,
  minText = 5,
): Promise<UiNode> {
  const deadline = Date.now() + timeoutMs;
  let last = parseHierarchy(await s.source(), SWIGGY_PACKAGE);
  for (;;) {
    const count = textNodeCount(last);
    if (count >= minText || Date.now() >= deadline) return last;
    await sleep(2000);
    last = parseHierarchy(await s.source(), SWIGGY_PACKAGE);
  }
}

/**
 * Text that means "this overlay is in the way", paired with how to leave it.
 *
 * Swiggy stacks these: a cold start puts up a full-screen promo, and opening a
 * cart can put a Swiggy One upsell over it. While one is up, EVERY dump is of
 * the overlay — which is how a probe of this app produced three byte-identical
 * dumps of an advert and concluded the cart was unreadable.
 */
const OVERLAY_EXITS: { when: RegExp; tap: RegExp }[] = [
  // The Swiggy One subscription upsell. Its accept button is labelled
  // "Add to cart" — see DANGEROUS_LABELS below for why that matters.
  { when: /join swiggy one|unlimited free deliveries/i, tap: /^skip for now$/i },
  // Cold-start promo sheets.
  { when: /free delivery|order now|foodieverse/i, tap: /^(close|dismiss|skip|no thanks|maybe later|✕|x)$/i },
  // The exit-confirmation a stray BACK press summons.
  { when: /hold on/i, tap: /^(no|stay|cancel|continue shopping)$/i },
  // "Clear cart?" — Swiggy raises this when the delivery address changes with
  // items still in the cart. YES is the answer that matches what this tool
  // does anyway: it empties the cart on every run, because a cart left by an
  // abandoned run would be ordered and PAID FOR alongside the new request.
  // Answering NO would abandon the address change instead and deliver to
  // whatever address was already selected, which is the worse mistake. Left
  // unanswered it is worse still: the modal owns the screen, so every dump
  // afterwards is of the dialog — three runs reported "could not find the
  // address bar on the Swiggy home screen" while this was up (2026-08-18).
  { when: /clear cart\?/i, tap: /^yes$/i },
];

/**
 * Buttons that must never be tapped by a generic "find the ADD control" search.
 *
 * The Swiggy One modal's accept button reads **"Add to cart"** — identical
 * wording to a dish's add control. A bot hunting for that text on the wrong
 * screen buys a ₹1-for-3-months subscription that then auto-renews at full
 * price. Any add-to-cart search must run scoped to a dish card, and must reject
 * a match whose own screen matches one of these.
 */
export const SUBSCRIPTION_TRAP = /join swiggy one|swiggy one at just|unlimited free deliveries/i;

/**
 * Clear whatever overlay is covering the screen, and say whether the screen
 * underneath is now usable.
 *
 * Never uses BACK on the home screen: that raises Swiggy's "Hold On!" exit
 * dialog, which is another overlay and leaves the app one press from closing.
 */
export async function dismissOverlays(s: AppiumSession, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    const root = await waitForLynxTree(s, 12_000, 3);
    const nodes = walk(root);
    const screen = nodes.map((n) => (n.text || n.desc).trim()).join(' | ');

    const exit = OVERLAY_EXITS.find((o) => o.when.test(screen));
    if (!exit) return;

    const button = nodes.find((n) => exit.tap.test((n.text || n.desc).trim()) && !!n.bounds);
    if (button?.bounds) {
      const { x, y, x2, y2 } = button.bounds;
      await s.tap((x + x2) / 2, (y + y2) / 2);
      await sleep(2500);
      continue;
    }

    // No labelled way out. A close affordance is usually an unlabelled control
    // in the top-right or bottom-centre of the sheet; the accessibility id is
    // the only reliable handle, so try that before giving up.
    const closer = nodes.find((n) => /close|cross|dismiss/i.test(n.desc) && !!n.bounds);
    if (closer?.bounds) {
      const { x, y, x2, y2 } = closer.bounds;
      await s.tap((x + x2) / 2, (y + y2) / 2);
      await sleep(2500);
      continue;
    }
    return; // an overlay we do not know how to leave — caller decides
  }
}
