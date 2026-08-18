# orderBot — Zomato

Places Zomato orders by driving the **Android app** on an emulator through
Appium, exposed as an HTTP API.

Sibling of `../swiggy`, which drives Swiggy's *website*. The split is
deliberate: Zomato has no usable web ordering path — the site funnels you into
the app, and Zomato's MCP manifest explicitly forbids third-party ordering
integrations. The app is what's left.

## Status

**Working and verified on-device** (Zomato 19.7.6.1, Pixel_9a emulator):

- **Login works from an emulator.** Zomato's OTP endpoint accepts it — unlike
  Swiggy's app, which refuses emulators outright via device attestation and is
  why that route was abandoned. Login is a one-time step; `noReset` keeps it.
- **Ordering up to the cart is calibrated and repeatable**: delivery home →
  search → restaurant → in-menu dish search → add → cart → live bill total.
  A quote takes about two minutes.
- **The payment screen is reached and read.** `npm run selftest` walked all 24
  steps on 2026-08-18 — **23 passed, 0 failed, 1 skipped** — ending on
  `PaymentsOptionsActivityV5`, then removing the item and verifying the cart
  empty. The one skip is Zomato Money *selection*, which needs an account that
  holds a balance; this one does not, and the bot correctly reports that rather
  than guessing.

**Checkout is calibrated too, as of the address work.** Zomato will not show
any payment method — cash included — until an address is *saved on the
account*; there is no "deliver here without saving" path. The bot now fills
that form itself (map pin from the location already set, the required
"Address details*" field, a Home/Work/Other label) and saves it. With an
address present, the cart screen grows a payment footer:

```
To pay:            ₹197.72          #text_1 / #text_2
Pay on delivery    Cash or UPI      #button_section1_text_1 / _text_2   ← COD
Pay now                             #button_section2_text_1
```

**The only thing never executed is the final tap.** `placeOrder` locates that
"Pay on delivery" button, identifies it by its label, re-checks the live total
against the cap, and taps it — but no run has ever done so, because that
commits a real order. The confirmation screen it waits for afterwards is
therefore still a guess.

Both payment methods start from this footer: COD taps the left button,
`zomato_money` goes through "Pay now" into the methods list.

### Paying with Zomato Money

`"payment": "zomato_money"` pays from Zomato's own prepaid wallet instead of
leaving cash owed at the door. It is the only *prepaid* method a bot can
finish alone: the balance already sits with Zomato, so spending it needs no
bank round-trip, no CVV and no 3DS OTP — which is exactly what rules out
cards, netbanking and UPI (see RBI's additional-factor mandate below).

What the bot does, in order:

1. prices the cart from its own footer and checks the cap **before** leaving
   the cart screen, where the address is still verifiable;
2. opens the methods list via "Pay now" — refusing to tap that slot if it
   reads "Pay on delivery", since on some builds that is the cash commit;
3. finds the **Zomato Money** row and reads the balance *out of that row's own
   card subtree*, never the first ₹ on screen (the list is full of other
   amounts: the bill header, "₹50 cashback" strips, other methods' offers);
4. refuses unless the balance covers the **whole** bill — a partial wallet
   payment leaves a remainder that needs an OTP nobody is here to type;
5. selects the wallet and **proves** it is selected (a checked toggle, a
   selected row, or a pay button that names the wallet). The pay button charges
   whatever is selected, and the default is usually a saved card;
6. re-checks the cap against the figure on the pay button — a wallet promo can
   move it between screens — then taps once.

Any of 2–5 failing raises `payment_unavailable` **before** anything is
committed. It never falls back to cash: someone who asked to spend wallet
balance has not agreed to owe a rider money at their door.

The response distinguishes the two: a wallet order comes back `"paid": true`
with the balance before and after, a COD order `"paid": false`, because the
cash has not moved yet.

```bash
curl -sX POST localhost:3004/orders -H 'content-type: application/json' -d '{
  "address":    { "location": "Kankarbagh, Patna" },
  "restaurant": "Domino'\''s Pizza",
  "items":      ["Garlic Breadsticks"],
  "maxTotal":   400,
  "payment":    "zomato_money",
  "confirm":    true
}'
```

```json
{ "status": "placed", "paid": true,
  "payment": "zomato_money", "paymentLabel": "Zomato Money",
  "platformOrderId": "…", "total": "₹197.72",
  "wallet": { "balanceBefore": "₹500.00", "balanceAfter": "₹302.28" } }
```

Not enough in the wallet, and nothing happens:

```json
{ "error": "payment_unavailable", "walletBalance": "₹120.00",
  "message": "Cannot pay with Zomato Money: balance ₹120.00 does not cover the bill ₹197.72 — top the wallet up in the app, or order with \"payment\": \"cod\"" }
```

**What the payment screen actually is** (verified live 2026-08-15, no order
placed): "Pay now" opens
`payments.zomato.paymentkit.paymentspagev5.ui.PaymentsOptionsActivityV5`,
titled "Bill total: ₹198.12" (`#page_title`). It took roughly 10s to load,
which is why `openPaymentScreen` polls to 30s rather than waiting a fixed 8 —
the fixed wait read a still-loading screen as "no payment screen" on a
perfectly good tap.

On the test account it lists: add credit/debit cards, Add Pluxee, "Pay by any
UPI app" (*UPI apps not installed/setup*), **Wallets** — Amazon Pay Balance and
Mobikwik, both unlinked — Netbanking, and Pay Later. **No Zomato Money row.**
Zomato shows the wallet only when the account holds a balance, so
`"payment": "zomato_money"` on a zero-balance account fails with
`payment_unavailable` and orders nothing, which is the intended behaviour.
Load the wallet (gift card or a refund) and the row appears; that is the state
the row-and-balance selectors still need a live pass against.

**The wallet selectors are UNCALIBRATED.** Nothing past the cart footer carries
a resource-id on 19.7.6.1, so the row is matched on the wallet's name ("Zomato
Money", or "Zomato Credits" on older builds) and read from the surrounding
card, the same way the address screens are handled. `npm run rehearse` now
opens the methods list and prints what it finds there — read-only, nothing
selected, nothing paid — which is the way to check this against a live account
before trusting it with an order.

### One saved address, many users

The account holds a *single* saved address that each order overwrites, and
**Zomato delivers to that saved address, not to the map pin.** So ordering for
a different area is not just a matter of moving the pin — the saved entry has
to be repointed, or the food arrives at the previous order's door.

The bot does that in place. When checkout does not visibly show the requested
location, it drives: cart → "Delivery at X" → *Select an address* → the "…"
overflow → **Edit Address** → search the new area → rewrite the details →
Save. One slot, rewritten per order, no accumulating address book.

Two safety rails around it:

- `assertDeliveringTo()` refuses to place the order unless checkout visibly
  mentions the requested location. A wrong delivery is worse than a failed one,
  so an unverifiable address is a hard stop, never a guess.
- The repoint is observable in the bill: moving Mithapur → Kankarbagh took the
  same cart from *25–30 mins / ₹197.72* to *35–40 mins / ₹222.72*. If the fee
  and ETA do not move when the area does, the address did not really change.

**Ordering for someone else.** The delivery *contact* no longer has to be the
account owner: pass a `recipient` and the bot uses Zomato's own "order for
someone else" control on the address sheet, so that name and number are what
the restaurant and the rider get. See below. The *account* is still one
account — payment, order history and the single address slot are all shared,
so genuinely many users still wants one account per user, as the Swiggy side is
designed.

## Starting the bot

Four things have to be up, in this order, before anything can be ordered: the
**emulator**, a **GPS fix**, the **Appium server**, and then whatever you are
running — the API, a quote, or the selftest. Each step below has a check, so a
failure surfaces where it happens rather than three steps later as a confusing
selector error.

### Every time

```bash
cd zomato_emulator

# 0. Node 20+ for everything. The system node here is v18, and Appium 3 will
#    not start on it (ERR_REQUIRE_ESM from package-directory).
export PATH="$HOME/.nvm/versions/node/v22.22.3/bin:$PATH"   # or: nvm use 22
node -v                                    # must print v20+ / v22+

# 1. Boot the AVD. Headless by default; SHOW=1 opens a window you can watch.
npm run emulator                           # SHOW=1 npm run emulator
adb devices                                # → emulator-5554  device

# 2. Give it a GPS fix inside India. REQUIRED AFTER EVERY BOOT — the AVD starts
#    with -no-snapshot, so it comes up with no location and Zomato renders an
#    empty home screen. Longitude first, then latitude; this is Patna.
adb emu geo fix 85.1376 25.5941
adb shell dumpsys location | grep -m1 "last location"      # → 25.5941,85.1376

# 3. Appium, in its own terminal — it must stay running.
npm run appium
curl -s localhost:4723/wd/hub/status       # → {"value":{"ready":true,…}}

# 4. Anything that drives the app (a fourth terminal):
npm run api                                # the ordering API on :3004
npm run selftest                           # 24-step health check, orders nothing
npm run quote -- "Domino's Pizza" "Garlic Breadsticks"     # price a cart
npm run rehearse                           # narrated dry run with screenshots
```

Confirm the whole stack in one call — this touches the device, so it is a real
end-to-end answer, not just a liveness ping:

```bash
curl -s localhost:3004/session | jq
# { "device": "emulator-5554", "loggedIn": true,
#   "canOrder": false, "payEnabled": false,
#   "blockedBy": "pay_disabled — start the server with ORDER_API_ALLOW_PAY=true" }
```

`canOrder: false` is the normal, safe state. The API prices carts and refuses
to spend; see **Letting it actually order** below.

### First time only

```bash
npm install
cp .env.example .env          # every value in it is already the default
npm run install-app -- ~/Downloads/zomato.apkm     # sideload the app
npm run login                                      # phone + OTP, once
```

`.env` holds no Zomato credentials — there is nowhere for them to go. The only
secret it can carry is `ORDER_API_KEY`, which guards this API, not the account.
The env vars worth knowing: `ANDROID_DEVICE`, `APPIUM_URL`, `ORDER_API_PORT`,
`ORDER_API_KEY`, `ORDER_API_ALLOW_PAY`, `ORDER_LOG_FILE`, `ZOMATO_DEBUG=1` for
step tracing.

The login is not stored on this machine — it lives in the app's own data on the
device and is carried forward by Appium's `noReset`, so it survives reboots of
both the emulator and this machine. Wiping the AVD or
`adb shell pm clear com.application.zomato` is the logout.

### Letting it actually order

Two independent locks, and **both** must be off before money can move:

```bash
ORDER_API_ALLOW_PAY=true npm run api       # lock 1: the server
# lock 2: the request itself must carry "confirm": true
```

Without both, `POST /orders` returns a fully priced cart and orders nothing.
Leave `ORDER_API_ALLOW_PAY` unset for development.

### Shutting down

```bash
adb emu kill                               # stop the emulator
# Ctrl-C the Appium and API terminals
```

### When it will not start

| Symptom | Cause and fix |
| --- | --- |
| `ERR_REQUIRE_ESM` from `package-directory` on `npm run appium` | Node 18. Use Node 20+ (step 0) |
| Home screen empty, `/restaurants` returns none | No GPS fix — re-run step 2. It is lost on every emulator boot |
| `appium_down` (503) from the API | Appium is not running, or is on a different port than `APPIUM_URL` |
| `app_not_installed` (409) | `npm run install-app -- <path-to.apk>` |
| `not_signed_in` (409) | `npm run login` |
| `instrumentation process is not running` mid-run | AVD RAM below 4GB; `scripts/start-emulator.sh` raises it, so reboot the AVD |
| Session starts on the launcher, not Zomato | Zomato hands over to Play Services on launch; `ensureForeground()` retries, but a stuck Play prompt may need dismissing by hand once |

### Requirements

**Node 20+**, the Android SDK, and Appium with the uiautomator2 driver — all
present on this machine (`~/Android/Sdk`, Appium 3.2.0, uiautomator2 6.8.2).

You must supply the APK yourself — this network can't reach apkpure/apkcombo,
and apkmirror is behind Cloudflare. Downloading it by hand in a real browser is
what worked for the Swiggy APK. The installer handles split bundles
(`.apkm`/`.xapk`/`.apks`).

The AVD defaults to **`Pixel_9a`** — a non-rooted Play Store image. Appium
needs no root, and root is a prime suspect for attestation failures, so don't
switch to `Pixel_Rooted` without a reason.

## Using it

The address comes with the request. The bot types it into Zomato's own
location picker, which is what decides both the restaurant list and where the
food goes — nothing is preconfigured on the account.

**1. What delivers to this address?**

```bash
curl -X POST http://localhost:3004/restaurants \
  -H 'content-type: application/json' \
  -d '{ "address": { "location": "Kankarbagh, Patna" }, "limit": 8 }'
```

```json
{ "address": "Kankarbagh Nagar Nigam, Kankarbagh Colony, ... Patna, Bihar",
  "count": 8,
  "restaurants": [
    { "name": "Domino's Pizza", "rating": "4.4", "eta": "25-30 mins",
      "offer": "55% OFF select items" },
    { "name": "Subway", "rating": "4.3", "eta": "15-20 mins",
      "offer": "Items at Rs.119" } ] }
```

**2. Order from one of them, cash on delivery.**

```bash
curl -X POST http://localhost:3004/orders \
  -H 'content-type: application/json' \
  -d '{
    "address":    { "location": "Kankarbagh, Patna" },
    "restaurant": "Dominos Pizza",
    "items":      [{ "name": "Tandoori Loaded Veg Taco", "quantity": 1 }],
    "maxTotal":   500,
    "confirm":    true
  }'
```

**Ordering for someone else.** Add a `recipient` and the order goes out under
**their** name and number rather than the account owner's — the rider calls
them, not you. The linked account still pays.

```jsonc
    "recipient": { "name": "Anita Kumari", "phone": "9876543210" },
```

There is no "order for someone else" toggle on Zomato: **every address simply
has a contact**, which the saved-address card prints ("Anshu Kale / Phone
number: +91-…"), and the order is delivered to whoever is on the address it was
placed against. The add-address screen exposes it under *Receiver details for
this address* — a summary row that expands into **Receiver's Name** and
**Receiver's Phone**, both **pre-filled with the account holder's own details**.
That pre-fill is the trap: leave it and the food arrives under your name however
carefully the address was set.

So the recipient is applied **first**, before anything is searched
(`setRecipientAddress`, at the top of `buildCart`): the active address decides
which restaurants exist, what delivery costs, and whose phone the rider calls.
Setting it afterwards would mean pricing a cart against one address and
delivering to another. An address already saved for that person is reused
rather than duplicated.

Both fields are read back after typing, and Zomato's "Confirm your address"
sheet — which restates the contact — is checked to name the recipient before it
is accepted. Any failure stops the order with **422 `recipient_unsupported`**
rather than delivering under the wrong contact. See
`.calibration/app-receiver-facts.json` for the calibrated selectors.

Without `"confirm": true` it builds and prices the real cart, then stops:

```json
{ "status": "quoted", "paid": false,
  "cart": { "restaurant": "Domino's Pizza",
            "items": [{ "query": "Tandoori Loaded Veg Taco",
                        "matched": "Tandoori Loaded Veg Taco",
                        "confidence": 1, "quantity": 1, "price": "Rs.175.00" }],
            "subtotal": "Rs.175.00", "fees": "Rs.22.72",
            "total": "Rs.197.72", "cap": "Rs.500.00", "overBudget": false } }
```

A quote takes roughly two minutes — it is driving a real app on a real screen.

| Field | Required | Notes |
| --- | --- | --- |
| `address.location` | yes | Free text for Zomato's picker: a locality, area or landmark |
| `restaurant` | no | Falls back to searching by the first dish name |
| `items` | yes | `["Paneer Biryani"]` or `[{"name": ..., "quantity": 2}]` |
| `maxTotal` | yes | Rupees. Hard ceiling (`maxTotalPaise` also accepted) |
| `recipient` | no | `{ name, phone }` — order for someone else; their contact goes on the delivery |
| `payment` | no | `"cod"` (default) or `"zomato_money"` — the prepaid wallet, debited immediately |
| `confirm` | no | **false by default** - prices the cart and stops |

### Dry run the whole thing

```bash
npm run rehearse -- "Domino's Pizza" "Tandoori Loaded Veg Taco"
```

Walks every step a real order takes — address, nearby restaurants, menu, add
to cart, the bill, on to the checkout screen — then stops, removes the item
and **verifies the cart is empty**. Screenshots of each step land in
`.calibration/rehearsal-*.png`. It contains no code that could tap place-order,
and it reports honestly if the cart could not be emptied.

### Test every step at once

```bash
npm run selftest
npm run selftest -- "Domino's Pizza" "Garlic Breadsticks" "Mithapur, Patna"
```

Same flow as `rehearse`, different question. Rehearse narrates one happy path
and stops at the first failure — right when you are watching it. The selftest
keeps going, gives each step a PASS/FAIL/SKIP and prints a table, which is what
you want after a refactor. A step whose precondition failed is **SKIP, not
PASS**: a green run that quietly skipped half the flow is worse than a red one.
It builds a real cart, empties it, and contains no path that can place an order
(selecting the wallet, which charges nothing, is as far as it goes).

Last full run (2026-08-18): **23 passed, 0 failed, 1 skipped** — the skip being
Zomato Money selection, which needs an account with a balance. That run also
verified every fix ported from the Swiggy adapter (see below), including the
first end-to-end pass through checkout: cart → bill ₹194.97 → address gate →
"Pay on delivery" → `PaymentsOptionsActivityV5`.

### Endpoints

| | |
| --- | --- |
| `GET /health` | liveness; does not touch the device |
| `GET /session` | is the app on the device still signed in? |
| `POST /restaurants` | `{ address }` -> what delivers there |
| `POST /orders` | place an order |
| `GET /orders` | what this API has ordered |

## Calibrating the selectors

```bash
npm run calibrate            # dump whatever screen is showing
npm run calibrate -- --watch # re-dump every 5s while you tap around
```

It prints every element carrying text, a resource-id or a content-desc, and
saves the XML + a screenshot to `.calibration/`. Drive the app by hand, dump
each screen (login → home → menu → cart → payment), and replace the strings in
the adapter's `SEL` block with what the app actually renders. It never taps
anything and never orders.

Two things learned from the Swiggy app that shape this code:

- **Jetpack Compose fields ignore `sendKeys`.** There is no `EditText` to type
  into; Appium's text either fails or lands in an accessibility mirror the app
  never reads. `tapAndType()` taps the field's centre to focus it, then injects
  **digit keycodes** through `adb shell input`. That is why the Appium server
  needs `--allow-insecure=uiautomator2:adb_shell` — Appium 3 rejects a bare
  `adb_shell` at startup, and the server also needs `ANDROID_HOME` exported or
  it fails at session creation. `scripts/start-appium.sh` handles both.
- **UiAutomator2 is not detected** by app anti-tampering, because it runs as a
  separate `am instrument` process rather than injecting into the app. frida
  *is* detected instantly. Do not add frida to this.

### What the app actually looks like

- **Dish names are in `content-desc`, not `text`** (`#dish_name`). Prices are
  `#dish_original_price` ("₹350") and `#dish_discount_text` ("Get for ₹175") —
  the discount node is what you pay, so it wins when present.
- **Match a dish to its ADD button through the view tree, never by pixel
  distance.** Nearest-by-y once added "Tandoori Loaded Chicken Taco" for a
  request that said "Veg". `src/mobile/hierarchy.ts` exists for this.
- **Tap `#button_add`, not `#dish_stepper`** — the stepper is an outer
  container that comes first in tree order and does nothing when tapped.
- **Close the keyboard before looking for the cart bar.** The IME covers the
  bottom of the screen, so an item adds successfully while the bar stays
  invisible to both the user and the page source — which reads as
  "nothing was added".
- **Use the restaurant's own in-menu search** (`#subtitle1` = "Search") rather
  than scrolling. Menus run to hundreds of virtualised rows and a dish far down
  never enters the hierarchy within a sane scroll budget.
- **The cart bar only exists on a menu screen**, so clearing the cart from home
  silently does nothing. Clear after opening the restaurant, then re-enter it —
  emptying the cart navigates away.
- **The bill is one node**: "Total Bill ₹465.12 ₹229.22" — struck-through
  original first, payable second. Take the last amount.
- **The location picker has no resource-ids at all** - text and geometry only.
  Its search field repeats the text you typed, so tapping the first matching
  node just hits the field; only rows below it are real suggestions.
- **The cart CTA (`#tv_action_text`) changes meaning with its label.** It reads
  "Select address at next step" while an address is missing, then "Change
  payment method" once one exists - and tapping *that* navigates away from the
  pay-on-delivery footer. Follow it only when it mentions the address.
- **Tapping the cart bar does not always open the cart.** `openCart` verifies
  by the bill line and retries, because a silent miss reads downstream as
  "no payment on offer".
- **Removing an item needs a freshly entered menu and verification.** After
  checkout the screen shows the cart fragment, where dish cards do not exist,
  so a removal pass can quietly do nothing. `removeItem` retries and trusts
  only the disappearance of the cart bar.
- **The emulator's default GPS is Mountain View**, where Zomato does not
  operate, so the home screen stays empty until a real fix is set.
- **The bottom navigation is in a window the page source cannot see.** Use the
  `zomato://order` deep link to reach the Delivery tab; the app may otherwise
  open on Dining (table booking), which has no food to order.
- **Check the foreground *package*, not the activity name** — Zomato screens
  like `.addressscreen.ui.LocationActivity` carry no hint of the app.

## Safety properties worth keeping

- **Two independent locks on ordering.** The request must set `"confirm": true`
  *and* the server must run with `ORDER_API_ALLOW_PAY=true`. Without both, the
  API returns a priced cart and orders nothing.
- **`maxTotal` is checked twice** — after the cart is built, and again on the
  payment screen against the live bill. Fees and offers apply at bill level, so
  item prices don't sum to the charge.
- **A veg/non-veg (or protein) mismatch is rejected outright**, whatever the
  score. Token overlap rated "Tandoori Loaded Chicken Taco" a 0.75 match for
  "Tandoori Loaded Veg Taco" — three words of four agree. Serving non-veg to
  someone who asked for veg is not a near miss, so `dietConflict` gates the
  match before scoring ever runs.
- **Menu matching below 0.6 confidence fails the order** rather than guessing,
  and scoring is symmetric so extra words in the dish name count against it.
  The response reports what each query matched and with what confidence.
- **The cart is emptied before building**, and the clear is verified — Zomato
  keeps carts server-side, so leftovers would be ordered and paid for too.
- **One order at a time**, process-wide. Two Appium sessions on one device
  fight over the UI and could double-order.
- **A failed `placeOrder` is reported as "possibly placed"**, never silently
  retried — the tap may have landed before the confirmation read failed.
- **Cash on delivery or Zomato Money, nothing else.** RBI's additional-factor
  mandate means a saved card needs CVV + 3DS OTP on every transaction, so
  unattended card, netbanking and UPI payments are not possible. An unknown
  `payment` value is rejected at the API boundary rather than downgraded to
  cash.
- **A wallet payment is refused unless it is provably the selected method** and
  the balance provably covers the whole bill. Both checks happen before the pay
  button is touched, and neither failure falls back to cash on delivery.
- **`paid` in the response means money actually moved.** A COD order reports
  `"paid": false` — the cash is still owed at the door.

## Things you are taking on

- **ToS.** Automated ordering violates Zomato's terms, and their MCP manifest
  forbids third-party ordering explicitly. The realistic consequence is
  suspension of the linked account.
- **Autonomous spending.** A COD order nobody wanted still costs money and
  wastes the restaurant's food. The budget cap, the confidence floor and the
  double-lock on `confirm` exist for that reason.

## Known issues

Current as of 2026-08-07, all live-diagnosed.

| What | State |
| --- | --- |
| Receiver / address flow | **Working end to end.** Receiver written and read back, address saved, confirm sheet verified, address left active, reuse working |
| Menu item resolution | **Fixed.** `priceOf()` was missing `dish_final_price`, so cards using it resolved to no price and `bestOnScreen()` discarded them — an exact name match still returned `item_unresolvable`. Now resolves: `Margherita Pizza @10900 conf=1.00` |
| Payment screen | **Opens.** Reached again on 2026-08-18 (bill ₹194.97, COD offered, wallet correctly reported absent). Two rehearsals on 2026-08-15 reached `PaymentsOptionsActivityV5` from the cart's "Pay now" and read the method list. Zomato Money is absent on a zero-balance account, so a wallet order is refused before anything commits; the wallet row and balance selectors are still unproven against an account that has one |
| Adding to the cart | **Fixed and verified 2026-08-18.** The quantity is now read back from `dish_stepper` after every tap rather than counted, so "added" means the card says so. Earlier state, kept for context: `button_add` is a narrow strip to the RIGHT of the label and tapping its centre does nothing, while `text_view_title` (desc="ADD") works — items were silently never added and it surfaced later as "could not open the cart" |
| Opening the cart | **Fixed 2026-08-18.** Was "Could not open the Zomato cart" with the cart plainly open underneath: the Zomato Gold sheet covers it on arrival. See the Gold entry above — including the wrong first fix, which BACKed out of the cart it had just opened |

### Ported from the Swiggy adapter (2026-08-18) — fixed and verified live

The sibling Swiggy adapter hit six defects that this code shared. All are fixed
here, and `npm run selftest` walked the full flow afterwards: **23 passed, 0
failed, 1 skipped**, reaching checkout for the first time (bill ₹194.97 → address
gate → "Pay on delivery" → `PaymentsOptionsActivityV5`).

Two of them are now *proven*, not merely reviewed:

- the multi-component geocoder resolved "Mithapur, Patna" on the real picker;
- the stepper read-back logged `"Garlic Breadsticks + Cheesy Dip" → 1`, which
  settles an open question — the quantity digit **does** live inside
  `dish_stepper`, so quantities are verified rather than assumed, and the
  degraded tap-counting path never ran.

| What was wrong | Fix |
| --- | --- |
| The geocoder was only ever offered `location.split(',')[0]`, so `"R.K Colony, Bazar Samiti Road, Patna"` failed even when the picker was showing "Bazar Samiti Road" | Every component is tried, most specific first; the bare city is never accepted alone. The one that matched is remembered as `matchedArea` |
| `assertDeliveringTo` demanded that same first component as a literal substring — and it is a HARD STOP, so it refuses good orders when the app rewrites what it was given ("Bazar Samiti Road" → "…, Bazar Samiti, Rampur, …") | Matches on tokens of `matchedArea`, dropping a trailing road-type word. Every other token must still appear |
| `expandReceiverRow` scrolled the address sheet with `scrollDown()` — whose swipe starts at 75% of screen height, inside the keyboard — while its own comment said the IME is expected to be up. Gboard glide-types such a swipe into the focused field and the form does not move | `scrollSheet()` drops the IME via `defocus()` first, refuses to swipe if it will not close, and starts at 55% |
| Fields were verified at type time but **never re-read before Save**, so anything that corrupted them afterwards was saved to the account | A read-back of Address details + receiver name/phone immediately before tapping "Save address" |
| `addItem` counted its own taps (`added++`) and never read the stepper, so a missed tap or a pre-existing item silently produced the wrong quantity — while `removeItem` had verified itself all along | Converges on the count read from `dish_stepper`; a tap that does not move it is an error. If the digit is unreadable it falls back to counting, and says so |
| `cardFor(nameNode, …)` climbed up to 8 ancestors with no check that the result covered ONE dish. Every control is found by resource-id and every card repeats those ids, so a card spanning two dishes returns the neighbour's button | `cardForDish()` rejects any card containing more than one `dish_name`. The climb is unchanged — `cardFor` returns the shallowest match, so the reach was never the risk |
| Nothing ever compared the cart against the order: `subtotalPaise` is computed from this bot's own claims, so an unordered item was invisible until the bill | The cart bar's "N items added" is checked against the order. Whether N counts units or distinct dishes is uncalibrated, so both are accepted and only a figure that is neither is refused |
| **The Zomato Gold sheet** slides up over the cart as it opens and owns the screen. `dismissUpsell` only knew the dish-pairing sheet ("You will love pairing"), so the cart "would not open" while it was in fact rendered underneath — five later steps failed behind it | `dismissGoldSheet()` clears it before `openCart` judges whether the cart appeared, and a `SUBSCRIPTION_TRAP` regex makes its ₹1 membership button untappable by anything in this adapter |

**The Gold fix was wrong the first time, and the mistake is worth keeping.**
Detection keyed on any Gold wording — but *"Get Gold for 3 months at ₹1"* is
also a permanent ROW INSIDE THE CART, not just the sheet. So the guard fired on
the cart itself and pressed BACK, three times, navigating out of the screen it
had just opened; the run reported "Could not open the Zomato cart" while a
screenshot showed the cart sitting there with a readable ₹194.97 bill.

Detection now keys on **"Add Gold to cart"** — the sheet's own CTA, which
appears nowhere else (the cart row's button is just "ADD"). Dismissal presses
BACK rather than hunting for a ✕: the cart carries a similar-looking ✕ on its
"Coupon not applied" row, and tapping the wrong one is the very class of error
being guarded against. On the passing run the dismissal never needed to fire,
which is itself the evidence that the earlier failures were the detection and
not the sheet.

### Gotchas worth keeping

- **Appium 3 will not start on Node 18** (`ERR_REQUIRE_ESM` from
  `package-directory`). The system `node` here is v18; run the server under
  Node 20+ — `PATH="$HOME/.nvm/versions/node/v22.22.3/bin:$PATH" npm run appium`.
- **`adb shell uiautomator dump` returns STALE data while Appium holds the
  device.** UiAutomator cannot run alongside the UiAutomator2 server, so the
  dump silently fails and `adb pull` hands back whatever was at that path from
  a previous session — during this work it produced a hierarchy from the
  *Swiggy* app while Zomato was on screen. `adb exec-out screencap -p` is
  unaffected; use screenshots to diagnose a live run.
- **The GPS fix does not always stick on the first attempt.** A selftest failed
  `GPS is inside India — no location fix at all` on a boot where `adb emu geo
  fix` had already returned OK; re-issuing it worked. Verify rather than assume:
  `adb shell dumpsys location | grep "last location"` should show `gps
  25.594100,85.137600`.
- **Re-set the GPS fix after every emulator boot.** The AVD starts with
  `-no-snapshot`, so a restart comes up with no location at all and Zomato
  shows an empty home screen. `adb emu geo fix 85.1376 25.5941`. The selftest
  checks the fix is inside India for exactly this reason.
- **Never default an unreadable label to the string you are checking for.** The
  COD guard read `s.text(button) || 'Pay on delivery'` and then tested it
  against `/delivery/i` — so when Appium's element-text endpoint returned empty
  for a button that was plainly rendering "Pay on delivery" (seen 2026-08-15),
  the last check before an irreversible tap passed on its own default.
  `codControl()` now reads the label three ways (element text → content-desc →
  page source) and refuses when all three come back empty.

- **Never call `hideKeyboard()` on the address sheet.** UiAutomator2 implements
  it as a BACK press, which dismisses the sheet and drops the flow back to the
  location picker — it surfaced two steps later as "showed no Receiver details
  section". Tap an inert section header instead (`defocus()`).
- **Drive address fields as elements, not coordinates.** The "…1 km away from
  your current location" banner slides in after the pin moves and shifts every
  field below it by ~180px, so a tap aimed at bounds read a moment earlier
  lands on the wrong row.
- The home address widget is `location_title` on 19.7.6.1; the
  `location_search_root` wrapper is not rendered.
- Prompt dismissal is matched case-insensitively: Play Services renders `SKIP`,
  and the old exact-match `"Skip"` never fired, so its account prompt stole
  focus from every later step.
