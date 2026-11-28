import { unstable_cache } from "next/cache";
import { API_BASE } from "@/lib/auth-config";
import { DEFAULT_MAX_STAKE_KOBO, DEFAULT_MIN_STAKE_KOBO } from "@/lib/book";
import type { MarketTypesFeed } from "@/lib/market-types";

/**
 * The book's pricing parameters, read from the API — the one place they
 * are set (an admin edits them on the API's Settings; it publishes them
 * at GET /v1/markets/pricing, public, no auth). Server-only: the root
 * layout loads this and hands it to client components through
 * <BookPricingProvider> (components/book-pricing.tsx).
 *
 * `null` when the API isn't configured (no NEXT_PUBLIC_API_URL) or
 * answers non-2xx — an API deployed before this endpoint existed answers
 * 404. Null reads as "international trading off": Polymarket markets
 * stay display-only mirrors and the stake limits fall back to the API's
 * defaults.
 */
export interface BookPricing {
  /** The admin switch: international (Polymarket) markets take orders. */
  internationalTrading: boolean;
  /**
   * Basis points of a ₦100 share added to Polymarket's price on each
   * side (300 = 3 points: 60% sells at ₦63) — see lib/book.ts.
   */
  polymarketSpreadBps: number;
  /**
   * Basis points added to Bayse's price on every Local (Bayse) outcome
   * (200 = 2 points: 60% sells at ₦62). 0 from an API that predates it —
   * Bayse markets then sell at Bayse's own price, as that API charges.
   * Our own markets never take it: the desk prices them.
   */
  localSpreadBps: number;
  /**
   * The auto-adjusting spread: the side of a market the house stands to
   * lose on rises 1 point per this much at risk, kobo, with no cap; 0 =
   * off (or an API that predates it). The API works out each outcome's
   * rise; the web reads it from GET /v1/markets/rises
   * (lib/use-market-rises.ts).
   */
  autoSpreadStepKobo: number;
  /**
   * The highest price the book sells a share at, kobo; 0 = no limit (or
   * an older API). A side quoted above it is almost decided and not on
   * sale (lib/book.ts isNearCertain).
   */
  maxQuoteKobo: number;
  /**
   * The desk's paused topics ("bitcoin", "btc"): matching markets take
   * no bets and are hidden (lib/paused.ts). [] from an older API.
   */
  pausedTopics: string[];
  /**
   * The types the book prices apart (lib/market-types.ts): their words,
   * extra spread, per-bet cap and bet window. null from an older API —
   * every market is then "other", with no extra.
   */
  marketTypes: MarketTypesFeed | null;
  /** Smallest stake one order may carry, kobo. */
  minStakeKobo: number;
  /** Largest stake one order may carry, kobo. */
  maxStakeKobo: number;
}

const FETCH_TIMEOUT_MS = 2_500;
/** A spread past this would price every share at the ceiling. */
const MAX_SPREAD_BPS = 9_900;

/**
 * Last good answer this server instance saw, kept through network blips
 * and malformed bodies. A definite non-2xx answer clears it.
 */
let lastGood: BookPricing | null = null;

const isKobo = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

const isSpread = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_SPREAD_BPS;

const isCount = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

/** A record of numbers from the feed, each checked; anything else dropped. */
function numbers(v: unknown, max: number): Record<string, number> {
  if (typeof v !== "object" || v === null) return {};
  return Object.fromEntries(Object.entries(v).filter(([, n]) => isCount(n, max))) as Record<string, number>;
}

/** The feed's `marketTypes`, or null when it's missing or malformed. */
function parseMarketTypes(v: unknown): MarketTypesFeed | null {
  if (typeof v !== "object" || v === null) return null;
  const d = v as Record<string, unknown>;
  if (!Array.isArray(d.order) || typeof d.words !== "object" || d.words === null) return null;
  const order = d.order.filter((t): t is string => typeof t === "string");
  const words = Object.fromEntries(
    Object.entries(d.words as Record<string, unknown>).map(([type, list]) => [
      type,
      Array.isArray(list) ? list.filter((w): w is string => typeof w === "string" && w.trim() !== "") : [],
    ]),
  );
  return {
    order,
    words,
    extraSpreadBps: numbers(d.extraSpreadBps, MAX_SPREAD_BPS),
    maxStakeKobo: numbers(d.maxStakeKobo, Number.MAX_SAFE_INTEGER),
    betWindowHours: numbers(d.betWindowHours, 24),
  };
}

/** The API's `data`, or null when it doesn't carry a usable spread. */
function parsePricing(data: unknown): BookPricing | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  const bps = d.polymarketSpreadBps;
  if (!isSpread(bps)) return null;
  let minStakeKobo = isKobo(d.minStakeKobo) ? d.minStakeKobo : DEFAULT_MIN_STAKE_KOBO;
  let maxStakeKobo = isKobo(d.maxStakeKobo) ? d.maxStakeKobo : DEFAULT_MAX_STAKE_KOBO;
  if (minStakeKobo > maxStakeKobo) {
    minStakeKobo = DEFAULT_MIN_STAKE_KOBO;
    maxStakeKobo = DEFAULT_MAX_STAKE_KOBO;
  }
  return {
    // only an explicit `true` opens the book — absent or anything else is off
    internationalTrading: d.internationalTrading === true,
    polymarketSpreadBps: bps,
    // optional — an older API sends none of these, and 0 is what it charges
    localSpreadBps: isSpread(d.localSpreadBps) ? d.localSpreadBps : 0,
    autoSpreadStepKobo: isKobo(d.autoSpreadStepKobo) ? d.autoSpreadStepKobo : 0,
    maxQuoteKobo: isKobo(d.maxQuoteKobo) ? d.maxQuoteKobo : 0,
    pausedTopics: Array.isArray(d.pausedTopics)
      ? d.pausedTopics.filter((t): t is string => typeof t === "string" && t.trim() !== "")
      : [],
    marketTypes: parseMarketTypes(d.marketTypes),
    minStakeKobo,
    maxStakeKobo,
  };
}

async function fetchPricing(): Promise<BookPricing | null> {
  try {
    const res = await fetch(`${API_BASE}/v1/markets/pricing`, {
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      // the API answered, and not with pricing (an older deploy 404s):
      // that's "off", not a blip to ride out
      lastGood = null;
      return null;
    }
    const body = (await res.json()) as { data?: unknown } | null;
    const pricing = parsePricing(body?.data);
    if (!pricing) return lastGood;
    lastGood = pricing;
    return pricing;
  } catch {
    // timeout, network error, or a body that isn't JSON
    return lastGood;
  }
}

/**
 * Cached for a minute and served stale while it refreshes, so the root
 * layout never waits on the API once it has answered once, and an
 * admin's change reaches new page loads within about a minute — no
 * rebuild. (That revalidate also makes prerendered pages regenerate on
 * the same minute, which is how the switch reaches them.) A failed read
 * is cached too (as the last good value, or null), never retried on
 * every request, which would hold every page behind the timeout.
 */
const getCachedPricing = unstable_cache(
  fetchPricing,
  // a new key whenever the shape changes (v3: the Local spread and the
  // auto-adjusting spread), so a cached entry of an old shape is never served
  ["book-pricing-v7", API_BASE],
  { revalidate: 60, tags: ["book-pricing"] },
);

/** The API's pricing, or null — at once, with no cache entry, when no API is configured. */
export async function getBookPricing(): Promise<BookPricing | null> {
  if (!API_BASE) return null; // API not wired in this environment
  return getCachedPricing();
}
