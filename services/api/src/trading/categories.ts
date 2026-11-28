import { fetchOpenBayseEvents } from "./bayse.js";
import {
  classifyMarket,
  MARKET_TYPE_LABEL,
  MARKET_TYPES,
  matchedWord,
  startOfWatDay,
  TYPE_ORDER,
  TYPE_WORDS,
  type Classifiable,
  type MarketType,
  type WordType,
} from "./market-types.js";
import { Position, WorldstreetEvent } from "./models.js";
import { isPausedMarket } from "./paused.js";
import { getBookSettings } from "./settings.js";

/**
 * The desk's Categories page: every market type, each split into its
 * words (market-types.ts), most popular first — with what's open on it
 * now, today's betting, the last week's result, and whether the desk has
 * paused or stopped it.
 *
 * A row's buttons act on the topic lists only (pausedTopics = close and
 * refund, stoppedTopics = no new bets), through PUT /admin/settings, so
 * this page and Market controls read and write one state and the order
 * route's checks don't change. A type row's words are all its
 * sub-categories' words; "ours" and "other" have no words and no buttons.
 */

export type CategoryState = "live" | "stopped" | "paused" | "partly";

export interface CategoryStats {
  /** Open events on the source (Bayse) or ours, now. null when Bayse's list couldn't be read. */
  openMarkets: number | null;
  /** Of those, how many a paused topic hides / a stopped topic shuts — by any word on the lists. */
  pausedMarkets: number | null;
  stoppedMarkets: number | null;
  /** Bets placed today (WAT) and their stakes, refunds aside. */
  betsToday: number;
  stakedTodayKobo: number;
  /** Bets placed in the last 7 days. */
  bets7d: number;
  staked7dKobo: number;
  /** Kept stakes − payouts on bets settled in the last 7 days. Positive = the house made money. */
  house7dKobo: number;
}

export interface CategoryRow extends CategoryStats {
  /** "social", or "social:tweets" for a sub-category. */
  key: string;
  type: MarketType;
  label: string;
  /** The words a button adds to, or removes from, the topic lists. Empty = no buttons. */
  words: string[];
  /** From the row's own words: all paused, all stopped (or paused), some, or none. */
  state: CategoryState;
  subs: CategoryRow[];
}

export interface CategoriesView {
  rows: CategoryRow[];
  /** The words on each list now, for the page's buttons. */
  pausedTopics: string[];
  stoppedTopics: string[];
  /** When Bayse's open list was read; null when it couldn't be. */
  openListAt: string | null;
}

const DAY_MS = 86_400_000;

const blank = (): CategoryStats => ({
  openMarkets: 0,
  pausedMarkets: 0,
  stoppedMarkets: 0,
  betsToday: 0,
  stakedTodayKobo: 0,
  bets7d: 0,
  staked7dKobo: 0,
  house7dKobo: 0,
});

/** A row's state from its own words on the two lists. */
export function rowState(words: readonly string[], paused: readonly string[], stopped: readonly string[]): CategoryState {
  if (words.length === 0) return "live";
  const p = new Set(paused.map((t) => t.trim().toLowerCase()));
  const s = new Set(stopped.map((t) => t.trim().toLowerCase()));
  const nPaused = words.filter((w) => p.has(w)).length;
  const nShut = words.filter((w) => p.has(w) || s.has(w)).length;
  if (nPaused === words.length) return "paused";
  if (nShut === words.length) return "stopped";
  return nShut > 0 ? "partly" : "live";
}

/** The type and sub-category word of anything with titles. */
function place(m: Classifiable & { marketType?: string | null | undefined }): { type: MarketType; word: string | null } {
  const type = (MARKET_TYPES as readonly string[]).includes(m.marketType ?? "")
    ? (m.marketType as MarketType)
    : classifyMarket(m);
  const word = (TYPE_ORDER as readonly string[]).includes(type) ? matchedWord(type as WordType, m) : null;
  return { type, word };
}

/** An open event's place: the narrowest type any of its markets has. */
function placeEvent(e: { title: string; slug: string; marketTitles: string[] }): { type: MarketType; word: string | null } {
  const names = e.marketTitles.length > 0 ? e.marketTitles : [null];
  let best: { type: MarketType; word: string | null } | null = null;
  const rank = (t: MarketType) => {
    const i = (TYPE_ORDER as readonly string[]).indexOf(t);
    return i < 0 ? TYPE_ORDER.length : i;
  };
  for (const marketTitle of names) {
    const p = place({ eventTitle: e.title, eventSlug: e.slug, marketTitle });
    if (!best || rank(p.type) < rank(best.type)) best = p;
  }
  return best!;
}

export async function getCategories(now = Date.now()): Promise<CategoriesView> {
  const since7 = new Date(now - 7 * DAY_MS);
  const today = startOfWatDay(now);
  const [settings, open, ours, ourIds, recent] = await Promise.all([
    getBookSettings(),
    fetchOpenBayseEvents(),
    WorldstreetEvent.find({ status: "open" }, { eventId: 1, title: 1, slug: 1 }).lean(),
    WorldstreetEvent.distinct("eventId"),
    Position.find(
      { $or: [{ createdAt: { $gte: since7 } }, { settledAt: { $gte: since7 } }] },
      {
        status: 1,
        stakeKobo: 1,
        potentialPayoutKobo: 1,
        createdAt: 1,
        settledAt: 1,
        eventId: 1,
        eventTitle: 1,
        eventSlug: 1,
        marketTitle: 1,
        marketType: 1,
      },
    ).lean(),
  ]);
  const ourSet = new Set<string>(ourIds);

  // type → (word or "" for the type itself) → stats
  const stats = new Map<MarketType, Map<string, CategoryStats>>(MARKET_TYPES.map((t) => [t, new Map()]));
  const bump = (type: MarketType, word: string | null, f: (s: CategoryStats) => void) => {
    const byWord = stats.get(type)!;
    for (const key of word ? ["", word] : [""]) {
      const s = byWord.get(key) ?? blank();
      f(s);
      byWord.set(key, s);
    }
  };

  // what's open now
  const openKnown = open !== null;
  for (const e of open ?? []) {
    const { type, word } = placeEvent(e);
    const names = [e.title, e.slug, ...e.marketTitles];
    const paused = isPausedMarket(settings.pausedTopics, ...names);
    const stopped = !paused && isPausedMarket(settings.stoppedTopics, ...names);
    bump(type, word, (s) => {
      s.openMarkets! += 1;
      if (paused) s.pausedMarkets! += 1;
      if (stopped) s.stoppedMarkets! += 1;
    });
  }
  for (const e of ours) bump("ours", null, (s) => (s.openMarkets! += 1));

  // the last week's betting
  for (const p of recent) {
    const { type, word } = place({
      origin: ourSet.has(p.eventId) ? "worldstreet" : null,
      eventTitle: p.eventTitle,
      eventSlug: p.eventSlug,
      marketTitle: p.marketTitle,
      marketType: p.marketType,
    });
    const placed = p.createdAt?.getTime() ?? 0;
    const settled = p.settledAt?.getTime() ?? 0;
    bump(type, word, (s) => {
      if (placed >= since7.getTime() && p.status !== "voided") {
        s.bets7d += 1;
        s.staked7dKobo += p.stakeKobo;
        if (placed >= today.getTime()) {
          s.betsToday += 1;
          s.stakedTodayKobo += p.stakeKobo;
        }
      }
      if (settled >= since7.getTime() && (p.status === "won" || p.status === "lost")) {
        s.house7dKobo += p.stakeKobo - (p.status === "won" ? p.potentialPayoutKobo : 0);
      }
    });
  }

  const unknownOpen = (s: CategoryStats, type: MarketType): CategoryStats =>
    openKnown || type === "ours" ? s : { ...s, openMarkets: null, pausedMarkets: null, stoppedMarkets: null };
  const popular = (a: CategoryRow, b: CategoryRow) =>
    b.bets7d - a.bets7d || (b.openMarkets ?? 0) - (a.openMarkets ?? 0) || a.label.localeCompare(b.label);

  const rows: CategoryRow[] = MARKET_TYPES.map((type) => {
    const byWord = stats.get(type)!;
    const words = (TYPE_ORDER as readonly string[]).includes(type) ? [...TYPE_WORDS[type as WordType]] : [];
    const subs = words
      .map((word) => ({
        ...unknownOpen(byWord.get(word) ?? blank(), type),
        key: `${type}:${word}`,
        type,
        label: word,
        words: [word],
        state: rowState([word], settings.pausedTopics, settings.stoppedTopics),
        subs: [],
      }))
      .sort(popular);
    return {
      ...unknownOpen(byWord.get("") ?? blank(), type),
      key: type,
      type,
      label: MARKET_TYPE_LABEL[type],
      words,
      state: rowState(words, settings.pausedTopics, settings.stoppedTopics),
      subs,
    };
  }).sort(popular);

  return {
    rows,
    pausedTopics: settings.pausedTopics,
    stoppedTopics: settings.stoppedTopics,
    openListAt: openKnown ? new Date().toISOString() : null,
  };
}
