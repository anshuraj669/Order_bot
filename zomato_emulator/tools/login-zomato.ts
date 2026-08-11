/**
 * One-time Zomato login on the device.
 *
 *   npm run login
 *
 * Asks for your phone number, types it into the app, waits for the SMS, asks
 * for the OTP, and leaves the app signed in. Because every later Appium
 * session uses `noReset: true`, that login persists on the device — the API
 * never needs an OTP again until Zomato expires it.
 *
 * Nothing is stored on this machine: the credential is the app's own data on
 * the emulator. Wiping the AVD (or `adb shell pm clear com.application.zomato`)
 * is the logout.
 *
 * Prerequisites: the emulator running (npm run emulator), Appium running
 * (npm run appium), and the Zomato APK installed (npm run install-app).
 */
import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { appiumReachable, type AppiumSession } from '../src/mobile/appium.js';
import { ZomatoAdapter } from '../src/adapters/zomato.js';
import { AttestationBlockedError } from '../src/core/types.js';

const DEVICE = process.env.ANDROID_DEVICE ?? 'emulator-5554';

if (!(await appiumReachable())) {
  console.error('✗ No Appium server reachable.\n  Start it with:  npm run appium');
  process.exit(1);
}

const rl = createInterface({ input: stdin, output: stdout });
const adapter = new ZomatoAdapter();
let session: AppiumSession | null = null;

try {
  console.log(`→ attaching to ${DEVICE}…`);
  session = await adapter.openSession(DEVICE);

  if (await adapter.isSessionValid(session)) {
    console.log('✓ the app is already signed in on this device — nothing to do');
  } else {
    const phone = (await rl.question('Zomato phone number (10 digits): ')).replace(/\D/g, '');
    if (!/^\d{10}$/.test(phone)) throw new Error(`"${phone}" is not a 10-digit number`);

    console.log('→ submitting the number; watch the emulator…');
    await adapter.requestOtp(session, phone);
    console.log('✓ OTP requested — Zomato should be texting you now');

    const otp = (await rl.question('OTP from the SMS: ')).replace(/\D/g, '');
    if (!/^\d{4,6}$/.test(otp)) throw new Error(`"${otp}" is not a 4-6 digit OTP`);

    await adapter.submitOtp(session, otp);
    console.log('\n✓ signed in. The login lives in the app on the device.');
    console.log('  next: npm run api');
  }
} catch (err) {
  if (err instanceof AttestationBlockedError) {
    console.error(`\n✗ ${err.message}`);
    console.error(
      '\n  This is the wall that killed the Swiggy app route: the OTP endpoint\n' +
        '  refuses emulators. Try a non-rooted AVD first; if it still fails, the\n' +
        '  app cannot be logged in from any emulator and needs a real handset.',
    );
    process.exitCode = 1;
  } else {
    throw err;
  }
} finally {
  rl.close();
  await session?.quit();
}
