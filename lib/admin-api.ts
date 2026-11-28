"use client";

import { useEffect, useState } from "react";
import { ApiError, apiFetch, isApiConfigured } from "@/lib/api-client";
import { ADMIN_KEY_HEADER } from "@/lib/admin-key";

/**
 * Client for the Local book's admin endpoints (services/api
 * `/v1/admin/*`). Authorization is the central Clerk role — a non-admin
 * session gets 403 FORBIDDEN from every call here, which the desk
 * renders as a "not an admin" state rather than an error.
 */

export interface FxQuote {
  mid: number;
  usdToNgn: number;
  ngnToUsd: number;
  spreadBps: number;
  asOf: string;
}

export type Attention =
  | "cancelled"
  | "resolved_unsettled"
  | "unmatched_outcome"
  | "overdue"
  | "bayse_unreachable"
  | null;

export interface QueueOutcome {
  id: string;
  label: string;
  price: number;
}

export type MarketOrigin = "bayse" | "worldstreet";

export interface QueueMarket {
  marketId: string;
  marketTitle: string;
  openPositions: number;
  openStakeKobo: number;
  maxPayoutKobo: number;
  upstreamStatus: string | null;
  resolvedOutcomeLabel: string | null;
  winnerOutcomeId: string | null;
  outcomes: QueueOutcome[];
}

export interface QueueEvent {
  eventId: string;
  eventTitle: string;
  eventSlug: string;
  origin: MarketOrigin | null;
  upstreamStatus: string | null;
  resolutionDate: string;
  openPositions: number;
  openStakeKobo: number;
  maxPayoutKobo: number;
  attention: Attention;
  markets: QueueMarket[];
}

export interface SettlementQueue {
  events: QueueEvent[];
  truncated: boolean;
  overdueHours: number;
}

export interface SettlementRecord {
  id: string;
  eventId: string;
  marketId: string;
  /** Names from the positions it paid; absent on an older API. */
  eventTitle?: string | null;
  marketTitle?: string | null;
  eventSlug?: string | null;
  /** The winning side's label, when anyone had backed it. */
  winningOutcomeLabel?: string | null;
  winningOutcomeId: string | null;
  voided: boolean;
  source: string;
  actor: string;
  positionsSettled: number;
  payoutTotalKobo: number;
  createdAt: string | null;
}

/** Publish a new USD/NGN mid rate; returns the quote it produces. */
export async function setFxRate(usdToNgn: number): Promise<FxQuote> {
  const res = await apiFetch<{ data: { fx: FxQuote } }>("/v1/admin/fx-rate", {
    method: "POST",
    body: JSON.stringify({ usdToNgn }),
  });
  return res.data.fx;
}

export async function fetchSettlementQueue(): Promise<SettlementQueue> {
  const res = await apiFetch<{ data: SettlementQueue }>("/v1/admin/exposure");
  return res.data;
}

export interface AlertTestResult {
  throttled: boolean;
  email: "sent" | "failed" | "not_configured";
  emailError?: string;
  webhook: "sent" | "failed" | "not_configured";
  /** The Grafana IRM page (urgent alerts only). Absent on an older API. */
  pager?: "sent" | "failed" | "not_configured";
  recipients: number;
  /** Absent on an older API. */
  urgent?: boolean;
  from: string | null;
}

/** The ways an alert travels: urgent pages someone, regular goes to the inbox, support to the support list. */
export type AlertRoute = "urgent" | "regular" | "support";

/** Fire one alert through the real path to prove that route works. */
export async function sendTestAlert(as: AlertRoute = "regular"): Promise<AlertTestResult> {
  return adminPost<AlertTestResult>("/v1/admin/test-alert", { as });
}

/** Where each route goes — counts, not addresses — and what's set up. */
export interface AlertRoutes {
  emailConfigured: boolean;
  webhookConfigured: boolean;
  /** Grafana IRM paging is set up. Absent on an older API. */
  pagerConfigured?: boolean;
  linksConfigured: boolean;
  /** e.g. "https://predict…/admin", or null without SITE_URL. */
  exampleLink: string | null;
  routes: {
    regular: { recipients: number };
    urgent: { recipients: number; pagingList: number };
    support: { recipients: number; ownList: boolean };
  };
}

export async function fetchAlertRoutes(): Promise<AlertRoutes> {
  try {
    const res = await apiFetch<{ data: AlertRoutes }>("/v1/admin/alert-routes");
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/**
 * What the whole open book could cost the house. `worstCaseKobo`
 * assumes every open market resolves against us at once, net of the
 * stakes already collected — negative is a loss.
 */
export interface BookRisk {
  openPositions: number;
  openMarkets: number;
  openStakeKobo: number;
  worstCaseKobo: number;
  worstMarket: {
    marketId: string;
    marketTitle: string;
    eventTitle: string;
    eventSlug: string;
    lossKobo: number;
  } | null;
  /**
   * The "Maximum loss per market" setting the flags below are measured
   * against. Absent on an API older than the settings page.
   */
  maxMarketExposureKobo?: number;
  /** Markets at 70%+ of that limit, worst first. Absent on an older API. */
  limitFlags?: MarketLimitFlag[];
}

/**
 * One market closing in on the per-market loss limit: `usedKobo` is what
 * its open bets could win beyond their stakes, `share` that over the
 * limit (can pass 1). "watch" from 70%, "critical" from 90%.
 */
export interface MarketLimitFlag {
  marketId: string;
  marketTitle: string;
  eventTitle: string;
  eventSlug: string;
  usedKobo: number;
  limitKobo: number;
  share: number;
  level: "watch" | "critical";
}

/** Settled-market figures for one window (or one book within it). */
export interface PnlFigures {
  /** Stakes on settled won + lost bets — what came in. */
  stakesKobo: number;
  /** Paid out to winners. */
  payoutsKobo: number;
  /** Handed back on voided bets — no effect on profit. */
  refundsKobo: number;
  /** stakes − payouts; negative means the house lost money. */
  profitKobo: number;
  positions: number;
  markets: number;
}

export interface PnlWindow extends PnlFigures {
  local: PnlFigures;
  international: PnlFigures;
}

/** What the book has actually made or lost on finished markets. */
export interface ProfitAndLoss {
  allTime: PnlWindow;
  last30Days: PnlWindow;
  last7Days: PnlWindow;
}

export async function fetchProfitAndLoss(): Promise<ProfitAndLoss> {
  const res = await apiFetch<{ data: ProfitAndLoss }>("/v1/admin/pnl");
  return res.data;
}

/* ---------- profit by market type ---------- */

/** One market type's settled bets over a window, the house's side. */
export interface TypeProfitRow {
  type: string;
  label: string;
  bets: number;
  customers: number;
  stakedKobo: number;
  paidKobo: number;
  /** stakedKobo − paidKobo: positive = the house made money. */
  houseKobo: number;
}

export interface TopWinner {
  authUserId: string;
  username: string;
  /** What the customer is up on the type: payouts − stakes. */
  resultKobo: number;
  bets: number;
}

export interface ProfitByType {
  last7Days: TypeProfitRow[];
  last30Days: TypeProfitRow[];
  allTime: TypeProfitRow[];
  /** The 5 customers up most on each type over the last 30 days. */
  topWinners: Record<string, TopWinner[]>;
}

export async function fetchProfitByType(): Promise<ProfitByType> {
  const res = await apiFetch<{ data: ProfitByType }>("/v1/admin/pnl/by-type");
  return res.data;
}

/* ---------- categories ---------- */

export type CategoryState = "live" | "stopped" | "paused" | "partly";

export interface CategoryRow {
  /** "social", or "social:tweets" for a sub-category. */
  key: string;
  type: string;
  label: string;
  /** What the buttons add to / remove from the topic lists; empty = no buttons. */
  words: string[];
  state: CategoryState;
  /** null when Bayse's open list couldn't be read. */
  openMarkets: number | null;
  pausedMarkets: number | null;
  stoppedMarkets: number | null;
  betsToday: number;
  stakedTodayKobo: number;
  bets7d: number;
  staked7dKobo: number;
  house7dKobo: number;
  subs: CategoryRow[];
}

export interface CategoriesView {
  rows: CategoryRow[];
  pausedTopics: string[];
  stoppedTopics: string[];
  openListAt: string | null;
}

export async function fetchCategories(): Promise<CategoriesView> {
  const res = await apiFetch<{ data: CategoriesView }>("/v1/admin/categories");
  return res.data;
}

/* ---------- announcements ---------- */

export interface AnnouncementContent {
  subject: string;
  title: string;
  /** Paragraphs split by a blank line; {name} becomes the customer's first name. */
  body: string;
  buttonLabel: string;
  buttonUrl: string;
}

export type AudienceKind = "all" | "active30" | "type";

export interface AnnouncementAudience {
  kind: AudienceKind;
  type?: string;
}

export interface AnnouncementRecord {
  announcementId: string;
  subject: string;
  title: string;
  body: string;
  buttonLabel: string;
  buttonUrl: string;
  audience: AudienceKind;
  audienceType: string;
  audienceLabel: string;
  status: "sending" | "sent" | "stopped";
  recipients: number;
  sent: number;
  failed: number;
  lastError: string;
  createdBy: string;
  stoppedBy: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface AnnouncementsView {
  /** Email is set up on the API (Resend, a sender and SITE_URL). */
  configured: boolean;
  audienceTypes: { type: string; label: string }[];
  announcements: AnnouncementRecord[];
}

export interface AnnouncementPreview {
  recipients: number;
  subject: string;
  html: string;
  text: string;
}

export async function fetchAnnouncements(): Promise<AnnouncementsView> {
  const res = await apiFetch<{ data: AnnouncementsView }>("/v1/admin/announcements");
  return res.data;
}

export function previewAnnouncement(
  content: AnnouncementContent,
  audience: AnnouncementAudience,
): Promise<AnnouncementPreview> {
  return adminPost("/v1/admin/announcements/preview", { content, audience });
}

export function testAnnouncement(content: AnnouncementContent, to: string): Promise<{ sent: boolean }> {
  return adminPost("/v1/admin/announcements/test", { content, to });
}

export function sendAnnouncement(
  content: AnnouncementContent,
  audience: AnnouncementAudience,
  expectedRecipients: number,
): Promise<{ announcement: AnnouncementRecord }> {
  return adminPost("/v1/admin/announcements", { content, audience, expectedRecipients });
}

export function stopAnnouncement(announcementId: string): Promise<{ announcement: AnnouncementRecord }> {
  return adminPost(`/v1/admin/announcements/${encodeURIComponent(announcementId)}/stop`, {});
}

export async function fetchBookRisk(): Promise<BookRisk> {
  const res = await apiFetch<{ data: BookRisk }>("/v1/admin/risk");
  return res.data;
}

/* ------------------------------------------------------------------ */
/* Overview — the owner's headline numbers                             */
/* ------------------------------------------------------------------ */

/**
 * One window of the book. Two clocks run here: the "placed" figures
 * (`stakedKobo`, `bets`, `traders`, `averageStakeKobo`) count bets when
 * they are placed, whatever became of them; the "finished" figures
 * (`settledStakesKobo`, `payoutsKobo`, `profitKobo`, `marginPct`) count
 * bets whose market finished (won or lost) in the window.
 */
export interface PeriodStats {
  /** Money staked on bets PLACED in the period (all bets, any status). */
  stakedKobo: number;
  /** Bets placed in the period. */
  bets: number;
  /** Distinct people who placed a bet in the period. */
  traders: number;
  /** stakedKobo / bets (0 when no bets). */
  averageStakeKobo: number;
  /** Stakes on bets that FINISHED (won/lost) in the period. */
  settledStakesKobo: number;
  /** Paid to winners on bets that finished in the period. */
  payoutsKobo: number;
  /** settledStakesKobo − payoutsKobo — the house's profit (negative = loss). */
  profitKobo: number;
  /** profitKobo / settledStakesKobo × 100, null when nothing finished. */
  marginPct: number | null;
  /** Earned by the conversion spread on dollar⇄credit conversions (absent on an older API). */
  conversionEarningsKobo?: number;
  /** Conversions made in the period. */
  conversions?: number;
  /** profitKobo + conversionEarningsKobo — everything the book made. */
  totalEarnedKobo?: number;
  /** Stakes kept from bets that lost — the platform's betting income. */
  lostStakesKobo?: number;
  /** What winners won on top of their own stake back — the platform's betting cost. */
  winningsPaidKobo?: number;
  /** lostStakesKobo + conversionEarningsKobo; net = this − winningsPaidKobo. */
  platformMadeKobo?: number;
}

export interface AdminOverview {
  periods: {
    last24h: PeriodStats;
    last7Days: PeriodStats;
    last30Days: PeriodStats;
    allTime: PeriodStats;
  };
  /** Money in play right now. */
  open: {
    bets: number;
    markets: number;
    stakeKobo: number;
    potentialPayoutKobo: number;
  };
  /** Everyone who has ever staked. */
  tradersWithStakes: number;
  /** Every account, staked or not. */
  accounts: number;
  /** Users' unspent credit balances. */
  creditHeldKobo: number;
  /** Naira per $1 mid rate; null if never set. */
  fx: { usdToNgnMid: number; asOf: string } | null;
}

export async function fetchAdminOverview(): Promise<AdminOverview> {
  const res = await apiFetch<{ success: boolean; data: AdminOverview }>(
    "/v1/admin/overview",
  );
  return res.data;
}

/**
 * The current conversion rate, read as an admin — the desk's own way to
 * it, so a desk unlocked with an access key (no user session) can read
 * it too. `null` until a rate has ever been set.
 */
export async function fetchAdminFx(): Promise<FxQuote | null> {
  const res = await apiFetch<{ success: boolean; data: { fx: FxQuote | null } }>(
    "/v1/admin/fx",
  );
  return res.data.fx ?? null;
}

export async function fetchSettlements(): Promise<SettlementRecord[]> {
  const res = await apiFetch<{ data: { settlements: SettlementRecord[] } }>(
    "/v1/admin/settlements",
  );
  return res.data.settlements;
}

export interface SettleResult {
  outcome: string;
  positionsSettled?: number;
  payoutTotalKobo?: number;
}

/** Declare a winner and pay out. One shot per market. */
export async function settleMarket(params: {
  eventId: string;
  marketId: string;
  winningOutcomeId: string;
}): Promise<SettleResult> {
  const res = await apiFetch<{ data: SettleResult }>("/v1/admin/settle", {
    method: "POST",
    body: JSON.stringify(params),
  });
  return res.data;
}

/** Void a market — every open stake is refunded. */
export async function voidMarket(params: {
  eventId: string;
  marketId: string;
  reason: string;
}): Promise<SettleResult> {
  const res = await apiFetch<{ data: SettleResult }>("/v1/admin/void", {
    method: "POST",
    body: JSON.stringify(params),
  });
  return res.data;
}

export interface PausedVoidResult {
  /** Markets with open bets that the paused topics cover. */
  markets: number;
  /** Open bets on them. */
  positions: number;
  /** Stakes refunded, or that would be on a preview, kobo. */
  refundKobo: number;
  /** Markets settled by someone else first, left alone. */
  alreadySettled: number;
  /** Customers told by email that their bet was refunded (0 on a preview). */
  emailed: number;
  dryRun: boolean;
  topics: string[];
}

/**
 * Void every market the paused topics cover that still has open bets,
 * refunding each stake. `dryRun` only counts — the desk previews first.
 */
export async function voidPausedMarkets(params: {
  reason: string;
  dryRun: boolean;
}): Promise<PausedVoidResult> {
  try {
    const res = await apiFetch<{ data: PausedVoidResult }>("/v1/admin/void-paused", {
      method: "POST",
      body: JSON.stringify(params),
    });
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export interface PausedRefundMarket {
  marketId: string;
  eventTitle: string;
  marketTitle: string;
  bets: number;
  refundKobo: number;
  voidedAt: string | null;
  /** "auto" (the minute-by-minute pause) or the admin who voided it. */
  voidedBy: string;
  reason: string;
}

export interface PausedRefundCustomer {
  authUserId: string;
  username: string;
  email: string;
  bets: number;
  refundKobo: number;
  events: string[];
  refundedAt: string | null;
  /** When the apology email went; null = not told yet. */
  emailedAt: string | null;
}

/** What the paused topics refunded, over the last `hours`. */
export interface PausedRefundReport {
  topics: string[];
  hours: number;
  /** Whether the API can send customer email at all (Resend set up). */
  mailConfigured: boolean;
  totals: {
    customers: number;
    bets: number;
    refundKobo: number;
    emailed: number;
    notEmailed: number;
  };
  markets: PausedRefundMarket[];
  customers: PausedRefundCustomer[];
}

/** Refunds from paused topics in the last 3 days — module-level, for useAdminResource. */
export async function fetchPausedRefunds(): Promise<PausedRefundReport> {
  try {
    const res = await apiFetch<{ data: PausedRefundReport }>("/v1/admin/paused-refunds?hours=72");
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export type SettledStatus = "won" | "lost" | "voided";

export interface TopicBet {
  id: string;
  marketId: string;
  authUserId: string;
  username: string;
  eventTitle: string;
  marketTitle: string;
  outcomeLabel: string;
  stakeKobo: number;
  priceKobo: number;
  /** What a win paid (stake included); paid only when won. */
  payoutKobo: number;
  status: SettledStatus;
  /** Set when the desk reversed it after it settled (Recovery). */
  reversedFrom?: "won" | "lost" | "open" | null;
  placedAt: string | null;
  settledAt: string | null;
}

export interface TopicCustomer {
  authUserId: string;
  username: string;
  email: string;
  bets: number;
  won: number;
  lost: number;
  refunded: number;
  stakedKobo: number;
  paidKobo: number;
  refundedKobo: number;
  /** Paid + refunded − staked: what they're up (+) or down (−). */
  resultKobo: number;
  /** Stake-weighted average price paid per ₦100 share. */
  avgPriceKobo: number;
  lastSettledAt: string | null;
  /** Absent on an older API. */
  balanceKobo?: number;
  suspended?: boolean;
  withdrawalsLocked?: boolean;
}

/** One market's bets — for a 15-minute series, one window. */
export interface TopicRound {
  marketId: string;
  eventTitle: string;
  marketTitle: string;
  settledAt: string | null;
  bets: number;
  customers: number;
  stakedKobo: number;
  paidKobo: number;
  refundedKobo: number;
  houseResultKobo: number;
  /** The side(s) that paid out. */
  winning: string[];
  avgPriceKobo: number;
}

/** Every bet on a topic's markets that finished in the window, and who placed it. */
export interface TopicBetsReport {
  topics: string[];
  hours: number;
  /** Counting bets placed from this moment; null or absent = settled in the last `hours`. */
  sinceAt?: string | null;
  totals: {
    customers: number;
    bets: number;
    won: number;
    lost: number;
    refunded: number;
    stakedKobo: number;
    paidKobo: number;
    refundedKobo: number;
    /** Staked − paid − refunded: what the house kept (+) or lost (−). */
    houseResultKobo: number;
    /** Stake-weighted average price paid per ₦100 share. */
    avgPriceKobo: number;
    rounds: number;
  };
  open: { bets: number; stakeKobo: number };
  customers: TopicCustomer[];
  rounds: TopicRound[];
  bets: TopicBet[];
  truncated: boolean;
}

/** Settled bets on these topics (the paused ones when none are given). */
export async function fetchTopicBets(params: {
  topics?: string[];
  hours: number;
  /** Bets placed from this exact moment instead (ISO with offset). */
  sinceAt?: string | null;
}): Promise<TopicBetsReport> {
  const qs = new URLSearchParams({ hours: String(params.hours) });
  if (params.topics && params.topics.length > 0) qs.set("topics", params.topics.join(","));
  if (params.sinceAt) qs.set("sinceAt", params.sinceAt);
  try {
    const res = await apiFetch<{ data: TopicBetsReport }>(`/v1/admin/topic-bets?${qs}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/* ---------- Recovery: reversing settled bets ---------- */

export type Shortfall = "negative" | "cap";

export interface RecoveryCustomer {
  authUserId: string;
  username: string;
  email: string;
  bets: number;
  takenBackKobo: number;
  returnedKobo: number;
  writtenOffKobo: number;
  balanceKobo: number;
  emailedAt: string | null;
  reversedAt: string | null;
}

/** Every bet reversed for the same reason — one incident. */
export interface RecoveryIncident {
  /** As the desk wrote it; "" for the first reversals, before reasons were kept. */
  reason: string;
  bets: number;
  customers: number;
  takenBackKobo: number;
  returnedKobo: number;
  netKobo: number;
  firstAt: string | null;
  lastAt: string | null;
  untoldBets: number;
}

/** What reversing has recovered so far. */
export interface RecoveryReport {
  totals: {
    bets: number;
    customers: number;
    takenBackKobo: number;
    returnedKobo: number;
    netKobo: number;
    owedKobo: number;
    owingCustomers: number;
    writtenOffKobo: number;
    emailed: number;
    notEmailed: number;
  };
  mailConfigured: boolean;
  /** Newest first; absent on an API older than reasons. */
  incidents?: RecoveryIncident[];
  customers: RecoveryCustomer[];
}

/** What a reversal would do — nothing moves. */
export interface ReversalPreview {
  topics: string[];
  sinceDays: number | null;
  /** The exact start used, when one was sent; absent on an API older than it. */
  sinceAt?: string | null;
  bets: number;
  won: number;
  lost: number;
  customers: number;
  takeBackKobo: number;
  returnKobo: number;
  netKobo: number;
  shortCustomers: number;
  shortKobo: number;
  openBets: number;
  events: { title: string; bets: number }[];
  /** Whether every topic is paused — needed only while bets are open. */
  paused: boolean;
  /** Each customer it touches, with their balance. */
  customerRows?: {
    authUserId: string;
    username: string;
    email: string;
    bets: number;
    /** Absent on an older API. */
    won?: number;
    lost?: number;
    changeKobo: number;
    balanceKobo: number;
    suspended?: boolean;
    withdrawalsLocked?: boolean;
  }[];
  /** For one customer, given a reason: the email it will lead to; absent on an older API. */
  letter?: ReversalLetter | null;
}

/** One reversal email, exactly as it goes out. */
export interface ReversalLetter {
  to: string;
  subject: string;
  text: string;
}

export interface ReversalBatch {
  reversed: number;
  remaining: number;
  changeKobo: number;
  writtenOffKobo: number;
}

export interface ReversalNotice {
  customers: number;
  emailed: number;
  mailConfigured: boolean;
  dryRun: boolean;
  /** For one customer on a dry run: their waiting emails as written; absent on an older API. */
  letters?: ReversalLetter[];
}

/** A desk write; the API's `data`, or its error unwrapped. */
async function adminSend<T>(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  try {
    const res = await apiFetch<{ data: T }>(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

function adminPost<T>(path: string, body: unknown): Promise<T> {
  return adminSend<T>("POST", path, body);
}

/** Module-level, for useAdminResource. */
export async function fetchRecovery(): Promise<RecoveryReport> {
  try {
    const res = await apiFetch<{ data: RecoveryReport }>("/v1/admin/recovery");
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export const previewReversal = (params: {
  topics: string[];
  sinceDays: number | null;
  /** Bets from this exact moment (ISO with offset); wins over sinceDays. */
  sinceAt?: string;
  customer?: string;
  /** With a customer: write the email preview with this reason. */
  reason?: string;
}) =>
  adminPost<ReversalPreview>("/v1/admin/recovery/preview", params);

/** One batch; call again until `remaining` is 0. The reason goes in the customers' email. */
export const runReversalBatch = (params: {
  topics: string[];
  sinceDays: number | null;
  sinceAt?: string;
  /** Only this customer's bets (username or email). */
  customer?: string;
  shortfall: Shortfall;
  reason: string;
}) => adminPost<ReversalBatch>("/v1/admin/recovery/run", { ...params, confirm: "REVERSE" });

/**
 * Everyone with a reversal not yet emailed, or only `customer` (username or
 * email). `edited` sends the desk's own wording of that customer's one
 * waiting email instead of the one written by the API.
 */
export const notifyReversals = (dryRun: boolean, customer?: string, edited?: { subject: string; text: string }) =>
  adminPost<ReversalNotice>("/v1/admin/recovery/notify", {
    dryRun,
    ...(customer ? { customer } : {}),
    ...(edited ?? {}),
  });

/** The note to cleared customers; `{name}` and `{amount}` are filled in for each. */
export interface DebtEmail {
  subject: string;
  text: string;
}

export interface DebtClearing {
  customers: number;
  owedKobo: number;
  dryRun: boolean;
  /** Absent on an older API. */
  emailed?: number;
  mailConfigured?: boolean;
  /** The warm note as it starts, to reword before it goes. */
  template?: DebtEmail;
}

/**
 * Bring every reversal customer below zero back to zero; `dryRun` only
 * counts. With `email`, each one cleared is sent that note.
 */
export const clearDebts = (dryRun: boolean, email?: DebtEmail) =>
  adminPost<DebtClearing>("/v1/admin/recovery/clear-debts", { dryRun, ...(email ? { email } : {}) });

/* ------------------------------------------------------------------ */
/* Worldstreet's own markets                                           */
/* ------------------------------------------------------------------ */

export type WsEventStatus =
  | "draft"
  | "open"
  | "closed"
  | "resolved"
  | "cancelled";
export type WsMarketStatus = "open" | "closed" | "resolved" | "cancelled";

export interface WsOutcome {
  id: string;
  label: string;
  /** Kobo per ₩100 share — what the buyer pays. */
  priceKobo: number;
}

/**
 * One side of an open market. `profitIfWinsKobo` is the number that
 * decides whether a price should move: everything staked across the
 * market, less what this side would pay out. Negative means the house
 * is short it.
 */
export interface OutcomeRisk {
  outcomeId: string;
  outcomeLabel: string;
  positions: number;
  stakeKobo: number;
  payoutKobo: number;
  profitIfWinsKobo: number;
}

export interface WsMarketExposure {
  openPositions: number;
  openStakeKobo: number;
  maxPayoutKobo: number;
  /** Settled ones included — any at all blocks deletion. */
  totalPositions: number;
  /** Empty until someone has traded it. Worst side first. */
  outcomes: OutcomeRisk[];
  worstCaseKobo: number;
  worstOutcomeId: string | null;
}

export interface WsMarket {
  id: string;
  title: string;
  rules: string;
  status: WsMarketStatus;
  outcomes: WsOutcome[];
  /** House edge in the two prices, basis points over ₩100. */
  marginBps: number;
  resolvedOutcomeId: string | null;
  exposure: WsMarketExposure;
}

export interface WsEvent {
  id: string;
  slug: string;
  title: string;
  category: string;
  description: string;
  imageUrl: string;
  resolutionSource: string;
  status: WsEventStatus;
  closesAt: string | null;
  resolutionDate: string | null;
  trades: number;
  stakedKobo: number;
  createdBy: string;
  createdAt: string | null;
  updatedAt: string | null;
  markets: WsMarket[];
}

export interface WsOutcomeInput {
  label: string;
  priceKobo: number;
}

export interface WsMarketInput {
  title: string;
  rules?: string;
  outcomes: WsOutcomeInput[];
}

export interface WsEventInput {
  title: string;
  category: string;
  description?: string;
  imageUrl?: string;
  resolutionSource?: string;
  closesAt?: string | null;
  resolutionDate?: string | null;
  status?: "draft" | "open";
  markets: WsMarketInput[];
}

export interface WsEventPatch {
  title?: string;
  category?: string;
  description?: string;
  imageUrl?: string;
  resolutionSource?: string;
  closesAt?: string | null;
  resolutionDate?: string | null;
  status?: "draft" | "open" | "closed" | "cancelled";
}

export interface WsMarketPatch {
  title?: string;
  rules?: string;
  status?: "open" | "closed";
  outcomes?: WsOutcomeInput[];
}

const WS_BASE = "/v1/admin/worldstreet/events";

export async function fetchWsEvents(): Promise<WsEvent[]> {
  const res = await apiFetch<{ data: { events: WsEvent[] } }>(WS_BASE);
  return res.data.events;
}

/** Every write returns the event as it now stands, so the desk re-renders from truth. */
async function writeWsEvent(
  url: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<WsEvent> {
  const res = await apiFetch<{ data: { event: WsEvent } }>(url, {
    method,
    body: JSON.stringify(body),
  });
  return res.data.event;
}

export function createWsEvent(input: WsEventInput): Promise<WsEvent> {
  return writeWsEvent(WS_BASE, "POST", input);
}

export function updateWsEvent(
  eventId: string,
  patch: WsEventPatch,
): Promise<WsEvent> {
  return writeWsEvent(`${WS_BASE}/${eventId}`, "PATCH", patch);
}

export function addWsMarket(
  eventId: string,
  input: WsMarketInput,
): Promise<WsEvent> {
  return writeWsEvent(`${WS_BASE}/${eventId}/markets`, "POST", input);
}

export function updateWsMarket(
  eventId: string,
  marketId: string,
  patch: WsMarketPatch,
): Promise<WsEvent> {
  return writeWsEvent(`${WS_BASE}/${eventId}/markets/${marketId}`, "PATCH", patch);
}

export async function deleteWsMarket(
  eventId: string,
  marketId: string,
): Promise<WsEvent> {
  const res = await apiFetch<{ data: { event: WsEvent } }>(
    `${WS_BASE}/${eventId}/markets/${marketId}`,
    { method: "DELETE" },
  );
  return res.data.event;
}

export async function deleteWsEvent(eventId: string): Promise<void> {
  await apiFetch(`${WS_BASE}/${eventId}`, { method: "DELETE" });
}

/**
 * Load-once-with-refresh for the desk's two read endpoints. Returns
 * `null` data until the first load lands so callers can tell "empty
 * queue" from "not loaded yet".
 */
export interface AdminResource<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  /** API error code, e.g. "FORBIDDEN" — the desk branches on this. */
  errorCode: string | null;
  /** HTTP status of the last failure (0 for network), e.g. 404 on an older API. */
  errorStatus: number | null;
  refresh: () => void;
}

export function useAdminResource<T>(
  /** Must be a stable reference — pass a module-level fetcher, not an inline arrow. */
  load: () => Promise<T>,
  enabled: boolean,
  /**
   * Bump to re-read from outside — for a resource whose data something
   * else on the page changes, so the owner of that action can say so.
   * The current figures stay on screen while the new ones land.
   */
  version = 0,
): AdminResource<T> {
  // One state object: the effect body itself never calls setState, only
  // its async callbacks do, so a load can't cascade renders.
  const [state, setState] = useState<{
    data: T | null;
    loading: boolean;
    error: string | null;
    errorCode: string | null;
    errorStatus: number | null;
  }>({ data: null, loading: true, error: null, errorCode: null, errorStatus: null });
  const [reloads, setReloads] = useState(0);

  const active = enabled && isApiConfigured();

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    void load()
      .then((data) => {
        if (!cancelled) {
          setState({
            data,
            loading: false,
            error: null,
            errorCode: null,
            errorStatus: null,
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState((s) => ({
          ...s,
          loading: false,
          error: err instanceof Error ? err.message : "Request failed",
          errorCode: err instanceof ApiError ? err.code : null,
          errorStatus: err instanceof ApiError ? err.status : null,
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [active, load, reloads, version]);

  return {
    ...state,
    // nothing is in flight when the resource is switched off
    loading: active && state.loading,
    refresh: () => {
      setState((s) => ({ ...s, loading: true }));
      setReloads((n) => n + 1);
    },
  };
}

/* ------------------------------------------------------------------ */
/* Book settings — how the book prices and limits bets                 */
/* ------------------------------------------------------------------ */

/**
 * Everything is stored in the API's own units — basis points, kobo,
 * seconds — and converted to points / % / credit only on screen.
 */
export interface BookSettings {
  /** Real-money betting on international (Polymarket) markets. */
  internationalTrading: boolean;
  /** Basis points of a 100-credit share added to Polymarket's price; 100 = 1 point. */
  polymarketSpreadBps: number;
  /** Basis points added to Bayse's price on every Local bet; our own markets take none. */
  localSpreadBps: number;
  /** Dollar↔credit conversion margin each way; 100 = 1%. */
  fxSpreadBps: number;
  /** Auto-adjusting spread: a market's exposed side rises 1 point per this much at risk, kobo, uncapped; 0 = off. */
  autoSpreadStepKobo: number;
  /** The highest price we sell a share at, kobo; 0 = no limit. */
  maxQuoteKobo: number;
  minStakeKobo: number;
  maxStakeKobo: number;
  /** The most the house may lose on one market. */
  maxMarketExposureKobo: number;
  /** How far a price may move before the user must re-confirm it. */
  priceToleranceKobo: number;
  /** Betting stops this long before a countdown market closes. */
  countdownCutoffSeconds: number;
  /** Alert the admins when the book's worst case reaches this loss; 0 = off. */
  lossAlertKobo: number;
  /**
   * Paused topics ("bitcoin", "btc"): matching markets take no bets and
   * leave the site; [] = nothing paused. Edited on the Paused markets card.
   */
  pausedTopics: string[];
  /**
   * Stopped topics: matching markets take no new bets, but stay on the
   * site and their open bets settle as normal. Absent on an older API.
   */
  stoppedTopics?: string[];
  /** The most one customer may stake on one market, all bets together, kobo; 0 = no cap. */
  maxStakePerMarketKobo: number;
  /** The share of the stake limits a reduced / restricted customer gets, whole percent. */
  reducedStakePct: number;
  restrictedStakePct: number;
  /** Markets matching earlyCloseTopics stop taking bets this many hours before their close; 0 = off. */
  earlyCloseHours: number;
  /** Which markets close early — counts anyone can watch. Edited on its own card. */
  earlyCloseTopics: string[];
  /** A customer's withdrawals in 24 hours reaching this wait for approval, kobo; 0 = off. */
  withdrawalReviewKobo: number;
  /** The most the whole book may stand to lose at once, kobo; bets adding past it are refused; 0 = off. */
  maxBookLossKobo: number;
  /** Each market type's own limits (Settings → Market types); absent on an older API. */
  marketTypeRules?: MarketTypeRules;
}

/** One market type's limits, on top of the book's own — the tighter wins. 0 = off for every field. */
export interface MarketTypeRule {
  /** Basis points added to the base margin; 100 = 1 point. */
  extraSpreadBps: number;
  /** Most per bet, kobo. */
  maxStakeKobo: number;
  /** Most per customer on one market, all bets together, kobo. */
  maxStakePerMarketKobo: number;
  /** Most per customer per day across the type, kobo. */
  maxDailyStakeKobo: number;
  /** The most the house may lose on one market of the type, kobo. */
  maxMarketLossKobo: number;
  /** The most the house may lose on the whole type today, kobo — then it closes until midnight. */
  maxDailyLossKobo: number;
  /** Count markets take bets only this many hours into their count. */
  betWindowHours: number;
}

export type MarketTypeRules = Record<string, MarketTypeRule>;

export type BookSettingKey = keyof BookSettings;

/** The settings that are numbers — every one but the on/off switch. */
export type NumericBookSettingKey = {
  [K in BookSettingKey]-?: BookSettings[K] extends number ? K : never;
}[BookSettingKey];

export interface SettingLimit {
  min: number;
  max: number;
}

/** One saved edit, from the audit trail. */
export interface BookSettingChange {
  field: BookSettingKey;
  /** A rules object for marketTypeRules; a number, switch or list otherwise. */
  from: number | boolean | string[] | MarketTypeRules;
  to: number | boolean | string[] | MarketTypeRules;
  by: string;
  at: string;
}

export interface BookSettingsState {
  settings: BookSettings;
  defaults: BookSettings;
  /** Allowed range per numeric setting, in the API's units. */
  limits: Partial<Record<NumericBookSettingKey, SettingLimit>>;
  /** Allowed range per market-type rule field; absent on an older API. */
  ruleLimits?: Partial<Record<keyof MarketTypeRule, SettingLimit>>;
  updatedAt: string | null;
  updatedBy: string | null;
  /** Newest first, up to 30. */
  history: BookSettingChange[];
}

/**
 * The API's envelope is `{ success, message, code }`, but the settings
 * routes may answer `{ success, error: { code, message } }`. Re-raise
 * the nested form as an ordinary ApiError so callers read `.message`
 * and `.code` the same way either way.
 */
function unwrapNestedError(err: unknown): unknown {
  if (!(err instanceof ApiError)) return err;
  const data = err.data;
  if (!data || typeof data !== "object" || !("error" in data)) return err;
  const nested = (data as { error?: unknown }).error;
  if (!nested || typeof nested !== "object") return err;
  const { message, code } = nested as { message?: unknown; code?: unknown };
  if (typeof message !== "string" || !message) return err;
  return new ApiError(message, err.status, {
    code: typeof code === "string" ? code : undefined,
    message,
  });
}

/**
 * Check an access key with the API before the desk keeps it — the
 * unlock form's one call. Resolves to the key's name ("josh"); throws
 * the API's refusal (401 INVALID_ADMIN_KEY) for a wrong one.
 */
export async function verifyAdminKey(key: string): Promise<{ label: string }> {
  const res = await apiFetch<{ data: { label: string; via: "key" | "clerk" } }>(
    "/v1/admin/whoami",
    { headers: { [ADMIN_KEY_HEADER]: key } },
  );
  // the API answers "key:<name>"; the desk shows the name
  return { label: res.data.label.replace(/^key:/, "") };
}

export async function fetchBookSettings(): Promise<BookSettingsState> {
  try {
    const res = await apiFetch<{ data: BookSettingsState }>("/v1/admin/settings");
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/**
 * Send only the settings that changed. Returns the whole state as it
 * now stands (history included), so the page re-renders from truth.
 * A rejected combination — say a minimum above the maximum — comes back
 * as 400 INVALID_SETTINGS with a message written for the admin.
 */
export async function updateBookSettings(
  patch: Partial<Omit<BookSettings, "marketTypeRules">> & {
    /** Only the types and fields present change. */
    marketTypeRules?: Record<string, Partial<MarketTypeRule>>;
  },
): Promise<BookSettingsState> {
  try {
    const res = await apiFetch<{ data: BookSettingsState }>("/v1/admin/settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/* ------------------------------------------------------------------ */
/* Traders — who is playing the book                                   */
/* ------------------------------------------------------------------ */

/**
 * `recent` last bet, newest first · `staked` most staked · `open` most
 * money in play now · `pnl` biggest winners · `losers` biggest losers
 * (realized P&L ascending) · `balance` · `trades` · `joined` newest.
 */
export const TRADER_SORTS = [
  "recent",
  "staked",
  "open",
  "pnl",
  "losers",
  "balance",
  "trades",
  "joined",
] as const;
export type TraderSort = (typeof TRADER_SORTS)[number];

export interface TraderRow {
  authUserId: string;
  username: string;
  displayName: string;
  email: string;
  avatar: string;
  joinedAt: string | null;
  balanceKobo: number;
  trades: number;
  openPositions: number;
  wonPositions: number;
  lostPositions: number;
  voidedPositions: number;
  stakedKobo: number;
  openStakeKobo: number;
  openPayoutKobo: number;
  /** Realized profit for the trader; the house's side of it is the inverse. */
  realizedPnlKobo: number;
  lastTradeAt: string | null;
  /** Set while the account is suspended; absent on an older API. */
  suspendedAt?: string | null;
  suspendedReason?: string;
  /** Set while its withdrawals are locked; absent on an older API. */
  withdrawalsLockedAt?: string | null;
  /** The share of the stake limits they get, who set it, when and why; absent on an older API. */
  stakeLevel?: StakeLevel;
  stakeLevelReason?: string;
  stakeLevelBy?: string;
  stakeLevelAt?: string | null;
}

/**
 * How much of the book's stake limits a customer gets: normal (all of
 * them), reduced or restricted (the shares set in Settings). The abuse
 * scan restricts who it flags; the desk sets it either way.
 */
export type StakeLevel = "normal" | "reduced" | "restricted";

export interface TraderSummary {
  users: number;
  traders: number;
  stakedKobo: number;
  openStakeKobo: number;
  realizedPnlKobo: number;
  balanceKobo: number;
}

export interface TraderList {
  traders: TraderRow[];
  total: number;
  summary: TraderSummary;
  truncated: boolean;
}

export interface TraderPosition {
  id: string;
  eventId: string;
  eventSlug: string;
  eventTitle: string;
  marketTitle: string;
  outcomeLabel: string;
  stakeKobo: number;
  priceKobo: number;
  potentialPayoutKobo: number;
  status: "open" | "won" | "lost" | "voided";
  /** Set when the desk reversed it after it settled — voided, but not a refund. */
  reversedFrom?: "won" | "lost" | "open" | null;
  reversalReason?: string | null;
  createdAt: string | null;
  settledAt: string | null;
}

export interface TraderLedgerEntry {
  id: string;
  type: string;
  amountKobo: number;
  balanceAfterKobo: number;
  description: string;
  createdAt: string | null;
}

export interface AccountAction {
  action: "suspend" | "reinstate" | "lock_withdrawals" | "unlock_withdrawals" | "stake_level";
  reason: string;
  by: string;
  at: string;
}

/** Every money movement of one kind on an account, all time. */
export interface MoneyTotal {
  /** The ledger type: conversion_in, conversion_out, trade_stake, payout, refund, reversal, debt_writeoff. */
  type: string;
  /** Signed: + into the balance, − out of it. */
  amountKobo: number;
  count: number;
}

export interface TraderDetail {
  trader: TraderRow;
  positions: TraderPosition[];
  ledger: TraderLedgerEntry[];
  /** What the balance is made of, by kind; absent on an older API. */
  money?: MoneyTotal[];
  /** Suspensions and reinstatements, newest first. */
  accountActions?: AccountAction[];
}

/** The people list. Searches username, display name and email. */
export async function fetchTraders(params: {
  search?: string;
  sort?: TraderSort;
  limit?: number;
  offset?: number;
  activeOnly?: boolean;
  suspendedOnly?: boolean;
  /** Only customers on a reduced or restricted stake level. */
  limitedOnly?: boolean;
}): Promise<TraderList> {
  const qs = new URLSearchParams();
  if (params.search) qs.set("search", params.search);
  if (params.sort) qs.set("sort", params.sort);
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.offset) qs.set("offset", String(params.offset));
  if (params.activeOnly) qs.set("activeOnly", "true");
  if (params.suspendedOnly) qs.set("suspendedOnly", "true");
  if (params.limitedOnly) qs.set("limitedOnly", "true");
  const res = await apiFetch<{ data: TraderList }>(
    `/v1/admin/traders?${qs.toString()}`,
  );
  return res.data;
}

/** One person's play: their positions and money movements, newest first. */
export async function fetchTrader(authUserId: string): Promise<TraderDetail> {
  const res = await apiFetch<{ data: TraderDetail }>(
    `/v1/admin/traders/${encodeURIComponent(authUserId)}`,
  );
  return res.data;
}

/**
 * A customer's WorldStreet dollar wallet, read live: spendable, and held
 * by the wallet (locked — a payout to their bank on its way, say). Cents.
 */
export interface WalletBalance {
  availableMinor: number;
  lockedMinor: number;
}

export interface TraderWallets {
  /** false: the API has no wallet connection, so nothing can be read. */
  configured: boolean;
  /** By customer; null where the wallet couldn't be read just now. */
  wallets: Record<string, WalletBalance | null>;
}

/** The wallets of the customers on screen (≤ 50 ids). */
export async function fetchTraderWallets(authUserIds: string[]): Promise<TraderWallets> {
  try {
    const res = await apiFetch<{ data: TraderWallets }>(
      `/v1/admin/traders/wallets?ids=${encodeURIComponent(authUserIds.join(","))}`,
    );
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export interface AccountActionResult {
  authUserId: string;
  suspended: boolean;
  suspendedAt: string | null;
  reason: string;
  /** Whether the customer's email went out; null when none was asked for. */
  emailed: boolean | null;
}

/**
 * Suspend an account: no new bets, no money in or out, until lifted. The
 * reason is the customer's to read; `notify` emails it to them.
 */
export const suspendAccount = (authUserId: string, params: { reason: string; notify: boolean }) =>
  adminPost<AccountActionResult>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/suspend`, params);

export const reinstateAccount = (authUserId: string, params: { reason: string; notify: boolean }) =>
  adminPost<AccountActionResult>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/reinstate`, params);

/** Stop an account withdrawing while it keeps betting; the note stays on the desk. */
export const lockWithdrawals = (authUserId: string, note: string) =>
  adminPost<{ locked: boolean }>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/lock-withdrawals`, { note });

export const unlockWithdrawals = (authUserId: string, note: string) =>
  adminPost<{ locked: boolean }>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/unlock-withdrawals`, { note });

/** Set a customer's stake level, with the desk's reason (never shown to them). */
export const setStakeLevel = (authUserId: string, level: StakeLevel, reason: string) =>
  adminPost<{ stakeLevel: StakeLevel }>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/stake-level`, {
    level,
    reason,
  });

/* ------------------------------------------------------------------ */
/* Support desk                                                        */
/* ------------------------------------------------------------------ */

export type SupportStatus = "open" | "answered" | "closed";
export type SupportCategory = "money" | "bets" | "account" | "other";

export const SUPPORT_CATEGORY_LABEL: Record<SupportCategory, string> = {
  money: "Deposits & withdrawals",
  bets: "A bet or market",
  account: "My account",
  other: "Something else",
};

export interface SupportTicketRow {
  ref: string;
  authUserId: string;
  email: string;
  username: string;
  category: SupportCategory;
  subject: string;
  status: SupportStatus;
  /** Who on the desk has it (their admin label); "" for nobody. Absent on an older API. */
  assignee?: string;
  /** When it should be answered by, while it waits on us; null otherwise. */
  dueAt?: string | null;
  createdAt: string | null;
  lastMessageAt: string;
  messageCount: number;
  /** Who wrote last — "customer" means it's waiting on us. */
  lastFrom: "customer" | "support";
  preview: string;
}

export type SupportOwner = "anyone" | "mine" | "unassigned";

export interface SupportInbox {
  tickets: SupportTicketRow[];
  total: number;
  counts: Record<SupportStatus, number>;
  /** Of the requests waiting on us: the asker's, nobody's, and past their reply-by time. */
  waiting?: { mine: number; unassigned: number; overdue: number };
  /** The asking admin's label — `assignee === me` is "You". */
  me?: string;
  mailConfigured: boolean;
}

/** A shared answer to a question that keeps coming; `{name}` and `{ref}` are filled in on use. */
export interface SavedReply {
  id: string;
  title: string;
  body: string;
  updatedBy: string;
  updatedAt: string | null;
}

export interface SupportMessage {
  from: "customer" | "support";
  body: string;
  /** Who on the desk wrote it; empty for the customer's. */
  by: string;
  at: string;
}

export interface SupportTicketDetail {
  ticket: Omit<SupportTicketRow, "messageCount" | "lastFrom" | "preview"> & { messages: SupportMessage[] };
  account: {
    joinedAt: string | null;
    balanceKobo: number;
    bets: number;
    suspendedAt: string | null;
    suspendedReason: string;
  };
}

export async function fetchSupportInbox(params: {
  status: SupportStatus | "all";
  owner?: SupportOwner;
  search?: string;
  offset?: number;
}): Promise<SupportInbox> {
  const qs = new URLSearchParams({ status: params.status });
  if (params.owner && params.owner !== "anyone") qs.set("owner", params.owner);
  if (params.search) qs.set("search", params.search);
  if (params.offset) qs.set("offset", String(params.offset));
  try {
    const res = await apiFetch<{ data: SupportInbox }>(`/v1/admin/support?${qs.toString()}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export async function fetchSupportTicket(ref: string): Promise<SupportTicketDetail> {
  try {
    const res = await apiFetch<{ data: SupportTicketDetail }>(`/v1/admin/support/${encodeURIComponent(ref)}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** Answer a request — added to the thread and emailed to the customer. */
export const replySupport = (ref: string, params: { message: string; close: boolean }) =>
  adminPost<{ ticket: SupportTicketDetail["ticket"]; emailed: boolean }>(
    `/v1/admin/support/${encodeURIComponent(ref)}/reply`,
    params,
  );

export const setSupportStatus = (ref: string, status: "open" | "closed") =>
  adminPost<{ ticket: SupportTicketDetail["ticket"] }>(`/v1/admin/support/${encodeURIComponent(ref)}/status`, {
    status,
  });

/** Take a request (from anyone), or put it back for someone else. */
export const assignSupport = (ref: string, to: "me" | "nobody") =>
  adminPost<{ ticket: SupportTicketDetail["ticket"] }>(`/v1/admin/support/${encodeURIComponent(ref)}/assign`, { to });

const SAVED_REPLIES = "/v1/admin/support/replies";

export async function fetchSavedReplies(): Promise<SavedReply[]> {
  try {
    const res = await apiFetch<{ data: { replies: SavedReply[] } }>(SAVED_REPLIES);
    return res.data.replies;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

export const createSavedReply = (reply: { title: string; body: string }) =>
  adminSend<{ reply: SavedReply }>("POST", SAVED_REPLIES, reply);

export const updateSavedReply = (id: string, reply: { title: string; body: string }) =>
  adminSend<{ reply: SavedReply }>("PUT", `${SAVED_REPLIES}/${encodeURIComponent(id)}`, reply);

export const deleteSavedReply = (id: string) =>
  adminSend<{ deleted: boolean }>("DELETE", `${SAVED_REPLIES}/${encodeURIComponent(id)}`);

/* ------------------------------------------------------------------ */
/* Abuse watch                                                         */
/* ------------------------------------------------------------------ */

/** Who a flagged row is about. */
export interface AbusePerson {
  authUserId: string;
  username: string;
  displayName: string;
  email: string;
  balanceKobo: number;
  suspendedAt: string | null;
  suspendedReason: string;
  /** Absent on an older API. */
  stakeLevel?: StakeLevel;
}

export interface OddsRow extends AbusePerson {
  bets: number;
  won: number;
  /** What the prices paid said they'd win. */
  expectedWins: number;
  /** Standard deviations above that — 3 is about 1 in 1,000 by luck. */
  z: number;
  avgPriceKobo: number;
  stakedKobo: number;
  profitKobo: number;
  markets: string[];
  lastBetAt: string | null;
}

export interface NearCertainRow extends AbusePerson {
  bets: number;
  won: number;
  avgPriceKobo: number;
  stakedKobo: number;
  profitKobo: number;
  markets: string[];
  lastBetAt: string | null;
}

export interface TwinRow {
  a: AbusePerson;
  b: AbusePerson;
  sharedMarkets: number;
  examples: string[];
  lastAt: string | null;
}

export interface CashOutRow extends AbusePerson {
  addedKobo: number;
  withdrawnKobo: number;
  extraKobo: number;
  betProfitKobo: number;
  reversedKobo: number;
}

export interface BelowZeroRow extends AbusePerson {
  owedKobo: number;
  /** Available in their WorldStreet dollar wallet, cents; null when the wallet couldn't say. */
  walletUsdMinor: number | null;
  reversedBets: number;
  /** Debt of theirs already written off — they were told they owe nothing. */
  waivedKobo: number;
}

export interface LedgerGapRow extends AbusePerson {
  ledgerKobo: number;
  gapKobo: number;
}

export interface WithdrawalCheckRow {
  refKey: string;
  /** Why it waits for approval; empty when the wallet just never confirmed it. */
  reason?: string;
  authUserId: string;
  username: string;
  email: string;
  amountKobo: number;
  amountUsdMinor: number;
  status: "unconfirmed" | "review" | "checking" | "paid" | "returned";
  lastCode: string;
  lastMessage: string;
  createdAt: string | null;
  resolvedBy: string;
  resolvedAt: string | null;
}

export interface AbuseWatch {
  days: number | null;
  beatingOdds: OddsRow[];
  nearCertain: NearCertainRow[];
  twins: TwinRow[];
  cashOut: CashOutRow[];
  ledgerGaps: LedgerGapRow[];
  withdrawals: WithdrawalCheckRow[];
  /** Absent on an API older than the list. */
  belowZero?: BelowZeroRow[];
}

/** The scans; `days` bounds the betting ones (0 = all time). */
export async function fetchAbuseWatch(days: number): Promise<AbuseWatch> {
  try {
    const res = await apiFetch<{ data: AbuseWatch }>(`/v1/admin/abuse?days=${days}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** One step of a wallet check: what was asked, and what the wallet did. */
export interface WalletCheckStep {
  key: string;
  label: string;
  status: "pass" | "fail" | "skip";
  detail: string;
}

export interface WalletCheckRun {
  id: string;
  account: string;
  verdict: "working" | "not_working";
  summary: string;
  steps: WalletCheckStep[];
  /** Cents the check left in that dollar wallet. */
  leftoverMinor: number;
  ranBy: string;
  ranAt: string;
}

/** The latest wallet checks, newest first. */
export async function fetchWalletChecks(): Promise<WalletCheckRun[]> {
  try {
    const res = await apiFetch<{ data: { runs: WalletCheckRun[] } }>("/v1/admin/wallet-check");
    return res.data.runs;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** Test the live wallet with 1 cent on one account, then take it back. */
export const runWalletCheck = (account: string) =>
  adminPost<WalletCheckRun>("/v1/admin/wallet-check", { account, confirm: "RUN" });

/** How many bets and how much money, on a set of a customer's bets. */
export interface BetTally {
  bets: number;
  won: number;
  lost: number;
  stakedKobo: number;
  profitKobo: number;
}

export interface BetReviewMarket extends BetTally {
  title: string;
  outcome: string;
  avgPriceKobo: number;
  firstAt: string;
  lastAt: string;
}

/** One customer's ₦90+ bets, counted from all their bets. */
export interface BetReviewRow {
  authUserId: string;
  username: string;
  displayName: string;
  email: string;
  suspendedAt: string | null;
  balanceKobo: number;
  allBets: number;
  high: BetTally;
  beforeTerms: BetTally;
  afterTerms: BetTally;
  highReversed: number;
  highRefunded: number;
  balanceCoversKobo: number;
  markets: BetReviewMarket[];
}

export async function fetchCustomerBetReview(authUserId: string): Promise<BetReviewRow> {
  try {
    const res = await apiFetch<{ data: BetReviewRow }>(`/v1/admin/traders/${encodeURIComponent(authUserId)}/high-price-bets`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** One customer with withdrawals waiting: their requests stacked, their money beside them. */
export interface WithdrawalPerson {
  authUserId: string;
  username: string;
  displayName: string;
  email: string;
  suspendedAt: string | null;
  suspendedReason: string;
  verdict: "clear" | "suspicious" | "fault" | "locked" | "suspended";
  withdrawalsLockedAt: string | null;
  /** Their open alerts. */
  flags: { id: string; kind: string; subject: string }[];
  /** In their Predict balance now, after what's set aside for these requests. */
  balanceKobo: number;
  heldKobo: number;
  heldUsdMinor: number;
  addedKobo: number;
  /** Really withdrawn: not failed, not still waiting. */
  paidOutKobo: number;
  betProfitKobo: number;
  reversedKobo: number;
  /** Oldest first. */
  requests: WithdrawalCheckRow[];
}

export interface WithdrawalDesk {
  people: WithdrawalPerson[];
  settled: WithdrawalCheckRow[];
}

export async function fetchWithdrawalDesk(): Promise<WithdrawalDesk> {
  try {
    const res = await apiFetch<{ data: WithdrawalDesk }>("/v1/admin/withdrawals");
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** One account's money right now, for the guided deposit and withdrawal test. */
export interface TestAccount {
  username: string;
  suspended: boolean;
  flagged: boolean;
  /** Null when the wallet couldn't say; `walletError` says why. */
  dollarsMinor: number | null;
  lockedMinor: number | null;
  walletError: string;
  balanceKobo: number;
  /** Null until an admin sets a rate. */
  usdToNgn: number | null;
  ngnToUsd: number | null;
  reviewKobo: number;
}

export async function fetchTestAccount(account: string): Promise<TestAccount> {
  try {
    const res = await apiFetch<{ data: TestAccount }>(`/v1/admin/wallet-check/account?account=${encodeURIComponent(account)}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** Settle a withdrawal the wallet never confirmed. */
export const resolveWithdrawal = (refKey: string, action: "retry" | "paid" | "return") =>
  adminPost<{ status: string; message: string }>("/v1/admin/withdrawal-checks/resolve", { refKey, action });

/* ------------------------------------------------------------------ */
/* Alerts                                                              */
/* ------------------------------------------------------------------ */

export type AlertKind = "risk" | "abuse" | "fault" | "settlement" | "withdrawal" | "test" | "other";

/** One condition the API has alerted on, with every time it fired. */
export interface AlertItem {
  id: string;
  kind: AlertKind;
  subject: string;
  /** The latest firing's details, as emailed. */
  detail: Record<string, unknown>;
  /** The market it's about, when there's one — what the fix acts on. */
  eventId: string;
  marketId: string;
  count: number;
  firstAt: string;
  lastAt: string;
  status: "open" | "resolved";
  /** Fired again in the last few minutes — still happening. */
  active: boolean;
  resolvedBy: string;
  resolvedAt: string | null;
  note: string;
  /** The customers it's about; absent on an older API. */
  people?: AlertPerson[];
}

/** A customer an alert is about, enough to act on them from the alert. */
export interface AlertPerson {
  authUserId: string;
  username: string;
  displayName: string;
  email: string;
  suspendedAt: string | null;
  suspendedReason: string;
  /** Absent on an older API. */
  withdrawalsLockedAt?: string | null;
}

export interface AlertsView {
  alerts: AlertItem[];
  counts: { open: number; resolved: number };
  /** Waiting on the desk elsewhere. */
  waiting: { support: number; withdrawals: number };
}

export async function fetchAlerts(status: "open" | "resolved" | "all"): Promise<AlertsView> {
  try {
    const res = await apiFetch<{ data: AlertsView }>(`/v1/admin/alerts?status=${status}`);
    return res.data;
  } catch (err) {
    throw unwrapNestedError(err);
  }
}

/** Mark an alert settled; it opens again if the condition fires again. */
export const settleAlert = (id: string, note: string) =>
  adminPost<{ id: string }>("/v1/admin/alerts/resolve", { id, note });
