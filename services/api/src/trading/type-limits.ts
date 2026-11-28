import { getStakeLevel, scaledLimit, stakeShare } from "../accounts.js";
import { ApiError } from "../errors.js";
import type { TradableEvent } from "./events.js";
import { PAYOUT_PER_SHARE_KOBO } from "./ledger.js";
import { MARKET_TYPE_LABEL, startOfWatDay, type MarketType } from "./market-types.js";
import { Position } from "./models.js";
import type { BookSettings, MarketTypeRule } from "./settings.js";

/**
 * The per-type limits on an order (settings.marketTypeRules), checked by
 * the trade route alongside the book's own — the tighter one wins:
 *
 *  - the bet window: a count market takes bets only in the first hours of
 *    the counting window it states, and one that states none takes none;
 *  - stake per bet and per customer per market (scaled by the customer's
 *    stake level, like the book's own);
 *  - stake per customer per day across the type — the brake on betting
 *    the same kind of market again and again;
 *  - the house's loss limit per market, and for the whole type today.
 *
 * Only bets stamped with a type (Position.marketType, from the deploy
 * that added types) count towards the daily limits.
 */

const naira = (kobo: number) => `₦${Math.round(kobo / 100).toLocaleString("en-US")}`;
const HOUR_MS = 3_600_000;

/** The tighter of the book's limit and the type's, where 0 means "no limit" for either. */
export function tighter(book: number, type: number): number {
  if (type <= 0) return book;
  if (book <= 0) return type;
  return Math.min(book, type);
}

/** Refuse a bet outside a count market's bet window. */
export function checkBetWindow(event: TradableEvent, type: MarketType, rule: MarketTypeRule, now = Date.now()): void {
  if (rule.betWindowHours <= 0) return;
  const label = MARKET_TYPE_LABEL[type].toLowerCase();
  const window = event.countWindow;
  if (!window) {
    // a count we can't place in time is one we can't keep honest
    throw new ApiError(
      409,
      `Betting on this market is closed — we can't tell when its count starts`,
      "MARKET_CLOSING",
      { type },
    );
  }
  const closesMs = Math.min(window.startMs + rule.betWindowHours * HOUR_MS, window.endMs);
  if (now >= closesMs) {
    throw new ApiError(
      409,
      `Betting on this market has closed — ${label} markets take bets only in the first ${rule.betWindowHours} hour${rule.betWindowHours === 1 ? "" : "s"} of the count`,
      "MARKET_CLOSING",
      { type, closesAt: new Date(closesMs).toISOString() },
    );
  }
}

/** The customer's per-bet and per-market caps on this type, at their stake level. */
export async function typeStakeCaps(
  authUserId: string,
  settings: BookSettings,
  rule: MarketTypeRule,
): Promise<{ share: number; maxStakeKobo: number; maxPerMarketKobo: number; maxDailyKobo: number }> {
  const share = stakeShare(await getStakeLevel(authUserId), settings);
  const scale = (kobo: number) => (kobo > 0 ? scaledLimit(kobo, share, settings.minStakeKobo) : 0);
  return {
    share,
    maxStakeKobo: scale(rule.maxStakeKobo),
    maxPerMarketKobo: scale(rule.maxStakePerMarketKobo),
    maxDailyKobo: scale(rule.maxDailyStakeKobo),
  };
}

/** What a customer has staked today (WAT) on markets of a type, refunded bets aside. */
export async function stakedTodayOnType(authUserId: string, type: MarketType, now = Date.now()): Promise<number> {
  const [row] = await Position.aggregate<{ staked: number }>([
    {
      $match: {
        authUserId,
        marketType: type,
        createdAt: { $gte: startOfWatDay(now) },
        status: { $ne: "voided" },
      },
    },
    { $group: { _id: null, staked: { $sum: "$stakeKobo" } } },
  ]);
  return row?.staked ?? 0;
}

/** The book's open bets on one market, by outcome: what they staked and what they'd be paid. */
interface MarketBook {
  stakes: number;
  payoutBy: Map<string, number>;
}

/** What the house loses on a market if its worst outcome wins: that outcome's payouts beyond every stake taken. */
function worstLoss(book: MarketBook): number {
  let worst = 0;
  for (const payout of book.payoutBy.values()) worst = Math.max(worst, payout - book.stakes);
  return worst;
}

async function openBooks(match: Record<string, unknown>): Promise<Map<string, MarketBook>> {
  const rows = await Position.aggregate<{ _id: { m: string; o: string }; stakes: number; payout: number }>([
    { $match: { status: "open", ...match } },
    {
      $group: {
        _id: { m: "$marketId", o: "$outcomeId" },
        stakes: { $sum: "$stakeKobo" },
        payout: { $sum: "$potentialPayoutKobo" },
      },
    },
  ]);
  const books = new Map<string, MarketBook>();
  for (const r of rows) {
    const book = books.get(r._id.m) ?? { stakes: 0, payoutBy: new Map<string, number>() };
    book.stakes += r.stakes;
    book.payoutBy.set(r._id.o, (book.payoutBy.get(r._id.o) ?? 0) + r.payout);
    books.set(r._id.m, book);
  }
  return books;
}

/** A market's book with one more bet on it. */
function withBet(book: MarketBook | undefined, outcomeId: string, stakeKobo: number, payoutKobo: number): MarketBook {
  const payoutBy = new Map(book?.payoutBy ?? []);
  payoutBy.set(outcomeId, (payoutBy.get(outcomeId) ?? 0) + payoutKobo);
  return { stakes: (book?.stakes ?? 0) + stakeKobo, payoutBy };
}

/** The house's result today on a type's settled bets: kept stakes minus payouts (negative = a loss). */
async function settledTodayOnType(type: MarketType, now: number): Promise<number> {
  const rows = await Position.aggregate<{ _id: string; stakes: number; payouts: number }>([
    { $match: { marketType: type, status: { $in: ["won", "lost"] }, settledAt: { $gte: startOfWatDay(now) } } },
    { $group: { _id: "$status", stakes: { $sum: "$stakeKobo" }, payouts: { $sum: "$potentialPayoutKobo" } } },
  ]);
  let result = 0;
  for (const r of rows) result += r.stakes - (r._id === "won" ? r.payouts : 0);
  return result;
}

/**
 * The house-loss limits for one more bet: per market of the type, and for
 * the whole type today (today's settled result plus the worst case on
 * every open bet of the type). Only a bet that adds to the loss is
 * refused; one that lowers it — the other side — always goes through.
 */
export async function checkTypeLossLimits(p: {
  type: MarketType;
  rule: MarketTypeRule;
  marketId: string;
  outcomeId: string;
  stakeKobo: number;
  priceKobo: number;
  now?: number;
}): Promise<void> {
  const { rule, type } = p;
  if (rule.maxMarketLossKobo <= 0 && rule.maxDailyLossKobo <= 0) return;
  const now = p.now ?? Date.now();
  const payout = Math.floor((p.stakeKobo / p.priceKobo) * PAYOUT_PER_SHARE_KOBO);
  const books = await openBooks({ marketType: type });
  const before = worstLoss(books.get(p.marketId) ?? { stakes: 0, payoutBy: new Map() });
  const after = worstLoss(withBet(books.get(p.marketId), p.outcomeId, p.stakeKobo, payout));
  if (after <= before) return; // it lowers the risk: never refused

  if (rule.maxMarketLossKobo > 0 && after > rule.maxMarketLossKobo) {
    throw new ApiError(409, "This market has reached its trading limit for now", "MARKET_LIMIT_REACHED", { type });
  }
  if (rule.maxDailyLossKobo > 0) {
    let openWorst = 0;
    for (const book of books.values()) openWorst += worstLoss(book);
    const settled = await settledTodayOnType(type, now);
    const lossNow = Math.max(-settled, 0) + openWorst;
    if (lossNow + (after - before) > rule.maxDailyLossKobo) {
      throw new ApiError(
        409,
        `${MARKET_TYPE_LABEL[type]} markets have reached today's limit — they open again tomorrow`,
        "TYPE_LIMIT_REACHED",
        { type, limitKobo: rule.maxDailyLossKobo },
      );
    }
  }
}

/** The refusal for a stake over a type's daily cap, with what's left. */
export function dailyLimitError(type: MarketType, stakedKobo: number, capKobo: number, minStakeKobo: number): ApiError {
  const left = Math.max(capKobo - stakedKobo, 0);
  const label = MARKET_TYPE_LABEL[type].toLowerCase();
  return new ApiError(
    409,
    left >= minStakeKobo
      ? `You can stake up to ${naira(capKobo)} a day on ${label} markets — ${naira(left)} more today`
      : `You've reached today's limit on ${label} markets (${naira(capKobo)}) — it resets at midnight`,
    "DAILY_TYPE_LIMIT",
    { type, stakedKobo, maxKobo: capKobo },
  );
}
