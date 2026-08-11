/**
 * One-time Swiggy web login. Run this once; after it succeeds the order API
 * can place orders on the account without you being present.
 *
 *   npm run login
 *
 * It asks for your phone number, types it into Swiggy, waits for the SMS, asks
 * for the OTP, and saves the resulting logged-in browser state to
 *
 *   SWIGGY_SESSION_FILE   (default .calibration/swiggy-auth.json)
 *
 * The browser is HEADED on purpose — Swiggy sits behind AWS WAF Bot Control,
 * which serves a JS challenge that a headless browser cannot clear. You can
 * watch the whole thing happen. (On a server, run it under `xvfb-run`.)
 *
 * The saved file IS a live credential: anyone holding it can order on your
 * account. It is gitignored. `npm run login -- --logout` deletes it.
 */
import 'dotenv/config';
import { chromium } from 'playwright';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SwiggyAdapter } from '../src/adapters/swiggy.js';

const SESSION_FILE = resolve(process.env.SWIGGY_SESSION_FILE ?? '.calibration/swiggy-auth.json');
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

if (process.argv.includes('--logout')) {
  if (existsSync(SESSION_FILE)) rmSync(SESSION_FILE);
  console.log(`✓ deleted ${SESSION_FILE} — the API can no longer order on this account`);
  process.exit(0);
}

const rl = createInterface({ input: stdin, output: stdout });
const adapter = new SwiggyAdapter();

const browser = await chromium.launch({
  headless: false, // required: headless gets a 403 from AWS WAF
  args: ['--disable-blink-features=AutomationControlled'],
});
const ctx = await browser.newContext({
  // Reuse an existing session if there is one, so a still-valid login is
  // simply confirmed rather than replaced.
  ...(existsSync(SESSION_FILE) ? { storageState: SESSION_FILE } : {}),
  userAgent: UA,
  viewport: { width: 1280, height: 900 },
  locale: 'en-IN',
  timezoneId: 'Asia/Kolkata',
});

const save = async () => {
  mkdirSync(dirname(SESSION_FILE), { recursive: true });
  await ctx.storageState({ path: SESSION_FILE });
  console.log(`\n✓ logged in — session saved to ${SESSION_FILE}`);
  console.log('  the order API will now use it: npm run api');
};

try {
  console.log('→ opening swiggy.com (headed; solving the WAF challenge takes a few seconds)…');

  if (await adapter.isSessionValid(ctx)) {
    console.log('✓ already signed in on the saved session — refreshing it');
    await save();
  } else {
    const phone = (await rl.question('Swiggy phone number (10 digits): ')).replace(/\D/g, '');
    if (!/^\d{10}$/.test(phone)) throw new Error(`"${phone}" is not a 10-digit number`);

    console.log('→ submitting the number; watch the browser window…');
    await adapter.requestOtp(ctx, phone);
    console.log('✓ OTP requested — Swiggy should be texting you now');

    const otp = (await rl.question('OTP from the SMS: ')).replace(/\D/g, '');
    if (!/^\d{4,6}$/.test(otp)) throw new Error(`"${otp}" is not a 4–6 digit OTP`);

    await adapter.submitOtp(ctx, phone, otp);
    await save();
  }
} finally {
  rl.close();
  await browser.close();
}
