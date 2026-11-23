import { boundForMasking, nameMasker } from "@/lib/chatLabels/transcript";
import { scrubForModel } from "@/lib/competitors/customerVoice";
import { metaNotice } from "@/lib/meta/pageNotices";
import { clip as clipWellFormed } from "./clip";
import { IBAN, LINK } from "./lint";
import { CUSTOMER_ATTACHMENT_NOTE, OWNER_ATTACHMENT_NOTE } from "./notes";
import type { ClassifiedRow } from "./sources";

/**
 * From one chat's classified rows to what the model is asked about: the owner's unexamined lines
 * grouped into sittings (unseenSessions), and each sitting as a numbered, masked excerpt of the
 * chat (buildWindow).
 *
 * A sitting, not a message, is the unit: the owner answers in fragments („არა რატო“ / „მზის
 * პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ“ / „თუ შუქი არ იქნება…“), and one call per sitting
 * is about half the calls of one per reply.
 *
 * The excerpt is built by index over ALL the chat's rows. The chat-labels transcript
 * (lib/chatLabels/transcript.ts buildChatState) keeps a chat's head and tail and would cut the
 * owner's lines out of the middle of a long one.
 *
 * Pure: rows in, sittings and lines out.
 */

/** Owner rows further apart than this are two sittings. */
export const SESSION_GAP_MS = 20 * 60_000;
/** A sitting is examined once the owner has typed nothing newer for this long. */
export const SESSION_QUIET_MS = 20 * 60_000;
/** A sitting of more rows is cut here: the model's answer has to cite every line. */
export const SESSION_MAX_ROWS = 15;
/** The chat's opening lines go with every excerpt: the ad greeting says which product the chat is about. */
export const WINDOW_HEAD = 3;
export const WINDOW_BEFORE = 14;
export const WINDOW_AFTER = 6;
/** No line takes more than this; a pasted wall of text keeps its start. */
export const MAX_LINE_CHARS = 600;

export type Session = {
  conversationId: string;
  /** Message id of the sitting's first owner row: the key of its scan row (bot_lesson_scan.turnKey). */
  turnKey: string;
  ownerMessageIds: string[];
  firstAt: Date;
  lastAt: Date;
  /** Quiet for SESSION_QUIET_MS: it may be examined now. */
  ready: boolean;
};

/**
 * The sittings still to examine in one chat, oldest first: its owner rows that no scan covers yet
 * (`consumed`), cut where two of them are more than 20 minutes apart or after 15 rows.
 *
 * Per message, not per time: a Message row has no arrival time and an owner reply can reach the
 * database late (through the sync, 25–50 minutes late during the nightly walk) with an older
 * createdTime than rows already examined. Such a row is simply an owner row no scan covers, so it
 * forms a sitting of its own, and the lines examined before it are its context.
 */
export function unseenSessions(
  rows: readonly ClassifiedRow[],
  consumed: ReadonlySet<string>,
  now: Date,
  opts: { since?: Date } = {},
): Session[] {
  const since = opts.since?.getTime() ?? Number.NEGATIVE_INFINITY;
  const open = rows.filter((row) => row.kind === "owner" && !consumed.has(row.messageId) && row.createdTime.getTime() >= since);
  const sessions: Session[] = [];
  let current: ClassifiedRow[] = [];
  const close = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    sessions.push({
      conversationId: first.conversationId,
      turnKey: first.messageId,
      ownerMessageIds: current.map((row) => row.messageId),
      firstAt: first.createdTime,
      lastAt: last.createdTime,
      ready: now.getTime() - last.createdTime.getTime() >= SESSION_QUIET_MS,
    });
    current = [];
  };
  for (const row of open) {
    const last = current[current.length - 1];
    if (last && (row.createdTime.getTime() - last.createdTime.getTime() > SESSION_GAP_MS || current.length >= SESSION_MAX_ROWS)) close();
    current.push(row);
  }
  close();
  return sessions;
}

// ─── Masking ─────────────────────────────────────────────────────────────────────────────

/** scrubForModel's own e-mail shape, applied first: the link rule below would otherwise take the address's domain for a link. */
const EMAIL_ALL = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const LINK_ALL = new RegExp(LINK.source, "gi");
const IBAN_ALL = new RegExp(IBAN.source, "gi");
/** 13 to 19 digits, in groups or not: a bank card number. */
const CARD_ALL = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What a text looks like before it leaves for the model, for one chat:
 *   links → "[link]" (a link copied from a chat cannot be checked, and the bot never sends one);
 *   a Georgian IBAN → "[bank account]" and a card-length digit run → "[card number]", before the
 *     phone rule, which alone would leave the IBAN's "GE29NB" prefix standing;
 *   phone numbers and e-mails → scrubForModel's "[number]" / "[email]" (the shop's own number too:
 *     a lesson may not hold a phone number anyway);
 *   the delivery addresses of the chat's orders → "[address]", where they are written as saved;
 *   the customer's names (profile name, names orders were booked under) → "[customer]".
 * A street the customer typed that no order saved is not recognised: an address has no fixed form.
 */
export function maskerFor(ctx: {
  names?: readonly (string | null | undefined)[];
  addresses?: readonly (string | null | undefined)[];
}): (text: string) => string {
  const maskNames = nameMasker(ctx.names ?? []);
  const addresses = (ctx.addresses ?? [])
    .map((address) => (address ?? "").trim())
    .filter((address) => [...address].length >= 6)
    .sort((a, b) => b.length - a.length)
    .map((address) => new RegExp(address.split(/\s+/).map(escapeRegExp).join("\\s+"), "giu"));
  return (text) => {
    let out = text
      .replace(EMAIL_ALL, "[email]")
      .replace(LINK_ALL, "[link]")
      .replace(IBAN_ALL, "[bank account]")
      .replace(CARD_ALL, "[card number]");
    out = scrubForModel(out) ?? "";
    for (const address of addresses) out = out.replace(address, "[address]");
    return maskNames(out);
  };
}

// ─── Products named in an excerpt ────────────────────────────────────────────────────────

/** What a catalog product is recognised by in a chat. */
export type ProductNeedles = {
  sku: string;
  /**
   * The product a mention counts as: itself, or for an offer the product it is built around (the
   * camera + card kit counts as the camera), so naming both is naming one.
   */
  family: string;
  /** Only ever part of an offer (the memory card): naming it tells no two cameras apart. */
  accessory: boolean;
  /** name, nameKa and aliases. */
  names: readonly string[];
};

const tokensOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const stemOf = (token: string) => [...token].slice(0, 5).join("");
const FINAL_VOWEL = /[აეიოუ]$/u;

/** A needle as stems, and whether one word of it is all there is. */
type Needle = { family: string; stems: string[]; single: string | null };

function needlesOf(product: ProductNeedles): Needle[] {
  const texts = new Set<string>();
  for (const name of product.names) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    texts.add(trimmed);
    // "WiFi კამერა (ორლინზიანი, 360°)" is said as "WiFi კამერა".
    const bare = trimmed.replace(/\([^)]*\)/g, " ").trim();
    if (bare) texts.add(bare);
  }
  const needles: Needle[] = [];
  for (const text of texts) {
    const tokens = tokensOf(text);
    if (tokens.length === 0) continue;
    // One short word („მზე“, "4G", "ups") is part of too many other words and names.
    if (tokens.length === 1 && [...tokens[0]!].length < 4) continue;
    needles.push({ family: product.family, stems: tokens.map(stemOf), single: tokens.length === 1 ? tokens[0]! : null });
  }
  return needles;
}

function containsRun(haystack: readonly string[], run: readonly string[]): boolean {
  outer: for (let i = 0; i + run.length <= haystack.length; i++) {
    for (let j = 0; j < run.length; j++) if (haystack[i + j] !== run[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * The products an excerpt names, as family skus, sorted. A product is named by its "(sku=…)" in a
 * photo label, or by one of its names or aliases written out — compared by word stems, so
 * „მზის პანელის გარეშე“ still names the solar camera. A name another product's name contains
 * ("4G კამერა" inside "მზის პანელიანი 4G კამერა") names neither and is not used.
 *
 * Leans towards naming too many: more than one named product only makes a lesson wait for the
 * owner, while a missed second camera could file a lesson under the wrong one.
 */
export function productsNamedIn(texts: readonly string[], products: readonly ProductNeedles[]): string[] {
  const cameras = products.filter((product) => !product.accessory);
  const all = cameras.flatMap(needlesOf);
  const usable = all.filter((needle) => !all.some((other) => other.family !== needle.family && containsRun(other.stems, needle.stems)));
  const named = new Set<string>();
  for (const text of texts) {
    const lower = text.toLowerCase();
    for (const product of cameras) {
      const sku = product.sku.toLowerCase();
      if (lower.includes(`sku=${sku})`) || lower.includes(`{sku: ${sku}}`)) named.add(product.family);
    }
    const tokens = tokensOf(text);
    const stems = tokens.map(stemOf);
    for (const needle of usable) {
      if (named.has(needle.family)) continue;
      if (needle.single !== null) {
        // One word: the whole word, give or take its case ending, not just its first letters.
        const base = [...needle.single].length > 4 ? needle.single.replace(FINAL_VOWEL, "") : needle.single;
        if (tokens.some((token) => token.startsWith(base))) named.add(needle.family);
      } else if (containsRun(stems, needle.stems)) {
        named.add(needle.family);
      }
    }
  }
  return [...named].sort();
}

// ─── The excerpt ─────────────────────────────────────────────────────────────────────────

export type WindowLine = {
  /** 1-based, consecutive within the excerpt: what the model cites. */
  n: number;
  who: "customer" | "bot" | "owner" | "note";
  text: string;
  /** An owner line of this sitting: the only lines a lesson may be taken from. */
  target: boolean;
  /** The stored message behind the line; null for a note the excerpt itself adds. */
  messageId: string | null;
};

export type TurnWindow = { conversationId: string; lines: WindowLine[]; productsNamed: string[] };

/** The text the webhook stores for a customer message without any (attachmentPlaceholder in lib/bot/webhookInbox.ts). */
const CUSTOMER_PLACEHOLDER = /^\[მომხმარებელმა (?:გამოგზავნა|გააზიარა)/u;
const MEDIA_LABEL = /^\[(photo|video)\] ([\s\S]*)$/u;

/** What a row is in the excerpt, before any text of it goes through a mask: only the lines picked for the window are masked (R2-LEARN-4). */
type Shape = Omit<WindowLine, "n" | "text"> & { text: (mask: (text: string) => string) => string };

/** No text longer than this goes into the masks, and a longer one is cut at a gap (boundForMasking): their patterns are quadratic on a long run. */
export const MAX_MASKED_CHARS = 2_000;

/**
 * A row as the excerpt would show it, or null when it shows nothing (an empty bot row, a notice of
 * Meta's that carries no note). Nothing here reads the text through a mask, so a whole chat can be
 * shaped cheaply and only the picked rows rendered: the old code masked EVERY row of a chat before it
 * picked the 24 it shows, and a 20,000-character message without spaces cost one to two seconds of the
 * process each time, for every sitting of that chat (R2-LEARN-4).
 */
function shapeRow(row: ClassifiedRow, targets: ReadonlySet<string>): Shape | null {
  const raw = (row.messageText ?? "").trim();
  // Cut so that an emoji is never left in half: a lone surrogate is refused by Postgres in the scan row's items.
  const clip = (text: string) => (text.length > MAX_LINE_CHARS ? `${clipWellFormed(text, MAX_LINE_CHARS)}…` : text);
  /** The text bounded first (the masks are slow on a long one), then masked, then cut to the length of a line. */
  const masked = (mask: (text: string) => string) => {
    const bounded = boundForMasking(raw, MAX_MASKED_CHARS);
    const line = clip(mask(bounded.text));
    return bounded.cut && !line.endsWith("…") ? `${line}…` : line;
  };
  const note = (text: (mask: (text: string) => string) => string): Shape => ({ who: "note", text, target: false, messageId: row.messageId });
  switch (row.kind) {
    case "customer":
      if (!raw || CUSTOMER_PLACEHOLDER.test(raw)) return note(() => CUSTOMER_ATTACHMENT_NOTE);
      return { who: "customer", text: masked, target: false, messageId: row.messageId };
    case "bot":
      return raw ? { who: "bot", text: masked, target: false, messageId: row.messageId } : null;
    case "owner":
      return { who: "owner", text: masked, target: targets.has(row.messageId), messageId: row.messageId };
    case "attachment":
      return note(() => OWNER_ATTACHMENT_NOTE);
    case "notice": {
      const known = metaNotice(raw);
      if (known) return known.note === null ? null : note(() => known.note!);
      return note(() => "[a notice written by Meta]");
    }
    case "automation": {
      const label = MEDIA_LABEL.exec(row.messageText ?? "");
      if (label) return note(() => `[the shop sent a ${label[1]}: ${clip(label[2]!.trim())}]`);
      return note((mask) => `[automatic message] ${masked(mask)}`);
    }
    case "broadcast":
      return note((mask) => `[a message the shop sent to many customers] ${masked(mask)}`);
  }
}

/**
 * One sitting as the model sees it: the chat's first 3 lines, the 14 lines before the sitting's
 * first owner line and the 6 after its last, numbered from 1. Every text is masked; lines the
 * sitting examines carry `target`. Notes stand in for what is not anybody's typed words.
 */
export function buildWindow(
  rows: readonly ClassifiedRow[],
  session: Session,
  opts: {
    mask: (text: string) => string;
    products?: readonly ProductNeedles[];
    head?: number;
    before?: number;
    after?: number;
  },
): TurnWindow {
  const targets = new Set(session.ownerMessageIds);
  const shaped = rows.flatMap((row) => {
    const shape = shapeRow(row, targets);
    return shape ? [shape] : [];
  });
  const first = shaped.findIndex((line) => line.target);
  let last = first;
  for (let i = shaped.length - 1; i > first; i--) {
    if (shaped[i]!.target) {
      last = i;
      break;
    }
  }
  const head = opts.head ?? WINDOW_HEAD;
  const from = first < 0 ? 0 : Math.max(0, first - (opts.before ?? WINDOW_BEFORE));
  const to = first < 0 ? -1 : Math.min(shaped.length - 1, last + (opts.after ?? WINDOW_AFTER));
  const picked: Shape[] = [];
  if (first >= 0) {
    const headEnd = Math.min(head, from);
    picked.push(...shaped.slice(0, headEnd));
    if (from > headEnd) {
      const skipped = from - headEnd;
      picked.push({ who: "note", text: () => `[${skipped} earlier message${skipped === 1 ? "" : "s"} left out]`, target: false, messageId: null });
    }
    picked.push(...shaped.slice(from, to + 1));
  }
  // Only now do the texts go through the masks.
  const lines = picked.map((line, index) => ({ n: index + 1, who: line.who, text: line.text(opts.mask), target: line.target, messageId: line.messageId }));
  return {
    conversationId: session.conversationId,
    lines,
    productsNamed: productsNamedIn(lines.map((line) => line.text), opts.products ?? []),
  };
}
