# orderBot — Swiggy (Android app)

Places Swiggy orders by driving the **Android app** on an emulator through
Appium.

This replaces the website route. Swiggy's site cannot do what is needed: it has
no wallet page at all (`/swiggy-money` and `/wallet` are both 404s), so
**Swiggy Money — the only payment a bot can complete unattended — is reachable
only in the app.**

## Status

Verified live on 2026-08-17, Swiggy app on a Pixel_9a emulator:

| Step | Screen | State |
| --- | --- | --- |
| Home | `.activities.HomeActivity` | ✅ 253 nodes, 63 with text |
| Search | `.activities.SearchActivity` | ✅ 169 nodes, 52 with text |
| Menu | `.feature.menuv2.MenuV2Activity` | ✅ opens, in-menu dish search works |
| Add item | menu card | ✅ "Garlic Breadsticks" added from its own card |
| Cart | `.activities.ViewCartLynxActivity` | ✅ readable bill (₹109 + fees = ₹151) |
| Payment | Payment Options | ✅ opens; wallet row and live bill both read ("4 items • Total: ₹227") |
| Address (saved) | `SearchLocationActivityV3` | ✅ selected by label — "Friend" |
| Address (new) | `AddressFormActivityV2` | ✅ **written end to end 2026-08-18** — receiver, flat and "Father" label saved, active, and confirmed on home *and* cart |
| Pay | — | ✅ **one real order placed 2026-08-17** — "Order Received! Bonkers Cafe · 2 items · To Friend" |

**An order has gone all the way through**, to a saved address under someone
else's name.

**Re-verified 2026-08-18** with `npm run order -- my_order.json` (no
`--confirm`), asking for 4 × Lacha Paratha from Bonkers Cafe to the saved
"Friend" address. Three consecutive runs walked home → saved address → menu →
**1 → 2 → 3 → 4** on the dish's own stepper → cart (`✓ 4 × Lacha Paratha`,
bill ₹227) → Payment Options, and stopped there for a real reason:

```
   wallet row: Swiggy Money | Swiggy Money, 78
   balance:    ₹78.00
✗  Swiggy Money holds ₹78.00 but the bill is ₹227.00 — top the wallet up in the
   app, or order with "payment": "cod"
```

That is the flow working, not failing: **Swiggy Money is down to ₹78** (it held
₹250 before the order above), and partial wallet payment is refused by design.
To get past this step, top the wallet up or send `"payment": "cod"`.

### The Lynx myth that cost this project the app route

An earlier attempt concluded the app was undrivable: *"the cart is a Lynx
WebView that exposes no accessibility tree at all — a full hierarchy dump is
5KB with zero text nodes"*, and the project moved to the website on that basis.

That was a **timing artifact**, not a property of Lynx. Same device, same build:

```
cart, dumped 9s after launch      5.9KB   11 nodes    0 with text
cart, polled until it settled    15.9KB   26 nodes    6 with text
home, promo overlay dismissed    51.0KB   81 nodes   19 with text
home, fully loaded              177.7KB  253 nodes   63 with text
```

A Lynx screen is **empty until it has loaded**, and it loads well after the
activity resumes. `src/mobile/lynx.ts` exists to stop that mistake recurring:
`waitForLynxTree()` polls until the tree populates, and `dismissOverlays()`
clears the promo sheets that otherwise make every dump a picture of an advert.

## Starting it

```bash
cd swiggy_emulator

# Node 20+. The system node here is v18, and Appium 3 will not start on it.
export PATH="$HOME/.nvm/versions/node/v22.22.3/bin:$PATH"

npm run emulator            # SHOW=1 to watch it
adb emu geo fix 85.1376 25.5941    # REQUIRED after every boot — Patna
npm run appium              # separate terminal, must stay up
```

The app must already be **signed in** on the emulator (it is). Swiggy's login
enforces device attestation, so if it ever signs out, signing back in from an
emulator may not be possible — treat the logged-in AVD as precious and do not
wipe it.

## Placing an order

Write a JSON file, then:

```bash
npm run order -- my-order.json              # walks everything, STOPS before paying
npm run order -- my-order.json --confirm    # actually pays. Real food, real money.
```

Without `--confirm` it builds the real cart, opens the payment screen, reports
the live bill and the wallet balance, and exits. That is the default so a typo
cannot spend money.

### The format to give me

```json
{
  "restaurant": "Domino's Pizza",
  "items": [
    { "name": "Garlic Breadsticks", "quantity": 1 },
    { "name": "Margherita Pizza", "quantity": 2 }
  ],
  "maxTotal": 250,
  "payment": "swiggy_money",
  "recipient": { "name": "Anita Kumari", "phone": "9876543210" },
  "address": {
    "locality": "Kankarbagh, Patna",
    "flat": "Flat 3B, Sun Apartments",
    "landmark": "near Malahi Pakri",
    "label": "Home"
  }
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `restaurant` | **yes** | As it appears in Swiggy search, e.g. `"Domino's Pizza"` |
| `items[].name` | **yes** | The dish name as the menu spells it. Matched against the restaurant's own dish search |
| `items[].quantity` | no | 1–10, default 1 |
| `maxTotal` | **yes** | Rupees. Hard ceiling, checked against the cart bill *and* the pay button |
| `payment` | no | `"swiggy_money"` (default) or `"cod"`. `"wallet"` also accepted |
| `recipient` | paired | `{ name, phone }` — the order goes out under their name; the rider calls them |
| `address` | paired | Where it goes. `locality` + `flat` required; `area`, `landmark`, `label` optional |
| `address.locality` | with `address` | Swiggy must be able to geocode **at least one** comma-component of it. Components are tried most specific first; the bare city is never accepted on its own |
| `useSavedAddress` | no | Deliver to an address **already on the account**, by its label: `"useSavedAddress": "Friend"`. Selects a known-good entry instead of re-driving Swiggy's map and form, which is the fragile step. Use this instead of `address`+`recipient` whenever the address exists — the one completed order went out this way |

**`address` and `recipient` go together, or neither.** Swiggy stores the
delivery contact *on* the address, so there is no way to honour one without the
other: an address alone would carry the account owner's name, and a recipient
alone would be written onto whichever address happens to be selected. Both
mismatches send food to the wrong door or under the wrong name, so the tool
refuses the half-specified form instead of guessing. Omit both and it delivers
to the address the app already has selected, under the account owner's name —
and says so before it starts.

A shorthand form is accepted for items: `"items": ["Garlic Breadsticks"]`.

**The three things worth telling me when you send it:** the restaurant exactly
as Swiggy lists it, the dish exactly as the menu spells it (the match requires
every word of your text to appear in the dish name), and a `maxTotal` you are
happy to be charged.

### What it does with that file

1. Home, past the "Select Your Location" picker if it appears.
2. **If `useSavedAddress` is given**, opens the address list and selects the
   entry with that label, failing loudly if no saved address carries it.
   **If `address`+`recipient` are given instead**, writes that address onto the account
   with them as the delivery contact and leaves it active — reusing an address
   already saved for that person rather than duplicating it. Then checks the
   home screen actually names them, and refuses to go on if it does not: an
   unverified address means the food goes to the previous order's door.
3. Searches the restaurant and opens it — matching the result **below** the
   search box, never the box itself, which also holds the query text.
4. Filters the menu with the restaurant's own dish search, then adds each item
   **from its own row** — the ViewGroup whose content-desc is `"<dish> Dish"` —
   confirming the customisation sheet with "Add Item", and re-reading the
   stepper after every tap until it equals the quantity asked for.
5. Opens the cart and reads the bill.
6. Opens Payment Options, verifies the wallet is *Selected* and covers the bill.
7. Reports and stops — or, with `--confirm`, taps the pay button once.

## Limitations, honestly

- **The "no save button" failure is fixed.** It was never Swiggy's doing. Three
  causes, all in this repo: the button only renders once the form validates and
  was looked for immediately; "Save address as" left empty keeps it unrendered;
  and the scroll-hunt for it ran **with the keyboard up**, so Gboard read each
  swipe as *glide typing* and injected words into the focused field — turning
  "Maa Kamru Palace" into "Maa Kamru Palace to to to to to" while the form
  never scrolled at all. `saveRecipientAddress()` now waits for the button,
  fills the label, and refuses to swipe until the IME is down. Verified
  2026-08-17: the form saved and the home screen came back reading
  "Test Recipient · Flat 3b, Sun Apartments, …".
- **The whole address form now works end to end, verified 2026-08-18.** A run
  for `{"recipient": {"name": "Rajesh Kumar", "phone": "…"}, "address":
  {"locality": "R.K Colony, Bazar Samiti Road, Patna", "flat": "Ground Floor,
  Manimala Bhawan", "label": "Father"}}` wrote every field, saved, left the
  address active, and passed both independent checks — the home screen
  ("Selected address is Father, Ground Floor, Manimala Bhawan, Bazar Samiti,
  Rampur, Patna") and the cart ("You are ordering for Rajesh Kumar"). Four
  separate defects had to be fixed to get there; they are the four entries
  below.
- **Swiggy's geocoder does not know every component of an address.** It
  returned nothing for "R.K Colony" while offering "Bazar Samiti Road" on
  screen, and only the FIRST comma-component was ever tried — so the run died
  on a location the app was showing. Every component is now tried, most
  specific first, and **never the bare city**: a suggestion matching only
  "Patna" would put the pin anywhere in it. Which component matched is exposed
  as `areaMatched` and is what the post-save check verifies against.
- **The post-save check was too literal.** Swiggy's suggestion title and the
  line it then renders differ — picking "Bazar Samiti Road" yields "…, Bazar
  Samiti, Rampur, Patna, …" — so a substring match failed a run whose address
  was exactly right. It now matches on TOKENS with a trailing road-type word
  dropped; every other token must still appear, so a different locality cannot
  pass. Its error message also lists the *selected address* now, rather than
  three restaurant cards that happened to contain a comma.
- **`scrollDown()` must never be used on the address form.** It starts its
  swipe at 75% of screen height — inside the keyboard — and `setField`'s
  scroll loop had no IME guard at all (only the save-button loop did). That
  glide-typed "Ground Floor, Manimala Bhawan" into "Ground Floor, Manimala
  Bhawan to TT to TT to". All form scrolling goes through `scrollForm()`, which
  refuses to swipe until the keyboard is down and starts at 55%.
- **`mIsInputViewShown` is NOT a keyboard-visibility signal.** It stays true
  after the IME is dismissed — measured with the keyboard plainly gone and the
  whole form visible, `dumpsys input_method` said `mInputShown=false
  mIsInputViewShown=true`. Trusting it made every scroll guard refuse forever
  and killed a healthy run. `keyboardShown()` reads `mInputShown` only.
- **A failure to apply `customLabel` is reported, not swallowed.** It used to
  be a bare `.catch(() => {})`, so a run asked for "Father" and saved under
  Swiggy's prefill with nothing said — which then breaks `useSavedAddress` on
  the next run. It matters more than a name: "Save address as" is a REQUIRED
  field, and leaving it empty keeps the Save button disabled.
- **The locality can still resolve to the wrong part of the city.** One run
  asked for one area and the pin landed in Danapur Nizamat. Nothing is spent:
  the post-save check refuses to order. Prefer `useSavedAddress` when the
  address already exists; it selects a known-good entry instead of re-driving
  the map.
- **The pay tap has been executed exactly once** (2026-08-17, ₹-level order to
  "Friend"). The confirmation screen it lands on is now known — an "Order
  Received!" card over a map — but one sample is one sample.
- **The "People usually pair this with" carousel used to steal add taps —
  fixed 2026-08-18.** After the first add, Swiggy expands a suggestion carousel
  immediately below the dish, and every tile in it carries its own `add button`.
  The card was found by climbing four ancestors from a node whose label matched
  the dish — which matched the **search box** first (it holds the query text),
  so the climb ended at the root and the "card" was the entire screen: four
  steppers, three different dishes. A run asking for 4 × Lacha Paratha got the
  stepper stuck at 2 while the cart bar read "3 Items added" — a suggested dish
  had been added instead. The card is now the row's own container
  (`content-desc="<dish> Dish"`), which the carousel is a sibling of and can
  never be inside; the quantity is read from inside the stepper rather than
  from the first digits in the card (a row's rating is also a bare integer);
  and the cart refuses to pay for any line the order did not ask for. Verified
  against the recorded hierarchies in `.calibration/probe-0{4,5}-*.xml`, not
  re-run on the device yet.
- **The "Want to repeat?" strip is the other tap-stealer, and the one that
  actually bit — fixed 2026-08-18.** Swiggy puts a horizontal strip of
  previously-ordered dishes at the top of a menu, and its tiles carry **no**
  `"<dish> Dish"` container. A run for "Lacha Paratha" matched the bare title
  in that strip — clipped at the right screen edge, rendering no stepper of its
  own — and the ancestor walk from it landed on the neighbouring tile, adding a
  **₹219 Paneer Lababdar** instead. Dish lookup is now row-container-based end
  to end: `rowFor()` only returns a ViewGroup named `"<dish> Dish"` that owns an
  add control, and the ancestor-walk fallback is gone. A row this tool cannot
  name is a row it will not tap.
- **"Clear cart?" used to freeze the whole run.** Swiggy raises that dialog when
  the delivery address changes with items in the cart. It was not in
  `OVERLAY_EXITS`, so it owned the screen and three consecutive attempts
  reported "could not find the address bar on the Swiggy home screen" while
  sitting on a perfectly good home screen. It is answered **Yes**, which is what
  this tool does anyway — it empties the cart on every run.
- **The cart footer's accessibility labels are not what the button says.** The
  green CTA reads "Proceed to Pay" but exposes `"Make payment, tap to go to
  payment"`; the bill is not on any "Total" label but on
  `"View detailed bill, Cart total is 227 Rupees"` — with no ₹ sign, so the
  amount parser could not see it either. Between them, the payment screen never
  opened and the bill read "(not read)", silently skipping half the cap check.
  Both are matched on the desc now.
- **The wallet balance is not on the wallet row.** It is a sibling node, and on
  the card's desc as `"Swiggy Money, 78"` — again no ₹. A ₹78 wallet reported
  "(not read)", and the run then blamed the *selector* ("does not say
  Selected") for what was really an empty wallet. Balance is read from the card
  and checked **before** selection, so the message names the real problem.
- **This build shows the wallet as a TOGGLE, not the word "Selected".** The
  ₹250-era run read "Swiggy Money — Selected — Remaining balance: ₹250"; the
  2026-08-18 build renders a switch instead. The "Selected" check is therefore
  unproven on the current build — with a funded wallet it may need switching on
  in the app first. Deliberately not softened: this is the last check before an
  irreversible tap, and accepting an unread state there is how the wrong
  payment method gets charged.
- **Swiggy slips a ₹1 Swiggy One trial into the cart by itself.** It renews at
  full price later. The tool detects it and warns loudly; it does not remove it.
  The match is deliberately narrow: a bare `/swiggy one/` also hits the savings
  banner ("₹51 saved! Including Swiggy One benefits") and cried wolf on a cart
  with no trial in it.
- **Never accept the Swiggy One upsell modal.** Its accept button is labelled
  "Add to cart", identical to a dish's — a naive text match subscribes you.
  `SUBSCRIPTION_TRAP` in `src/mobile/lynx.ts` guards this.
- **Wallet balance is the ceiling.** Swiggy Money held **₹250** at last check.
  Partial wallet payment is refused, because the remainder needs a card OTP.

## Safety properties worth keeping

- **`--confirm` is the only way to spend**, and it is off by default.
- **The delivery address is verified after it is set**, against what the home
  screen shows, not against what the form claimed to accept.
- **`maxTotal` is checked twice** — against the cart bill and against the
  figure written on the pay button, which can differ once an offer applies.
- **The pay button must name the wallet.** "Pay ₹151 with Swiggy Money" is
  tapped; anything else is refused, because the button charges whatever method
  is selected and the default is usually a saved card.
- **A dish is added from its own row**, never the nearest ADD and never from a
  suggestion carousel. The first version of this probe queued a ₹999 pizza for
  a ₹109 breadsticks request.
- **The cart is checked line by line, in both directions** — every requested
  dish must be there at the requested quantity, *and* nothing else may be. The
  quantity half exists because the first completed order could only report
  "2 items"; the other half exists because a stray tap once put a dish nobody
  ordered in the cart, where the budget cap would have quietly paid for it.
- **Failures after the tap are reported as "may have gone through"**, never
  retried.
