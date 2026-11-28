/**
 * Market types: the classifier (and the web's copy agreeing with it),
 * the counting window read from Bayse's text, count markets closing when
 * their count ends, and every per-type rule on the real order path —
 * extra spread, bet window, stake caps scaled by stake level, the daily
 * cap across markets, the house's loss limits — then the profit-by-type
 * report adding up to the profit card, and the Categories tree. On an
 * in-memory database, with Relay answered by canned responses.
 *
 *   npx tsx scripts/market-types-smoke.mts
 */
process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://placeholder";
process.env.CLERK_PUBLISHABLE_KEY = "pk_test_ZmFrZS5jbGVyay5hY2NvdW50cy5kZXYk";
process.env.CLERK_SECRET_KEY = "sk_test_fake";
process.env.SETTLEMENT_POLL_SECONDS = "0";

import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

const { ApiError } = await import("../src/errors.js");
const { placeOrder } = await import("../src/routes/trades.js");
const { creditNaira } = await import("../src/trading/ledger.js");
const { User } = await import("../src/models.js");
const types = await import("../src/trading/market-types.js");
const web = await import("../../../lib/market-types.ts");
const { closingOf } = await import("../src/trading/events.js");
const settings = await import("../src/trading/settings.js");
const { getProfitAndLoss, getProfitByType } = await import("../src/trading/pnl.js");
const { getCategories } = await import("../src/trading/categories.js");
const { Position, ensureTradingIndexes } = await import("../src/trading/models.js");

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    passed += 1;
    console.log("  ✓", name);
  } else {
    failed += 1;
    console.log("  ✗", name, detail === undefined ? "" : JSON.stringify(detail));
  }
}

async function outcomeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (err) {
    return err instanceof ApiError ? err.code : String((err as Error).message);
  }
}

/* ---------------- the classifier ---------------- */
console.log("classifier");
const cases: [string, string, string | null, string][] = [
  ["Channels TV Number of X Posts by 1PM Today?", "channels-tv-x-posts-1pm", null, "social"],
  ["Elon Musk # tweets November 28 - December 5, 2026?", "elon-musk-of-tweets", null, "social"],
  ["Donald Trump # Truth Social posts?", "trump-truth-social", null, "social"],
  ["Bellingham 7.4+ Sofascore Rating vs Valencia?", "bellingham-sofascore", null, "ratings"],
  ["Bitcoin Up or Down - 15 minutes?", "btc-up-or-down-15m-1764", null, "updown"],
  ["How many GTA VI units sold reported before 2027?", "gta-vi-units", "15M+", "other"],
  ["YouTube Views of Sporting vs Man Utd Highlights in 23 Hours?", "yt-views", null, "views"],
  ["RMA vs ALA: Who Will Win?", "rma-vs-ala", "Real Madrid", "sports"],
  ["Who will win the 2027 Presidential Election?", "2027-presidential", "Tinubu", "other"],
];
for (const [title, slug, marketTitle, want] of cases) {
  const got = types.classifyMarket({ eventTitle: title, eventSlug: slug, marketTitle });
  check(`${want}: ${title}`, got === want, got);
  const feed = {
    order: [...types.TYPE_ORDER],
    words: Object.fromEntries(Object.entries(types.TYPE_WORDS).map(([k, v]) => [k, [...v]])),
    extraSpreadBps: {},
    maxStakeKobo: {},
    betWindowHours: {},
  };
  const webGot = web.marketTypeOf(feed, { source: "bayse", title, slug }, marketTitle ?? undefined);
  check("  …the web's copy agrees", webGot === got, webGot);
}
check("our own markets are always ours", types.classifyMarket({ origin: "worldstreet", eventTitle: "Number of X posts?" }) === "ours");
check(
  "the sub-category word",
  types.matchedWord("social", { eventTitle: "Elon Musk # tweets?" }) === "tweets",
);

/* ---------------- the counting window ---------------- */
console.log("counting window");
const by1pm = types.windowFromText(
  "Predict how many posts Channels TV will publish from 12:00 AM - 12:59 PM WAT today, November 21, 2026.",
);
check("“by 1PM” starts at midnight WAT", by1pm?.startMs === Date.parse("2026-11-20T23:00:00Z"), by1pm);
check("…and ends at 1PM WAT", by1pm?.endMs === Date.parse("2026-11-21T12:00:00Z"), by1pm);
const fullDay = types.windowFromText(
  "Resolves to the number of posts made today (from 12:00 AM to 11:59 PM WAT, November 21, 2026).",
);
check("a full day ends at midnight WAT", fullDay?.endMs === Date.parse("2026-11-21T23:00:00Z"), fullDay);
check("no window stated → null", types.windowFromText("Resolves Yes if the bill passes.") === null);
const webWin = web.windowFromText(
  "Predict how many posts Channels TV will publish from 12:00 AM - 12:59 PM WAT today, November 21, 2026.",
);
check("the web reads the same window", webWin?.startMs === by1pm?.startMs && webWin?.endMs === by1pm?.endMs);
check(
  "the closing time is the count's end, not Bayse's midnight",
  closingOf({
    closingDate: "",
    resolutionDate: "2026-11-21T22:59:00.000Z",
    countWindow: by1pm,
  }) === "2026-11-21T12:00:00.000Z",
);
check("a WAT day starts at 23:00 UTC", types.startOfWatDay(Date.parse("2026-11-21T10:00:00Z")).toISOString() === "2026-11-20T23:00:00.000Z");

/* ---------------- with a database ---------------- */
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: "test" });
await ensureTradingIndexes();

/* ---------------- canned Relay ---------------- */
const now = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const clock = (d: Date) => {
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
/** Bayse's wording for a count from `startMs` to `endMs`, in WAT. */
function countText(startMs: number, endMs: number): string {
  const s = new Date(Math.floor(startMs / MIN) * MIN + HOUR); // WAT wall clock
  const e = new Date(Math.floor(endMs / MIN) * MIN - MIN + HOUR); // the last minute counted
  return `Predict how many posts they will publish from ${clock(s)} - ${clock(e)} WAT today, ${MONTHS[s.getUTCMonth()]} ${s.getUTCDate()}, ${s.getUTCFullYear()}.`;
}

function event(n: number, title: string, description = "", price = 0.5) {
  return {
    id: id(n),
    slug: `ev-${n}`,
    title,
    status: "open",
    category: "SOCIAL MEDIA",
    closingDate: "",
    resolutionDate: new Date(now + 20 * HOUR).toISOString(),
    description,
    markets: [
      {
        id: id(n + 100),
        title: "Yes",
        status: "open",
        outcome1Id: id(n + 200),
        outcome1Label: "Yes",
        outcome1Price: price,
        outcome2Id: id(n + 300),
        outcome2Label: "No",
        outcome2Price: 1 - price,
      },
    ],
  };
}
const inWindow = (n: number, title: string) => event(n, title, countText(now - 30 * MIN, now + 6 * HOUR));
const EVENTS = {
  social: inWindow(1, "Channels TV Number of X Posts Today?"),
  social2: inWindow(2, "Pop Base Number of X Posts Today?"),
  social3: inWindow(3, "Fabrizio Number of X Posts Today?"),
  social4: inWindow(4, "Arise Number of X Posts Today?"),
  lateWindow: event(5, "Late Number of X Posts Today?", countText(now - 3 * HOUR, now + 6 * HOUR)),
  countOver: event(6, "Ended Number of X Posts by 1PM Today?", countText(now - 8 * HOUR, now - 5 * MIN)),
  noWindow: event(7, "Mystery Number of X Posts Today?", "Resolves on the number of posts."),
  sports: { ...event(8, "RMA vs ALA: Who Will Win?"), category: "SPORTS" },
  social5: inWindow(9, "Daily Post Number of X Posts Today?"),
  social6: inWindow(10, "Naija Number of X Posts Today?"),
};
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/v1/pm/events") {
    return json({ events: Object.values(EVENTS), pagination: { lastPage: 1 } });
  }
  const ev = Object.values(EVENTS).find((e) => url.pathname === `/v1/pm/events/${e.id}`);
  return ev ? json(ev) : json({ message: "not found" }, 404);
}) as typeof fetch;

const log = { info() {}, warn() {}, error() {} } as unknown as import("fastify").FastifyBaseLogger;
async function fund(authUserId: string, kobo: number) {
  await creditNaira({ authUserId, amountKobo: kobo, type: "conversion_in", refKey: `fund:${authUserId}`, description: "test funds" });
}
let k = 0;
type Ev = ReturnType<typeof event>;
const bet = (user: string, e: Ev, stakeKobo: number, priceKobo = 6_000, side: 1 | 2 = 1) =>
  outcomeOf(() =>
    placeOrder(
      user,
      {
        eventId: e.id,
        marketId: e.markets[0]!.id,
        outcomeId: side === 1 ? e.markets[0]!.outcome1Id : e.markets[0]!.outcome2Id,
        stakeKobo,
        expectedPriceKobo: priceKobo,
        idempotencyKey: `types-key-${++k}`,
      },
      log,
    ),
  );

// fixed prices: no auto-rise; the social defaults ship with the code
await settings.updateBookSettings({ autoSpreadStepKobo: 0 }, "smoke");
const s0 = await settings.getBookSettings();
check("social ships with tight defaults", s0.marketTypeRules.social.maxStakeKobo === 200_000 && s0.marketTypeRules.social.betWindowHours === 2);

/* ---------------- price and window ---------------- */
console.log("price and window");
await fund("u-a", 10_000_000);
check("a social price carries the extra 8 points (50% → ₦60)", (await bet("u-a", EVENTS.social, 100_000, 6_000)) === "ok");
check("…the base-only price is refused (PRICE_MOVED)", (await bet("u-a", EVENTS.social, 10_000, 5_200)) === "PRICE_MOVED");
check("a sports market keeps the base price", (await bet("u-a", EVENTS.sports, 100_000, 5_200)) === "ok");
check("past the 2-hour bet window → MARKET_CLOSING", (await bet("u-a", EVENTS.lateWindow, 10_000)) === "MARKET_CLOSING");
check("a count that has ended → MARKET_CLOSING", (await bet("u-a", EVENTS.countOver, 10_000)) === "MARKET_CLOSING");
check("a social market stating no count → MARKET_CLOSING", (await bet("u-a", EVENTS.noWindow, 10_000)) === "MARKET_CLOSING");
const stamped = await Position.findOne({ authUserId: "u-a", marketId: EVENTS.social.markets[0]!.id }).lean();
check("the bet is stamped social", stamped?.marketType === "social");
const sportsBet = await Position.findOne({ authUserId: "u-a", marketId: EVENTS.sports.markets[0]!.id }).lean();
check("…and the sports one sports", sportsBet?.marketType === "sports");

/* ---------------- stake caps ---------------- */
console.log("stake caps");
check("over ₦2,000 a bet → STAKE_TOO_LARGE", (await bet("u-a", EVENTS.social2, 200_100)) === "STAKE_TOO_LARGE");
await fund("u-b", 10_000_000);
check("₦2,000 on a market", (await bet("u-b", EVENTS.social2, 200_000)) === "ok");
check("…another ₦2,000", (await bet("u-b", EVENTS.social2, 200_000)) === "ok");
check("…a third passes ₦5,000 per market → MARKET_STAKE_LIMIT", (await bet("u-b", EVENTS.social2, 200_000)) === "MARKET_STAKE_LIMIT");
check("₦2,000 on a second market", (await bet("u-b", EVENTS.social3, 200_000)) === "ok");
check("…₦2,000 on a third", (await bet("u-b", EVENTS.social4, 200_000)) === "ok");
check("…₦2,000 more reaches ₦10,000 today", (await bet("u-b", EVENTS.social5, 200_000)) === "ok");
check("…the next passes ₦10,000 a day → DAILY_TYPE_LIMIT", (await bet("u-b", EVENTS.social6, 10_000)) === "DAILY_TYPE_LIMIT");
check("…a sports bet still goes through", (await bet("u-b", EVENTS.sports, 100_000, 5_200)) === "ok");

await User.create({ authUserId: "u-c", email: "c@example.test", username: "ccc", displayName: "C", stakeLevel: "reduced" });
await settings.updateBookSettings({ reducedStakePct: 50 }, "smoke");
await fund("u-c", 10_000_000);
check("a reduced customer gets half: ₦1,500 → STAKE_TOO_LARGE", (await bet("u-c", EVENTS.social3, 150_000)) === "STAKE_TOO_LARGE");
check("…₦1,000 goes through", (await bet("u-c", EVENTS.social3, 100_000)) === "ok");

/* ---------------- the house's loss limits ---------------- */
console.log("loss limits");
// a market limit of ₦3,000 on a fresh market: two ₦2,000 Yes bets at ₦60
// would owe ₦6,666 against ₦4,000 staked → ₦2,666 worst case, a third tips it
await settings.updateBookSettings({ marketTypeRules: { social: { maxMarketLossKobo: 300_000, maxDailyLossKobo: 0 } } }, "smoke");
await fund("u-d", 10_000_000);
await fund("u-e", 10_000_000);
await fund("u-f", 10_000_000);
check("first Yes bet", (await bet("u-d", EVENTS.social6, 200_000)) === "ok");
check("second Yes bet", (await bet("u-e", EVENTS.social6, 200_000)) === "ok");
check("third pushes the worst case past ₦3,000 → MARKET_LIMIT_REACHED", (await bet("u-f", EVENTS.social6, 200_000)) === "MARKET_LIMIT_REACHED");
check("…a bet on the other side lowers it and goes through", (await bet("u-f", EVENTS.social6, 200_000, 6_000, 2)) === "ok");

// the whole type's day: ₦1 of room left once today's open worst case counts
await settings.updateBookSettings({ marketTypeRules: { social: { maxMarketLossKobo: 0, maxDailyLossKobo: 100 } } }, "smoke");
await fund("u-g", 10_000_000);
check("today's limit for the type → TYPE_LIMIT_REACHED", (await bet("u-g", EVENTS.social4, 100_000)) === "TYPE_LIMIT_REACHED");
check("…sports aren't touched", (await bet("u-g", EVENTS.sports, 100_000, 5_200)) === "ok");
await settings.updateBookSettings({ marketTypeRules: { social: { maxDailyLossKobo: 0, betWindowHours: 0 } } }, "smoke");
check("rules off: the late market takes bets again", (await bet("u-g", EVENTS.lateWindow, 10_000)) === "ok");
check(
  "a rule outside its bounds is refused",
  (await outcomeOf(() => settings.updateBookSettings({ marketTypeRules: { social: { betWindowHours: 99 } } }, "smoke"))) !== "ok",
);

/* ---------------- profit by type ---------------- */
console.log("profit by type");
// settle a few by hand: one won, one lost, a refund that moves nothing
const settle = async (status: "won" | "lost" | "voided", filter: Record<string, unknown>) =>
  Position.updateOne({ status: "open", ...filter }, { $set: { status, settledAt: new Date() } });
await settle("won", { authUserId: "u-a", marketType: "social" });
await settle("lost", { authUserId: "u-a", marketType: "sports" });
await settle("lost", { authUserId: "u-b", marketType: "social" });
await settle("voided", { authUserId: "u-b", marketType: "sports" });
// an old bet with no type stamped is classified from its titles
await Position.updateOne({ status: "open", authUserId: "u-c" }, { $set: { status: "lost", settledAt: new Date() }, $unset: { marketType: "" } });
const byType = await getProfitByType();
const pnl = await getProfitAndLoss();
const sum = byType.allTime.reduce((t, r) => t + r.houseKobo, 0);
check("the types add up to the profit card", sum === pnl.allTime.profitKobo, { sum, profit: pnl.allTime.profitKobo });
const social = byType.allTime.find((r) => r.type === "social");
check("social has its settled bets (incl. the unstamped one)", social?.bets === 3, social);
check("the winner on social is listed", byType.topWinners.social?.[0]?.authUserId === "u-a", byType.topWinners.social);

/* ---------------- categories ---------------- */
console.log("categories");
await settings.updateBookSettings({ pausedTopics: ["tweets"], stoppedTopics: ["x posts"] }, "smoke");
const cats = await getCategories();
const soc = cats.rows.find((r) => r.type === "social");
check("social is listed with its open markets", soc?.openMarkets === 9, soc?.openMarkets);
check("…partly shut (one word stopped, one paused)", soc?.state === "partly", soc?.state);
check("…its x posts markets counted as stopped", soc?.stoppedMarkets === 9, soc?.stoppedMarkets);
check("“x posts” reads as stopped", soc?.subs.find((s) => s.label === "x posts")?.state === "stopped");
check("“tweets” reads as closed", soc?.subs.find((s) => s.label === "tweets")?.state === "paused");
check("sports open market counted", cats.rows.find((r) => r.type === "sports")?.openMarkets === 1);
check("today's bets are counted", (soc?.betsToday ?? 0) > 0);
check("most popular first", cats.rows[0]!.bets7d >= cats.rows[cats.rows.length - 1]!.bets7d);

console.log(`\n${passed} passed, ${failed} failed`);

await mongoose.disconnect();
await mongod.stop();
process.exit(failed > 0 ? 1 : 0);
