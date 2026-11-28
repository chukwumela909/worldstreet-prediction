/**
 * Market types on the web — the copy of services/api/src/trading/
 * market-types.ts the price and the closing time need. Keep the two in
 * step: the API decides a market's type from words in its titles, adds
 * that type's extra spread to the price and caps its stakes, and stops
 * a count market a few hours into its count. It publishes the words, the
 * order they're tried in and each type's numbers at GET
 * /v1/markets/pricing (`marketTypes`), so only the rule lives here.
 *
 * Pure — no server imports — so client components (the bet slip, via
 * lib/book.ts) and the server's Bayse loader (lib/bayse.ts) share it.
 */

/** Every type, in the order the desk lists them (the API's MARKET_TYPES). */
export const MARKET_TYPES = ["social", "ratings", "updown", "views", "sports", "ours", "other"] as const;

/** The desk's names for them — the API's MARKET_TYPE_LABEL. */
export const MARKET_TYPE_LABEL: Record<string, string> = {
  social: "Social media posts",
  ratings: "Player ratings",
  updown: "Up or down prices",
  views: "Views and likes",
  sports: "Sports",
  ours: "Our own markets",
  other: "Everything else",
};

/** One line on what each type is, for the desk. */
export const MARKET_TYPE_HINT: Record<string, string> = {
  social: "“Number of X posts by 1PM”, tweets, Truth Social posts — counts anyone can watch live.",
  ratings: "Sofascore player ratings.",
  updown: "“Bitcoin Up or Down – 15 minutes”, daily up/down prices.",
  views: "YouTube views and likes counts.",
  sports: "Match results, goals, shots, corners.",
  ours: "Markets the desk creates and prices itself.",
  other: "Politics, entertainment, finance and the rest.",
};

/** What the pricing feed publishes about types; absent from an older API. */
export interface MarketTypesFeed {
  /** Types tried in this order — the narrowest first. */
  order: string[];
  /** Each type's words, lowercase, matched as whole words. */
  words: Record<string, string[]>;
  /** Extra basis points on the base margin, by type. */
  extraSpreadBps: Record<string, number>;
  /** Per-bet stake cap by type, kobo; 0 = only the book's own. */
  maxStakeKobo: Record<string, number>;
  /** Count markets take bets only this many hours into their count; 0 = no window. */
  betWindowHours: Record<string, number>;
}

/** The fields a market's type is read from. */
export interface Typed {
  source?: string;
  title?: string;
  slug?: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Words as one whole-word, case-blind pattern (a slug's dashes count as
 * spaces); null for none. The same rule as the paused topics.
 */
export function topicPattern(topics: readonly string[]): RegExp | null {
  const words = topics.map((t) => t.trim()).filter(Boolean);
  if (words.length === 0) return null;
  const alts = words.map((w) => escape(w).replace(/ /g, "[\\s-]+"));
  return new RegExp(`(^|[^a-z0-9])(${alts.join("|")})($|[^a-z0-9])`, "i");
}

/** The market's type: "ours" for our own, else the first type whose words match, else "other". */
export function marketTypeOf(feed: MarketTypesFeed | null | undefined, event: Typed, marketTitle?: string): string {
  if (event.source === "worldstreet") return "ours";
  if (!feed) return "other";
  const names = [event.title, event.slug, marketTitle].filter((n): n is string => Boolean(n));
  for (const type of feed.order) {
    const pattern = topicPattern(feed.words[type] ?? []);
    if (pattern && names.some((n) => pattern.test(n))) return type;
  }
  return "other";
}

/* ---------------- the counting window ---------------- */

/** A count market's counting window, epoch ms. */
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
const ZONE_OFFSET_HOURS: Record<string, number> = { WAT: 1, UTC: 0, GMT: 0 };
const to24 = (h: number, ampm: string) => (h % 12) + (ampm.toUpperCase() === "P" ? 12 : 0);

/**
 * The first counting window any of these texts states ("…from 12:00 AM -
 * 12:59 PM WAT today, November 21, 2026"); null when none does. The end
 * is the end of its stated minute.
 */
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
    if (endMs <= startMs) endMs += 86_400_000;
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) return { startMs, endMs };
  }
  return null;
}

/**
 * When betting on a market stops, from its count: the count's end, or
 * sooner for a type with a bet window. `null` — no bets at all — for a
 * type with a window whose market states no count (the API refuses
 * those); undefined when the count doesn't limit it.
 */
export function countClose(
  feed: MarketTypesFeed | null | undefined,
  type: string,
  window: CountWindow | null,
): number | null | undefined {
  const hours = feed?.betWindowHours[type] ?? 0;
  if (hours > 0) {
    if (!window) return null;
    return Math.min(window.startMs + hours * 3_600_000, window.endMs);
  }
  return window ? window.endMs : undefined;
}
