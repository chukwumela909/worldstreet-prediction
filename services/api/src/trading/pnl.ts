import { User } from "../models.js";
import { classifyMarket, MARKET_TYPE_LABEL, MARKET_TYPES, type MarketType } from "./market-types.js";
import { Position, WorldstreetEvent } from "./models.js";

/**
 * What the book has actually made or lost — finished markets only.
 *
 * The risk numbers (trading/risk.ts) are about open bets: what COULD be
 * owed. This is the other half: on every settled position, the house kept
 * the stake of a losing bet and paid ₦100/share on a winning one (its
 * potentialPayoutKobo — exactly what settlement credits), while a voided
 * bet was refunded and moves nothing. So:
 *
 *   profit = stakes on won + lost positions − payouts on won positions
 *
 * Split by book (Local vs international — Polymarket's ids are all
 * digits, ours and Bayse's are UUIDs) and over three windows by the time
 * each position settled.
 */

export interface PnlFigures {
  /** Stakes on settled won + lost positions — what came in. */
  stakesKobo: number;
  /** ₦100/share on won positions — what went out. */
  payoutsKobo: number;
  /** Stakes handed back on voided positions (no effect on profit). */
  refundsKobo: number;
  /** stakes − payouts. Negative = the house lost money. */
  profitKobo: number;
  positions: number;
  markets: number;
}

export interface PnlWindow extends PnlFigures {
  local: PnlFigures;
  international: PnlFigures;
}

export interface ProfitAndLoss {
  allTime: PnlWindow;
  last30Days: PnlWindow;
  last7Days: PnlWindow;
}

interface Row {
  _id: { status: "won" | "lost" | "voided"; international: boolean };
  stakeKobo: number;
  payoutKobo: number;
  positions: number;
  markets: string[];
}

const empty = (): PnlFigures => ({
  stakesKobo: 0,
  payoutsKobo: 0,
  refundsKobo: 0,
  profitKobo: 0,
  positions: 0,
  markets: 0,
});

async function window(since: Date | null): Promise<PnlWindow> {
  const rows = await Position.aggregate<Row>([
    {
      $match: {
        status: { $in: ["won", "lost", "voided"] },
        ...(since ? { settledAt: { $gte: since } } : {}),
      },
    },
    {
      $group: {
        _id: {
          status: "$status",
          international: { $regexMatch: { input: "$eventId", regex: /^\d+$/ } },
        },
        stakeKobo: { $sum: "$stakeKobo" },
        payoutKobo: { $sum: "$potentialPayoutKobo" },
        positions: { $sum: 1 },
        markets: { $addToSet: "$marketId" },
      },
    },
  ]);

  const books = { local: empty(), international: empty() };
  const marketSets = { local: new Set<string>(), international: new Set<string>() };
  for (const row of rows) {
    const book = row._id.international ? "international" : "local";
    const f = books[book];
    f.positions += row.positions;
    for (const m of row.markets) marketSets[book].add(m);
    if (row._id.status === "voided") {
      f.refundsKobo += row.stakeKobo;
    } else {
      f.stakesKobo += row.stakeKobo;
      if (row._id.status === "won") f.payoutsKobo += row.payoutKobo;
    }
  }
  for (const book of ["local", "international"] as const) {
    books[book].markets = marketSets[book].size;
    books[book].profitKobo = books[book].stakesKobo - books[book].payoutsKobo;
  }

  const total = empty();
  for (const f of [books.local, books.international]) {
    total.stakesKobo += f.stakesKobo;
    total.payoutsKobo += f.payoutsKobo;
    total.refundsKobo += f.refundsKobo;
    total.profitKobo += f.profitKobo;
    total.positions += f.positions;
    total.markets += f.markets;
  }
  return { ...total, ...books };
}

const DAY_MS = 86_400_000;

/** The desk's profit/loss card: all time, last 30 days, last 7 days. */
export async function getProfitAndLoss(now = Date.now()): Promise<ProfitAndLoss> {
  const [allTime, last30Days, last7Days] = await Promise.all([
    window(null),
    window(new Date(now - 30 * DAY_MS)),
    window(new Date(now - 7 * DAY_MS)),
  ]);
  return { allTime, last30Days, last7Days };
}

/* ---------------- by type ---------------- */

/** One type's settled bets over a window, the house's side. */
export interface TypeProfitRow {
  type: MarketType;
  label: string;
  /** Won + lost bets settled in the window. */
  bets: number;
  customers: number;
  /** Stakes on those bets — what came in. */
  stakedKobo: number;
  /** ₦100/share on the won ones — what went out. */
  paidKobo: number;
  /** stakedKobo − paidKobo: positive = the house made money. */
  houseKobo: number;
}

export interface TopWinner {
  authUserId: string;
  username: string;
  /** What they're up on the type's bets: payouts − stakes. */
  resultKobo: number;
  bets: number;
}

export interface ProfitByType {
  last7Days: TypeProfitRow[];
  last30Days: TypeProfitRow[];
  allTime: TypeProfitRow[];
  /** The 5 customers up most on each type over the last 30 days. */
  topWinners: Record<MarketType, TopWinner[]>;
}

/** The ids of our own events, which classify as "ours" whatever their titles. */
async function ourEventIds(): Promise<Set<string>> {
  return new Set(await WorldstreetEvent.distinct("eventId"));
}

/**
 * Where the book makes and loses money: settled bets (won and lost —
 * refunds and reversals move nothing) by market type, over the same
 * three windows as the profit card. A bet carries its type from when it
 * was placed; older ones are classified from their titles
 * (market-types.ts), so the report covers the book's whole history.
 */
export async function getProfitByType(now = Date.now()): Promise<ProfitByType> {
  const since7 = now - 7 * DAY_MS;
  const since30 = now - 30 * DAY_MS;
  const ours = await ourEventIds();

  type Acc = { bets: number; customers: Set<string>; staked: number; paid: number };
  const fresh = (): Record<MarketType, Acc> =>
    Object.fromEntries(MARKET_TYPES.map((t) => [t, { bets: 0, customers: new Set(), staked: 0, paid: 0 }])) as Record<
      MarketType,
      Acc
    >;
  const acc = { last7Days: fresh(), last30Days: fresh(), allTime: fresh() };
  const winners = new Map<MarketType, Map<string, { result: number; bets: number }>>(
    MARKET_TYPES.map((t) => [t, new Map()]),
  );

  const cursor = Position.find(
    { status: { $in: ["won", "lost"] } },
    {
      authUserId: 1,
      status: 1,
      stakeKobo: 1,
      potentialPayoutKobo: 1,
      settledAt: 1,
      updatedAt: 1,
      eventId: 1,
      eventTitle: 1,
      eventSlug: 1,
      marketTitle: 1,
      marketType: 1,
    },
  )
    .lean()
    .cursor();

  for await (const p of cursor) {
    const type =
      (MARKET_TYPES as readonly string[]).includes(p.marketType ?? "")
        ? (p.marketType as MarketType)
        : classifyMarket({
            origin: ours.has(p.eventId) ? "worldstreet" : null,
            eventTitle: p.eventTitle,
            eventSlug: p.eventSlug,
            marketTitle: p.marketTitle,
          });
    const at = (p.settledAt ?? p.updatedAt ?? new Date(0)).getTime();
    const paid = p.status === "won" ? p.potentialPayoutKobo : 0;
    const windows = [acc.allTime, ...(at >= since30 ? [acc.last30Days] : []), ...(at >= since7 ? [acc.last7Days] : [])];
    for (const w of windows) {
      const a = w[type];
      a.bets += 1;
      a.customers.add(p.authUserId);
      a.staked += p.stakeKobo;
      a.paid += paid;
    }
    if (at >= since30) {
      const byCustomer = winners.get(type)!;
      const row = byCustomer.get(p.authUserId) ?? { result: 0, bets: 0 };
      row.result += paid - p.stakeKobo;
      row.bets += 1;
      byCustomer.set(p.authUserId, row);
    }
  }

  const rows = (w: Record<MarketType, Acc>): TypeProfitRow[] =>
    MARKET_TYPES.map((type) => ({
      type,
      label: MARKET_TYPE_LABEL[type],
      bets: w[type].bets,
      customers: w[type].customers.size,
      stakedKobo: w[type].staked,
      paidKobo: w[type].paid,
      houseKobo: w[type].staked - w[type].paid,
    })).filter((r) => r.bets > 0);

  const top = new Map<MarketType, { authUserId: string; result: number; bets: number }[]>();
  for (const [type, byCustomer] of winners) {
    top.set(
      type,
      [...byCustomer]
        .map(([authUserId, r]) => ({ authUserId, ...r }))
        .filter((r) => r.result > 0)
        .sort((a, b) => b.result - a.result)
        .slice(0, 5),
    );
  }
  const ids = [...new Set([...top.values()].flat().map((r) => r.authUserId))];
  const users = new Map(
    (await User.find({ authUserId: { $in: ids } }, { authUserId: 1, username: 1 }).lean()).map((u) => [
      u.authUserId,
      u.username,
    ]),
  );
  const topWinners = Object.fromEntries(
    MARKET_TYPES.map((type) => [
      type,
      (top.get(type) ?? []).map((r) => ({
        authUserId: r.authUserId,
        username: users.get(r.authUserId) ?? "",
        resultKobo: r.result,
        bets: r.bets,
      })),
    ]),
  ) as Record<MarketType, TopWinner[]>;

  return { last7Days: rows(acc.last7Days), last30Days: rows(acc.last30Days), allTime: rows(acc.allTime), topWinners };
}
