import { chromium, type Browser, type BrowserContext } from 'playwright';
import { PrismaClient } from '@prisma/client';
import { open, seal } from './crypto.js';

const prisma = new PrismaClient();
let browser: Browser | null = null;

/**
 * Headed by default, which is not a debugging convenience: Swiggy sits behind
 * AWS WAF Bot Control, and a headless-shell browser gets a flat 403 while a
 * real headed Chromium solves the JS challenge in a few seconds. On a server
 * this needs a virtual display (xvfb-run), not HEADLESS=true.
 */
async function getBrowser(): Promise<Browser> {
  browser ??= await chromium.launch({
    headless: process.env.HEADLESS === 'true',
    args: ['--disable-blink-features=AutomationControlled'],
  });
  return browser;
}

/**
 * A per-user browser context restored from the vaulted session. Each user
 * gets their own cookies, localStorage and — importantly — their own saved
 * addresses, so orders go out from their own profile regardless of where
 * the worker is running.
 */
export async function contextForLink(linkId: string): Promise<BrowserContext> {
  const link = await prisma.platformLink.findUniqueOrThrow({ where: { id: linkId } });
  const storageState = JSON.parse(open(Buffer.from(link.sessionBlob)));

  const b = await getBrowser();
  return b.newContext({
    storageState,
    // A stable, ordinary fingerprint per user. Rotating this between runs
    // is what actually trips bot detection, so keep it pinned.
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
  });
}

/** A blank context for the OTP linking flow, before any session exists. */
export async function freshContext(): Promise<BrowserContext> {
  const b = await getBrowser();
  return b.newContext({ locale: 'en-IN', timezoneId: 'Asia/Kolkata' });
}

/** Persist the logged-in state after a successful OTP handshake or refresh. */
export async function saveSession(userId: string, platform: string, ctx: BrowserContext) {
  const blob = seal(JSON.stringify(await ctx.storageState()));
  await prisma.platformLink.upsert({
    where: { userId_platform: { userId, platform } },
    create: { userId, platform, sessionBlob: blob },
    update: { sessionBlob: blob, expiredAt: null, lastOkAt: new Date() },
  });
}

export async function markExpired(linkId: string) {
  await prisma.platformLink.update({
    where: { id: linkId },
    data: { expiredAt: new Date() },
  });
}
