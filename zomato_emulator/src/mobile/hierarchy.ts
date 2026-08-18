/**
 * A tiny parser for Appium's XML page source.
 *
 * Why this exists: matching a dish to its ADD button by pixel proximity is
 * wrong. It was tried, and it added "Tandoori Loaded Chicken Taco" when the
 * order said "Tandoori Loaded Veg Taco" — the nearest stepper by y-coordinate
 * belonged to the neighbouring card. Getting someone the wrong food is exactly
 * the failure this bot must not have.
 *
 * The view tree already encodes the answer: a dish name and its ADD button
 * live in the same card subtree. So parse the tree and ask it, rather than
 * inferring from geometry.
 */
export interface UiNode {
  tag: string;
  id: string;
  text: string;
  desc: string;
  cls: string;
  /**
   * The two state attributes a payment screen actually uses. A radio or toggle
   * carries `checked`; a whole row highlighted as the current choice carries
   * `selected`. Without them there is no way to tell "Zomato Money is the
   * selected method" from "Zomato Money is merely listed" — and the difference
   * decides which account gets charged.
   */
  checked: boolean;
  selected: boolean;
  bounds: { x: number; y: number; x2: number; y2: number } | null;
  children: UiNode[];
  parent: UiNode | null;
}

const ATTR = /([\w-]+)="([^"]*)"/g;

function parseBounds(raw: string): UiNode['bounds'] {
  const m = raw.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]), x2: Number(m[3]), y2: Number(m[4]) };
}

/**
 * Build the node tree from a page source string.
 *
 * Appium names each element after its Android class, so tag names vary; the
 * structure is what matters. Self-closing tags are leaves, `</…>` pops.
 */
export function parseHierarchy(xml: string, pkg: string): UiNode {
  const root: UiNode = {
    tag: 'root', id: '', text: '', desc: '', cls: '',
    checked: false, selected: false, bounds: null, children: [], parent: null,
  };
  const stack: UiNode[] = [root];

  const TAG = /<(\/?)([\w.$]+)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g;
  for (const m of xml.matchAll(TAG)) {
    const [, closing, tag, attrsRaw, selfClose] = m;
    if (tag === '?xml') continue;

    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const attrs: Record<string, string> = {};
    for (const a of (attrsRaw ?? '').matchAll(ATTR)) attrs[a[1]!] = a[2]!;

    const node: UiNode = {
      tag: tag!,
      id: (attrs['resource-id'] ?? '').replace(`${pkg}:id/`, ''),
      text: decode(attrs['text'] ?? ''),
      desc: decode(attrs['content-desc'] ?? ''),
      cls: attrs['class'] ?? tag!,
      checked: attrs['checked'] === 'true',
      selected: attrs['selected'] === 'true',
      bounds: parseBounds(attrs['bounds'] ?? ''),
      children: [],
      parent: stack[stack.length - 1]!,
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

const decode = (s: string) =>
  s
    // Numeric references FIRST, and they are not optional: Android writes
    // multi-line labels as `text="Add New&#10;Address"`, and leaving that
    // undecoded means the string contains a literal "&#10;" that no amount of
    // whitespace normalising will match. It cost an afternoon on Swiggy's
    // "Add New Address" tile, which the bot insisted was not on a screen that
    // was plainly showing it.
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

export function walk(node: UiNode): UiNode[] {
  const out: UiNode[] = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop()!;
    out.push(n);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return out;
}

export const find = (root: UiNode, pred: (n: UiNode) => boolean): UiNode[] =>
  walk(root).filter(pred);

/** Nearest ancestor satisfying `pred`, or null. */
export function ancestor(node: UiNode, pred: (n: UiNode) => boolean): UiNode | null {
  let cur = node.parent;
  while (cur) {
    if (pred(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

/**
 * The card a dish belongs to: walk up until the subtree also contains the
 * dish's own action control, then that subtree is the card. Bounded so a
 * failure returns null instead of climbing to the whole screen.
 */
export function cardFor(node: UiNode, hasControl: (n: UiNode) => boolean, maxUp = 8): UiNode | null {
  let cur = node.parent;
  for (let i = 0; i < maxUp && cur; i++) {
    if (walk(cur).some(hasControl)) return cur;
    cur = cur.parent;
  }
  return null;
}

/** 1-based index of `node` among all nodes sharing its resource-id, for UiSelector.instance(). */
export function instanceOf(root: UiNode, node: UiNode): number {
  return walk(root).filter((n) => n.id === node.id).indexOf(node);
}
