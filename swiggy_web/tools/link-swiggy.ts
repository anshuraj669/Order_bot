/**
 * Phase 1 of checkout calibration: get a logged-in session.
 *
 * Opens a real browser window and waits for YOU to sign in by hand. The phone
 * number and OTP are typed straight into Swiggy's own page — this process
 * never reads them, and nothing is stored except the resulting session cookies.
 *
 *   npx tsx tools/link-swiggy.ts
 *
 * On success the session lands in .calibration/swiggy-auth.json, which
 * tools/calibrate-checkout.ts then reuses. That file IS a live login — it is
 * gitignored, and `--logout` below discards it.
 */
import { chromium } from 'playwright';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const AUTH = resolve('.calibration/swiggy-auth.json');
const WAIT_MINUTES = 8;

if (process.argv.includes('--logout')) {
  if (existsSync(AUTH)) rmSync(AUTH);
  console.log('✓ discarded .calibration/swiggy-auth.json');
  process.exit(0);
}

const browser = await chromium.launch({
  headless: false, // required: headless gets a 403 from AWS WAF
  args: ['--disable-blink-features=AutomationControlled'],
});
const ctx = await browser.newContext({
  ...(existsSync(AUTH) ? { storageState: AUTH } : {}),
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  viewport: { width: 1280, height: 900 },
  locale: 'en-IN',
  timezoneId: 'Asia/Kolkata',
});
const page = await ctx.newPage();

console.log('→ opening swiggy.com (solving WAF challenge)…');
await page.goto('https://www.swiggy.com', { waitUntil: 'domcontentloaded', timeout: 60_000 });
await page.waitForFunction(() => document.body.innerText.length > 500, { timeout: 90_000 });

const signedOut = page.locator('a:has-text("Sign In"), a:has-text("Login")');
if ((await signedOut.count()) === 0) {
  console.log('✓ already signed in — reusing existing session');
} else {
  await signedOut.first().click().catch(() => {});
  console.log(`
┌──────────────────────────────────────────────────────────────┐
│  Sign in to Swiggy in the browser window that just opened.    │
│  Enter your phone number and the OTP directly in the page.    │
│  Nothing here reads or stores them.                           │
│                                                               │
│  Waiting up to ${String(WAIT_MINUTES).padEnd(2)} minutes…                                  │
└──────────────────────────────────────────────────────────────┘
`);

  const deadline = Date.now() + WAIT_MINUTES * 60_000;
  let ok = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    // The "Sign In" link disappears once authenticated.
    if ((await signedOut.count()) === 0) { ok = true; break; }
  }
  if (!ok) {
    await browser.close();
    throw new Error('Timed out waiting for sign-in — rerun when you are ready');
  }
}

mkdirSync('.calibration', { recursive: true });
await ctx.storageState({ path: AUTH });
console.log('✓ signed in; session saved to .calibration/swiggy-auth.json');
console.log('  next: npx tsx tools/calibrate-checkout.ts');
await browser.close();
