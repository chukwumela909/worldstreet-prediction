import { pausedPattern } from "./paused.js";

/**
 * What kind of market a bet is on — one classifier for the whole book:
 * the per-type limits on every order (routes/trades.ts), the profit-by-
 * type report (pnl.ts) and the desk's Categories page (categories.ts).
 *
 * A type is a list of words matched exactly as paused topics are
 * (paused.ts: whole words in the event title or slug, or the market
 * title), checked in TYPE_ORDER — the narrowest first, so "Bellingham
 * 7.4+ Sofascore Rating vs Valencia?" is a rating, not a match. Our own
 * markets are always "ours" (desk-priced, the desk's own limits). The
 * web keeps a copy (lib/market-types.ts) for the price it shows, fed the
 * same words from GET /markets/pricing — keep the two in step.
 *
 * Each word is also a sub-category: the Categories page pauses, stops
 * and resumes by adding or removing these words on the topic lists.
 */

export const MARKET_TYPES = ["social", "ratings", "updown", "views", "sports", "ours", "other"] as const;
export type MarketType = (typeof MARKET_TYPES)[number];

/** The types a title can match; "ours" comes from the origin, "other" is what's left. */
export type WordType = Exclude<MarketType, "ours" | "other">;

export const MARKET_TYPE_LABEL: Record<MarketType, string> = {
  social: "Social media posts",
  ratings: "Player ratings",
  updown: "Up or down prices",
  views: "Views and likes",
  sports: "Sports",
  ours: "Our own markets",
  other: "Everything else",
};

/** Narrowest first: the first type whose words match wins. */
export const TYPE_ORDER: readonly WordType[] = ["ratings", "updown", "social", "views", "sports"];

/**
 * The words each type matches. Lowercase, the topic-list format (2–40
 * letters, numbers, spaces, dots or dashes), so a Categories action can
 * put any of them straight on a topic list.
 */
export const TYPE_WORDS: Record<WordType, readonly string[]> = {
  // "Bellingham 7.4+ Sofascore Rating vs Valencia?"
  ratings: ["sofascore"],
  // "Bitcoin Up or Down - 15 minutes?", "Silver (XAGUSD) Up or Down on Nov 27?" — not
  // "15m", which also reads "15M+ units sold"
  updown: ["up or down"],
  // "Channels TV Number of X Posts Today…", "Elon Musk # tweets…",
  // "Donald Trump # Truth Social posts…"
  social: ["x posts", "tweets", "truth social posts", "posts on x"],
  // "YouTube Views of … in 19 Hours?", "How many likes for…"
  views: ["views", "likes"],
  // "Leeds vs Man Utd: Total Shots?", "Man City vs Ipswich…"
  sports: ["vs", "total shots", "goals", "corners"],
};

const PATTERNS = new Map<WordType, RegExp>(
  TYPE_ORDER.map((t) => [t, pausedPattern(TYPE_WORDS[t]) as RegExp]),
);

export interface Classifiable {
  /** "worldstreet" for our own markets; anything else is a source's. */
  origin?: string | null;
  eventTitle?: string | null;
  eventSlug?: string | null;
  marketTitle?: string | null;
}

/** The market's type; see the file comment for the rule. */
export function classifyMarket(m: Classifiable): MarketType {
  if (m.origin === "worldstreet") return "ours";
  const names = [m.eventTitle, m.eventSlug, m.marketTitle].filter((n): n is string => Boolean(n));
  for (const type of TYPE_ORDER) {
    const pattern = PATTERNS.get(type)!;
    if (names.some((n) => pattern.test(n))) return type;
  }
  return "other";
}

/** Which of a type's words a market matches — its sub-category on the Categories page. */
export function matchedWord(type: WordType, m: Classifiable): string | null {
  const names = [m.eventTitle, m.eventSlug, m.marketTitle].filter((n): n is string => Boolean(n));
  for (const word of TYPE_WORDS[type]) {
    const pattern = pausedPattern([word])!;
    if (names.some((n) => pattern.test(n))) return word;
  }
  return null;
}

/* ---------------- the counting window ---------------- */

/**
 * A count market's counting window, as its source states it — Bayse
 * writes it into the event description ("…publish from 12:00 AM -
 * 12:59 PM WAT today, November 21, 2026") or the market rules ("…today
 * (from 12:00 AM to 11:59 PM WAT, November 21, 2026)"). Epoch ms; the
 * end is the end of its stated minute. null when no window is stated.
 */
export interface CountWindow {
  startMs: number;
  endMs: number;
}

const WINDOW =
  /from\s+(\d{1,2}):(\d{2})\s*([AP])\.?M\.?\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})\s*([AP])\.?M\.?\s+(WAT|UTC|GMT)\b(?:\s+today)?,?\s+(?:on\s+)?([A-Z][a-z]+)\s+(\d{1,2}),?\s+(\d{4})/i;

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/** Hours ahead of UTC for the zones Bayse writes. */
const ZONE_OFFSET_HOURS: Record<string, number> = { WAT: 1, UTC: 0, GMT: 0 };

const to24 = (h: number, ampm: string) => (h % 12) + (ampm.toUpperCase() === "P" ? 12 : 0);

/** The first window any of these texts states; null when none does. */
export function windowFromText(...texts: (string | null | undefined)[]): CountWindow | null {
  for (const text of texts) {
    if (!text) continue;
    const m = WINDOW.exec(text);
    if (!m) continue;
    const month = MONTHS.indexOf(m[8]!.toLowerCase());
    if (month < 0) continue;
    const offsetMs = (ZONE_OFFSET_HOURS[m[7]!.toUpperCase()] ?? 0) * 3_600_000;
    const day = Date.UTC(Number(m[10]), month, Number(m[9]));
    const startMs = day + (to24(Number(m[1]), m[3]!) * 60 + Number(m[2])) * 60_000 - offsetMs;
    let endMs = day + (to24(Number(m[4]), m[6]!) * 60 + Number(m[5]) + 1) * 60_000 - offsetMs;
    // a window that wraps past midnight ends the next day
    if (endMs <= startMs) endMs += 86_400_000;
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) return { startMs, endMs };
  }
  return null;
}

/* ---------------- days ---------------- */

/** Midnight in Lagos (WAT, UTC+1) at or before `ms` — the book's day for the daily limits. */
export function startOfWatDay(ms = Date.now()): Date {
  const shifted = ms + 3_600_000;
  return new Date(shifted - (shifted % 86_400_000) - 3_600_000);
}
