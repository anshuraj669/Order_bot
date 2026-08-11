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
"Pay on delivery" button, re-checks the live total against the cap, and taps
it — but no run has ever done so, because that commits a real order. The
confirmation screen it waits for afterwards is therefore still a guess.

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

## Setup

Needs **Node 20+**, the Android SDK, and Appium with the uiautomator2 driver.
All three are already present on this machine (`~/Android/Sdk`, Appium 3.2.0
with the uiautomator2 driver 6.8.2).

```bash
nvm use
npm install
cp .env.example .env

npm run emulator      # 1. boot the AVD (headless; SHOW=1 to watch)
npm run appium        # 2. Appium server — separate terminal, must stay up
npm run install-app -- ~/Downloads/zomato.apkm    # 3. sideload the app
npm run login         # 4. one-time: phone + OTP
npm run api           # 5. serves the ordering API on :3004

npm run quote -- "Domino's Pizza" "Garlic Breadsticks"   # price a cart, no order
```

The emulator needs a real GPS fix or Zomato shows nothing (it operates in
India/UAE only, and the default emulator location is Mountain View):

```bash
adb emu geo fix 85.1376 25.5941     # longitude latitude — here, Patna
```

You must supply the APK yourself — this network can't reach apkpure/apkcombo,
and apkmirror is behind Cloudflare. Downloading it by hand in a real browser is
what worked for the Swiggy APK. The installer handles split bundles
(`.apkm`/`.xapk`/`.apks`).

The AVD defaults to **`Pixel_9a`** — a non-rooted Play Store image. Appium
needs no root, and root is a prime suspect for attestation failures, so don't
switch to `Pixel_Rooted` without a reason.

### Where the login lives

Not in a file on this machine — in the app's own data on the device. Every
Appium session uses `noReset: true`, so one OTP handshake carries forward
indefinitely. Wiping the AVD or `adb shell pm clear com.application.zomato` is
the logout.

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
- Only **cash on delivery**. RBI's additional-factor mandate means a saved card
  needs CVV + 3DS OTP on every transaction, so unattended card payment is not
  possible; COD and prepaid wallet balance are the only autonomous options.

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
| Adding to the cart | **Open.** `openCart()` fails with "Could not open the Zomato cart", but the cart is *empty* — the ADD tap is the real failure. Verified by hand that `button_add` is a narrow strip to the RIGHT of the label and tapping it does nothing, while tapping `text_view_title` (desc="ADD") opens the customisation sheet correctly; the adapter now aims there and skips cards clipped at the screen edge, but the quote still does not complete. Next step: dump the hierarchy immediately after the ADD tap and again after `confirmCustomisation` |

### Gotchas worth keeping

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
