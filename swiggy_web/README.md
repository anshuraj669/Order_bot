# orderBot

Places food orders on **Swiggy web** on behalf of a linked user, over HTTP.

Log in once with a phone + OTP; after that, one API call — address, restaurant,
dishes, budget — makes the bot drive swiggy.com and place the order cash on
delivery.

> The Android-app / emulator route (Appium, frida, mitmproxy capture) has been
> removed. Swiggy's app enforces device attestation at login, so it could never
> sign in from an emulator. The website has no such wall.

## Quick start

Needs **Node 20+** (Playwright dropped 18); `.nvmrc` pins **22**.

```bash
nvm use
npm install
npx playwright install chromium
cp .env.example .env

npm run login     # 1. one-time: type your phone, then the OTP from the SMS
npm run api       # 2. serves the ordering API on :3003
```

`npm run login` opens a real browser window, types the number you give it into
Swiggy, waits for the SMS, types the OTP, and saves the logged-in browser state
to `.calibration/swiggy-auth.json`. That file **is a live login to the account** —
it is gitignored; `npm run login -- --logout` deletes it.

If Swiggy's login form gives the automation trouble, `npx tsx
tools/link-swiggy.ts` opens the same browser and just *waits* (8 minutes) while
you sign in by hand; the phone and OTP go straight into Swiggy's page and are
never read by this process. It writes the same session file.

## Placing an order

```bash
curl -X POST http://localhost:3003/orders \
  -H 'content-type: application/json' \
  -d '{
    "address": {
      "locality": "Kankarbagh, Patna",
      "flat":     "Flat 3B, Sun Apartments",
      "landmark": "near Malahi Pakri",
      "label":    "Home"
    },
    "restaurant": "Domino'\''s Pizza",
    "items":      [{ "name": "Sourdough Garlic Bread", "quantity": 1 }],
    "maxTotal":   500,
    "payment":    "cod",
    "confirm":    true
  }'
```

### Ordering for someone else

Add a `recipient` and the order goes out under **their** name and number
instead of the account owner's — the restaurant and rider get their contact,
and the rider calls them, not you. Your linked account still pays.

```jsonc
    "recipient": { "name": "Anita Kumari", "phone": "9876543210" },
```

**This one request drives two clients**, and it has to:

* **Swiggy's website has no receiver control at all.** Its save-address form is
  map, Door/Flat, Area, Landmark, label — nothing else (checked on the form and
  in the account address book, 2026-08-06).
* **The Android app does.** `AddressFormActivityV2` opens with a *Receiver
  Details* section: untick "Use my account details" and you get *Receiver
  name* and *Receiver's number*.
* **The app cannot place the order.** Its cart is a Lynx WebView with no
  accessibility tree and no devtools socket, so the bill, the payment choice
  and the place-order button are invisible to automation.

The address book is server-side, so the two clients share it. `POST /orders`
therefore runs the app step first (`writeRecipientAddress` →
`SwiggyAppAdapter.saveRecipientAddress`), which writes an address carrying the
recipient's contact and leaves it active; the website then finds it on checkout
as a `DELIVER HERE` card and places the order against it. An address already
saved for that person **in that locality** is reused rather than duplicated —
the locality half matters, because web checkout only offers addresses near the
delivery pin.

So an order with a `recipient` needs **the emulator and Appium running**
alongside the web API. Orders without one are pure web, as before.

Every field is read back after it is typed, and the confirm dialog is checked
to name the recipient before it is accepted. If any of that fails the order
stops with `recipient_unsupported` rather than going out under the account
owner's name — and the same check runs again on checkout immediately before
paying, so nothing has been ordered when it fires.

See `.calibration/app-address-facts.json` for the calibrated ids.

What the bot then does, in order:

1. restores the saved login,
1b. with a `recipient`, drives the **Android app** to save (or reuse) an
   address in `address.locality` carrying their name and number, and leaves it
   as the active delivery address,
2. sets the delivery pin to `address.locality` — this decides which restaurants
   even exist,
3. **empties the cart**, so leftovers from an abandoned run aren't paid for,
4. searches for `restaurant`, opens it, and finds each dish **through the
   restaurant's own in-menu search** — the menu is virtualised and
   accordion-collapsed, so on a 237-dish page only the ~20 "Recommended" rows
   are laid out and anything else has no clickable ADD until it is searched
   for — then adds it (confirming the customise modal when one opens),
5. on checkout, selects a saved address matching `address.flat`, or fills
   Swiggy's save-address form (Door/Flat, Area, Landmark, Home/Work/Other) and
   saves it — with the recipient's contact on it when one was given,
6. selects **Cash on Delivery**, re-checks the live `TO PAY` against the cap,
   and places the order.

### Request fields

| Field | Required | Notes |
| --- | --- | --- |
| `address.locality` | yes | What Swiggy geocodes, e.g. `"Kankarbagh, Patna"` |
| `address.flat` | yes | Door / Flat No. Swiggy won't save an address without it |
| `address.area`, `address.landmark` | no | `area` is prefilled from the pin unless given |
| `address.label` | no | `Home` (default) \| `Work` \| `Other` (+ `customLabel`) |
| `restaurant` | no | Alias `restaurantHint`. Falls back to searching by the first dish name |
| `items` | yes | `["Garlic Bread"]` or `[{"name": …, "quantity": 2}]`; `query` is an alias for `name`, quantity 1–10 |
| `items[].notes` | no | Accepted and echoed, but **not applied** — the adapter confirms the customise modal with no selections |
| `maxTotal` | yes | Rupees. Hard ceiling (`maxTotalPaise` also accepted) |
| `payment` | no | `cod` (default) \| `wallet` (= Swiggy Money) |
| `recipient` | no | `{ name, phone }` — order for someone else; their contact goes on the delivery |
| `confirm` | no | **false by default** — prices the cart and stops |

A dry run answers **200** with `status: "quoted"`; a real order answers **201**
with `status: "placed"` and `platformOrderId`. Both carry the same `cart` view —
matched dish names with confidences, subtotal, fees, `total`, `cap`,
`overBudget`.

### Endpoints

| | |
| --- | --- |
| `GET /health` | liveness; no browser started, and the only route exempt from `x-api-key` |
| `GET /session` | is the saved login still valid? Reports `canOrder` and what's `blockedBy` |
| `POST /session/login/start` | `{ phone }` → sends an OTP (login without the CLI) |
| `POST /session/login/verify` | `{ otp }` → saves the session. Within 5 min of `start` |
| `DELETE /session` | forget the saved login |
| `POST /orders` | place an order |
| `GET /orders` | last 50 lines of `.data/orders.jsonl`, newest first |

The OTP challenge spans two requests but one browser context, held in memory —
so **this API must run as a single process**; don't put it behind a cluster.

### When it refuses

Failures are typed, and the code says whose problem it is.

| Status | `error` | Means |
| --- | --- | --- |
| 401 | `unauthorized` | `ORDER_API_KEY` is set and `x-api-key` didn't match |
| 409 | `no_saved_session` | nothing at `SWIGGY_SESSION_FILE` — run `npm run login` |
| 409 | `session_expired` | Swiggy signed the account out; log in again |
| 409 | `no_delivery_address` | checkout wouldn't take the address; add one on the account by hand |
| 409 | `over_budget` | live total exceeds `maxTotal`. Nothing was paid; the cart is in the body |
| 403 | `pay_disabled` | `confirm: true` but the server lacks `ORDER_API_ALLOW_PAY=true` |
| 422 | `item_unresolvable` | best menu match scored under 0.6. `query` names the dish that failed |
| 422 | `recipient_unsupported` | the "order for someone else" details couldn't be set. **Nothing was ordered** |
| 502 | `build_cart_failed` / `otp_failed` | the site did something unexpected — the message is the raw cause |
| 410 | `no_pending_login` | verifying an OTP with no live challenge (or past the 5-minute TTL) |

Every `/orders` call appends to the order log, including failures — so a run
that dies *after* `placeOrder` started still leaves a `failed` record to
reconcile against the account.

## Configuration

`.env`, copied from `.env.example`. Only these matter for `npm run api`:

| | |
| --- | --- |
| `ORDER_API_ALLOW_PAY` | `false` by default. Half of the double lock on spending |
| `ORDER_API_KEY` | requires an `x-api-key` header when set |
| `ORDER_API_PORT` | default `3003` |
| `SWIGGY_SESSION_FILE` | default `.calibration/swiggy-auth.json`; a live credential |
| `ORDER_LOG_FILE` | default `.data/orders.jsonl` |
| `HEADLESS` | leave false — see the WAF note below |
| `DASHBOARD_ORIGIN` | CORS origin; defaults to reflecting any origin |

The rest of `.env.example` (`DATABASE_URL`, `REDIS_URL`, `VAULT_KEY`, `PORT`,
`WORKER_CONCURRENCY`) belongs to the multi-user server described further down.

## Safety properties worth keeping

Money moves in exactly one place, `placeOrder`. Everything before it is
idempotent and safe to retry.

- **Two independent locks on spending.** The request must set `"confirm": true`
  *and* the server must run with `ORDER_API_ALLOW_PAY=true`. Without both, the
  API returns a priced cart and pays nothing.
- **`maxTotal` is checked twice** — after the cart is built, and again on the
  payment screen against the live `TO PAY`. Offers apply at bill level, so
  summing item prices does *not* reproduce the charge (observed: items ₹219 →
  TO PAY ₹171). The bill figure is the authoritative one.
- **Menu matching below 0.6 confidence fails the order** rather than guessing.
  The response reports what each query actually matched, and with what
  confidence.
- **One order at a time.** Every route that drives the site takes a process-wide
  lock; two contexts on one account risk double-ordering and fraud flags.
- **`ORDER_API_KEY`** requires an `x-api-key` header. Set it if the port is
  reachable by anything but you — this API spends real money.

## Site facts the adapter depends on

Calibrated against the live site; these are the things that break on a redesign.

- **AWS WAF Bot Control.** Swiggy returns `x-amzn-waf-action: challenge`. A
  headless browser gets a flat **403**; headed Chromium solves the JS challenge
  in ~5s. So the API runs **headed** — on a server use `xvfb-run`, not
  `HEADLESS=true`.
- **Location gate.** Nothing renders until a delivery location is set, and the
  autocomplete only reacts to real keystrokes — `fill()` does nothing.
- **Dish names are `<h3>`** as of the 2026 menu redesign (they were `<h4>`;
  both are matched).
- **Prices.** Discounted dishes render the struck-through original *first*, so
  DOM order is misleading — the payable price is picked by computed style. The
  logged-in menu renders `₹` as a *glyph*, exposing the amount only in the
  accessibility label (`"Costs: 199 rupees"`), which is the common path now.
- **Customisation is the norm.** Over half of dishes open a modal on ADD,
  confirmed with "Add Item to cart". Each dish also carries a second,
  unclickable ADD under the image, and a transparent card overlay reports every
  ADD as intercepted — so the adapter hit-tests, then falls back to a forced
  click rather than failing.
- **Checkout has no `data-testid` anywhere**; every selector there anchors on
  visible text. The exception is the save-address form, which has real ids:
  `#building`, `#area`, `#landmark`, `#annotation`.
- Class names are hashed styled-components (`sc-gLopFJ`) that churn every
  deploy. Only ids, `data-testid`, element type and visible text are safe
  anchors — the cart's quantity stepper is found by *shape* for this reason.

### Still unverified

`payButton`, `codOption`, `walletOption`, `placeOrderButton` and
`orderConfirmation` only render once a delivery address is selected, and
`orderConfirmation` can't be calibrated without actually placing an order.

## The other server (`src/api`)

`src/api/server.ts` + `src/worker/` are the multi-user design: Postgres for
users and orders, per-user AES-256-GCM-vaulted sessions, BullMQ for queueing,
an append-only audit log, and a Next.js dashboard. It drives the same Swiggy
web adapter. It needs `docker compose up -d` and `npm run db:push` first, and
its auth is a placeholder (`x-user-id` header, `/dev/users` mints a user) — do
not expose it beyond localhost.

For the single-account "log in once, order by API" use case, `npm run api` is
all you need.

## Things you are taking on

- **ToS.** Automated ordering violates Swiggy's terms. The realistic
  consequence is suspension of the linked account.
- **DPDP Act.** The saved session is personal data and effectively grants
  account access. Consent at link time, deletion on request, breach
  notification.
- **Autonomous spending.** A COD order nobody wanted still costs the user money
  and the restaurant food. The budget cap, the confidence floor and the
  double-lock on `confirm` exist for that reason — don't loosen them to make a
  demo smoother.

## Known issues

Current as of 2026-08-07. Both are live-diagnosed, not guesses.

| What | State |
| --- | --- |
| `readTotalPaise()` misread the bill | **Fixed, not yet re-verified end to end.** It anchored on the "TO PAY" label and took the first numeric leaf under the label's *grandparent*, which swept in the cart rows above the bill and returned the line-item **quantity** — a ₹230 bill read as ₹1.00. It now takes the amount from the label's own sibling. `assertPlausibleTotal()` additionally refuses any total under 25% of the item sum, because `maxTotal` is enforced against this figure and a too-low read would sail through the cap |
| App step fails at "no save button" | **Open, and a regression** — this path completed successfully earlier on 2026-08-07. Several attempts to fix keyboard handling around it did not isolate the cause. The form is valid and filled at the point of failure, the IME is up, and the hierarchy simply ends above where the button belongs. Bisecting `src/adapters/swiggy-app.ts` against the last known-good state is the cheapest next step |

Until a quote completes cleanly again, **do not run with `confirm: true`**.
