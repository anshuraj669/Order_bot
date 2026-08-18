/**
 * Selector calibration. Run this FIRST — every selector in
 * `src/adapters/swiggy.ts` is an uncalibrated guess until it has been.
 *
 *   npm run calibrate                 # dump whatever screen is showing
 *   npm run calibrate -- --watch      # re-dump every 5s as you tap around
 *   npm run calibrate -- --package com.android.settings   # any other app
 *
 * It reads the live UI hierarchy off the device and prints every element that
 * carries text, a resource-id or a content-desc — i.e. everything that can be
 * used as an anchor — plus the current activity. Drive the app by hand in the
 * emulator, dump each screen you care about (login, home, menu, cart,
 * payment), and paste the real strings into the adapter's SEL block.
 *
 * This never taps anything and never orders.
 */
import 'dotenv/config';
import { writeFileSync, mkdirSync } from 'node:fs';
import { appiumReachable, AppiumSession, sleep } from '../src/mobile/appium.js';
import { SWIGGY_PACKAGE } from '../src/adapters/swiggy-app.js';

const DEVICE = process.env.ANDROID_DEVICE ?? 'emulator-5554';
const WATCH = process.argv.includes('--watch');
const OUT = '.calibration';
const pkgFlag = process.argv.indexOf('--package');
const PACKAGE = pkgFlag !== -1 ? (process.argv[pkgFlag + 1] ?? SWIGGY_PACKAGE) : SWIGGY_PACKAGE;

if (!(await appiumReachable())) {
  console.error('✗ No Appium server reachable. Start it with:  npm run appium');
  process.exit(1);
}

/**
 * Pull anchorable attributes out of Appium's XML page source.
 *
 * Note Appium names each element after its Android class
 * (`<android.widget.TextView …>`); the `<node …>` form belongs to
 * `uiautomator dump`, not to this endpoint.
 */
function summarise(xml: string) {
  const rows: Array<{ text: string; id: string; desc: string; cls: string; bounds: string }> = [];
  for (const m of xml.matchAll(/<[\w.$]+\s[^>]*?\/?>/g)) {
    const tag = m[0];
    const at = (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? '';
    const text = at('text');
    const id = at('resource-id');
    const desc = at('content-desc');
    if (!text && !id && !desc) continue;
    rows.push({
      text,
      id: id.replace(`${PACKAGE}:id/`, ''),
      desc,
      cls: at('class').replace('android.widget.', '').replace('androidx.compose.ui.platform.', ''),
      bounds: at('bounds'),
    });
  }
  return rows;
}

const session = await AppiumSession.create({
  deviceName: DEVICE,
  udid: DEVICE,
  appPackage: PACKAGE,
  noReset: true,
});

try {
  mkdirSync(OUT, { recursive: true });
  let round = 0;
  do {
    const activity = await session.currentActivity();
    const xml = await session.source();
    const rows = summarise(xml);

    console.log(`\n${'='.repeat(70)}`);
    console.log(`package: ${PACKAGE}   activity: ${activity}   elements: ${rows.length}`);
    console.log('='.repeat(70));
    for (const r of rows) {
      const parts = [
        r.text && `text=${JSON.stringify(r.text.slice(0, 50))}`,
        r.id && `id=${r.id}`,
        r.desc && `desc=${JSON.stringify(r.desc.slice(0, 40))}`,
      ].filter(Boolean);
      console.log(`  [${r.cls.padEnd(14)}] ${parts.join('  ')}`);
    }

    const stamp = String(round).padStart(2, '0');
    writeFileSync(`${OUT}/screen-${stamp}.xml`, xml);
    writeFileSync(`${OUT}/screen-${stamp}.png`, Buffer.from(await session.screenshotBase64(), 'base64'));
    console.log(`\n→ saved ${OUT}/screen-${stamp}.{xml,png}`);

    round++;
    if (WATCH) await sleep(5000);
  } while (WATCH);
} finally {
  await session.quit();
}
