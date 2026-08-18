/**
 * A thin Appium (W3C WebDriver) client over `fetch`.
 *
 * Deliberately dependency-free: the official client drags in a large tree and
 * we use perhaps fifteen endpoints. Everything here speaks the raw protocol
 * against a local Appium server started with
 *
 *   appium --base-path /wd/hub --allow-insecure=adb_shell
 *
 * `adb_shell` is needed because Jetpack Compose text fields ignore
 * `sendKeys` (see `tapAndType` below).
 */
const APPIUM_URL = process.env.APPIUM_URL ?? 'http://127.0.0.1:4723/wd/hub';

/** UiAutomator2 locator strategies we actually use. */
export type Strategy = 'id' | 'xpath' | 'accessibility id' | '-android uiautomator';

export interface Caps {
  deviceName: string;
  appPackage: string;
  appActivity?: string;
  /** Keep the app's state between sessions — that's where the login lives. */
  noReset: boolean;
  udid?: string;
}

interface W3CError {
  value?: { error?: string; message?: string; stacktrace?: string };
}

export class AppiumError extends Error {
  constructor(
    message: string,
    readonly appiumError?: string,
  ) {
    super(message);
    this.name = 'AppiumError';
  }
}

/** No element matched. Distinct from a transport failure so callers can retry. */
export class NoSuchElementError extends AppiumError {
  constructor(selector: string) {
    super(`No element matched ${selector}`, 'no such element');
    this.name = 'NoSuchElementError';
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${APPIUM_URL}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (err) {
    throw new AppiumError(
      `Cannot reach the Appium server at ${APPIUM_URL} — is it running? (npm run appium): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const text = await res.text();
  const json = (text ? JSON.parse(text) : {}) as W3CError & { value?: unknown };

  if (!res.ok) {
    const kind = json.value?.error ?? `http_${res.status}`;
    const msg = json.value?.message ?? text.slice(0, 300);
    if (kind === 'no such element') throw new NoSuchElementError(path);
    throw new AppiumError(`${method} ${path} → ${kind}: ${msg}`, kind);
  }
  return json.value as T;
}

/** One live UiAutomator2 session against a device. */
export class AppiumSession {
  private constructor(readonly id: string) {}

  static async create(caps: Caps): Promise<AppiumSession> {
    const value = await call<{ sessionId: string }>('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          platformName: 'Android',
          'appium:automationName': 'UiAutomator2',
          'appium:deviceName': caps.deviceName,
          'appium:appPackage': caps.appPackage,
          ...(caps.appActivity ? { 'appium:appActivity': caps.appActivity } : {}),
          ...(caps.udid ? { 'appium:udid': caps.udid } : {}),
          // noReset preserves app data, which is the whole point: the OTP
          // login done once must survive into every later session.
          'appium:noReset': caps.noReset,
          'appium:newCommandTimeout': 300,
          // Zomato hands straight over to Play Services (location permission,
          // SMS retriever) on launch, so the activity on top is often not
          // ours. Without this Appium waits for appActivity to be focused and
          // fails the session with "'.default' never started".
          'appium:appWaitActivity': '*',
          'appium:appWaitForLaunch': false,
          'appium:ignoreHiddenApiPolicyError': true,
          // Zomato's splash and menu screens animate for a while; without this
          // UiAutomator2 blocks waiting for an idle window that never comes.
          'appium:disableWindowAnimation': true,
          'appium:waitForIdleTimeout': 1000,
        },
        firstMatch: [{}],
      },
    });
    // Appium returns the id either at the top level or inside value.
    const sessionId = value.sessionId ?? (value as unknown as string);
    return new AppiumSession(String(sessionId));
  }

  private p(suffix: string) {
    return `/session/${this.id}${suffix}`;
  }

  async quit() {
    await call('DELETE', this.p('')).catch(() => {});
  }

  // ── Finding ──────────────────────────────────────────────────────────────

  async find(using: Strategy, value: string): Promise<string> {
    const el = await call<Record<string, string>>('POST', this.p('/element'), { using, value });
    // The element id is under a spec-mandated magic key.
    const id = Object.values(el)[0];
    if (!id) throw new NoSuchElementError(value);
    return id;
  }

  async findAll(using: Strategy, value: string): Promise<string[]> {
    const els = await call<Array<Record<string, string>>>('POST', this.p('/elements'), { using, value });
    return els.map((e) => Object.values(e)[0]!).filter(Boolean);
  }

  /** null instead of throwing — for "is this screen showing?" checks. */
  async findOrNull(using: Strategy, value: string): Promise<string | null> {
    const all = await this.findAll(using, value).catch(() => []);
    return all[0] ?? null;
  }

  /** Poll until an element appears. Returns null on timeout rather than throwing. */
  async waitFor(using: Strategy, value: string, timeoutMs = 20_000): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const el = await this.findOrNull(using, value);
      if (el) return el;
      if (Date.now() > deadline) return null;
      await sleep(700);
    }
  }

  /** Find by exactly-visible text — the most stable anchor in a Compose app. */
  byText(text: string) {
    return `new UiSelector().text("${esc(text)}")`;
  }

  byTextContains(text: string) {
    return `new UiSelector().textContains("${esc(text)}")`;
  }

  // ── Acting ───────────────────────────────────────────────────────────────

  async click(elementId: string) {
    await call('POST', this.p(`/element/${elementId}/click`), {});
  }

  async text(elementId: string): Promise<string> {
    return (await call<string>('GET', this.p(`/element/${elementId}/text`))) ?? '';
  }

  async attr(elementId: string, name: string): Promise<string | null> {
    return call<string | null>('GET', this.p(`/element/${elementId}/attribute/${name}`)).catch(() => null);
  }

  async rect(elementId: string): Promise<{ x: number; y: number; width: number; height: number }> {
    return call('GET', this.p(`/element/${elementId}/rect`));
  }

  async sendKeys(elementId: string, value: string) {
    await call('POST', this.p(`/element/${elementId}/value`), { text: value });
  }

  /** Full UI hierarchy as XML. The basis of the calibration tool. */
  async source(): Promise<string> {
    return call<string>('GET', this.p('/source'));
  }

  async screenshotBase64(): Promise<string> {
    return call<string>('GET', this.p('/screenshot'));
  }

  async currentActivity(): Promise<string> {
    return call<string>('GET', this.p('/appium/device/current_activity')).catch(() => '');
  }

  /**
   * The package in the foreground. Prefer this over currentActivity() for
   * "is our app up?" checks: many activity names carry no hint of their app
   * (Zomato's address screen is plain `.addressscreen.ui.LocationActivity`),
   * so matching the app name against the activity gives false negatives.
   */
  async currentPackage(): Promise<string> {
    return call<string>('GET', this.p('/appium/device/current_package')).catch(() => '');
  }

  async back() {
    await call('POST', this.p('/back'), {});
  }

  /**
   * Close the soft keyboard.
   *
   * Not cosmetic: the IME covers the bottom of the screen, and Zomato's cart
   * bar lives there. With the keyboard up, an item can be added successfully
   * and the bar still be invisible to both the user and the page source —
   * which reads as "nothing was added".
   */
  async hideKeyboard(allowEscapeFallback = true) {
    await call('POST', this.p('/appium/device/hide_keyboard'), {}).catch(async () => {
      // Some drivers reject the call when no keyboard is shown.
      //
      // The ESCAPE fallback is OPT-OUT because it is not free: on a screen
      // that is a bottom sheet or dialog, ESCAPE dismisses the whole thing.
      // That is what silently tore down Zomato's add-address sheet mid-form,
      // dropping the flow back to the location picker and surfacing two steps
      // later as "the address screen showed no Receiver details section".
      // Pass false anywhere the current screen can be dismissed.
      if (!allowEscapeFallback) return;
      await this.shell('input', ['keyevent', 'KEYCODE_ESCAPE']).catch(() => {});
    });
  }

  /** Is the soft keyboard currently showing? */
  /**
   * Is the soft keyboard actually covering the screen?
   *
   * `mInputShown` only. NOT `mIsInputViewShown`, which stays true after the
   * keyboard is gone: measured on the Swiggy address form with the IME plainly
   * dismissed and the whole form visible, `dumpsys input_method` reported
   * `mInputShown=false mIsInputViewShown=true` (2026-08-18). Treating that as
   * "keyboard up" made every scroll guard refuse forever, which killed a run
   * that had nothing wrong with it.
   *
   * The glide-typing corruption this guard exists to prevent was never a
   * misread of this flag — it came from a scroll loop that had no guard at all.
   */
  async keyboardShown(): Promise<boolean> {
    const out = String(await this.shell('dumpsys', ['input_method']).catch(() => ''));
    return /mInputShown=true/.test(out);
  }

  /**
   * Raw `adb shell`. Requires the server to allow it:
   * `--allow-insecure=uiautomator2:adb_shell` (Appium 3 needs the driver
   * prefix; a bare `adb_shell` is rejected at startup).
   *
   * Note `/execute/sync` — the unsuffixed `/execute` is the old JSONWP route
   * and 404s on a W3C session.
   */
  async shell(command: string, args: string[] = []): Promise<string> {
    return call<string>('POST', this.p('/execute/sync'), {
      script: 'mobile: shell',
      args: [{ command, args }],
    });
  }

  async tap(x: number, y: number) {
    await this.shell('input', ['tap', String(Math.round(x)), String(Math.round(y))]);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number, ms = 400) {
    await this.shell('input', [
      'swipe',
      ...[x1, y1, x2, y2].map((n) => String(Math.round(n))),
      String(ms),
    ]);
  }

  /** Scroll down roughly one screen. */
  async scrollDown() {
    const { height, width } = await this.windowSize();
    await this.swipe(width / 2, height * 0.75, width / 2, height * 0.3, 500);
  }

  async windowSize(): Promise<{ width: number; height: number }> {
    return call('GET', this.p('/window/rect'));
  }

  /**
   * Type into a field that `sendKeys` cannot reach.
   *
   * Jetpack Compose text fields are not EditTexts, so Appium's `sendKeys`
   * either fails or writes to an accessibility mirror that the app's state
   * never sees. Tapping the field's centre to focus it and then injecting key
   * events through adb is what actually works — this was established the hard
   * way on Swiggy's Compose login screen.
   */
  async tapAndType(elementId: string, value: string) {
    const r = await this.rect(elementId);
    await this.tap(r.x + r.width / 2, r.y + r.height / 2);
    await sleep(600);
    // `input text` goes through the same mirror, so send digits as keycodes.
    if (/^\d+$/.test(value)) {
      const codes = [...value].map((d) => `KEYCODE_${d}`);
      await this.shell('input', ['keyevent', ...codes]);
    } else {
      await this.shell('input', ['text', value.replace(/ /g, '%s')]);
    }
    await sleep(400);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Escape a string for embedding in a UiSelector expression. */
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** Is an Appium server up? Used for a clear error before doing real work. */
export async function appiumReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${APPIUM_URL}/status`);
    return res.ok;
  } catch {
    return false;
  }
}
