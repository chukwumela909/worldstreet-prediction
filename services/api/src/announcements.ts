import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";
import { config } from "./config.js";
import { siteUrl } from "./links.js";
import { User } from "./models.js";
import {
  classifyMarket,
  MARKET_TYPE_LABEL,
  TYPE_WORDS,
  type MarketType,
  type WordType,
} from "./trading/market-types.js";
import { Position, WorldstreetEvent } from "./trading/models.js";
import { pausedPattern } from "./trading/paused.js";

/**
 * Announcements: the desk's emails to customers — "Social media markets
 * are back", say. Composed on Customers → Announcements: a subject, a
 * headline, the message in paragraphs and an optional button, to
 * everyone, the customers who bet in the last 30 days, or those who've
 * bet on one type of market (market-types.ts).
 *
 * Every announcement carries an unsubscribe link (and the one-click
 * List-Unsubscribe header mail apps show); a customer who uses it never
 * gets another, while notices about their own money (refunds, replies)
 * still go. Suspended accounts are left out.
 *
 * Sending is a background job, safe across restarts and instances: one
 * delivery row per customer (unique), claimed a batch at a time, sent
 * through Resend's batch endpoint with an idempotency key made from the
 * batch — so a batch retried after a crash is the same request, which
 * Resend answers without sending twice. Recipients are never logged.
 */

/* ---------------- records ---------------- */

export const AUDIENCE_KINDS = ["all", "active30", "type"] as const;
export type AudienceKind = (typeof AUDIENCE_KINDS)[number];
/** The types a "bet on…" audience can name: everything but the catch-all. */
export const AUDIENCE_TYPES = ["social", "ratings", "updown", "views", "sports", "ours"] as const;
export type AudienceType = (typeof AUDIENCE_TYPES)[number];

export const ANNOUNCEMENT_STATUSES = ["sending", "sent", "stopped"] as const;

const announcementSchema = new Schema(
  {
    announcementId: { type: String, required: true, unique: true, default: () => randomUUID() },
    subject: { type: String, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    buttonLabel: { type: String, default: "" },
    buttonUrl: { type: String, default: "" },
    audience: { type: String, enum: AUDIENCE_KINDS, required: true },
    audienceType: { type: String, default: "" },
    status: { type: String, enum: ANNOUNCEMENT_STATUSES, default: "sending", index: true },
    recipients: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    /** The last thing Resend said when it refused — shown on the desk. */
    lastError: { type: String, default: "" },
    createdBy: { type: String, required: true },
    stoppedBy: { type: String, default: "" },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export const DELIVERY_STATUSES = ["queued", "sending", "sent", "failed"] as const;

const deliverySchema = new Schema(
  {
    announcementId: { type: String, required: true },
    authUserId: { type: String, required: true },
    email: { type: String, required: true },
    name: { type: String, default: "" },
    status: { type: String, enum: DELIVERY_STATUSES, default: "queued" },
    /** The batch that claimed it; a batch retried keeps its key. */
    batchKey: { type: String, default: "" },
    claimedAt: { type: Date, default: null },
    /** When its batch was first sent: Resend honours the batch's key for 24 hours from then. */
    firstClaimedAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    error: { type: String, default: "" },
  },
  { timestamps: true },
);
// one email per customer per announcement, whatever happens
deliverySchema.index({ announcementId: 1, authUserId: 1 }, { unique: true });
deliverySchema.index({ announcementId: 1, status: 1 });
deliverySchema.index({ batchKey: 1 });

export type IAnnouncement = InferSchemaType<typeof announcementSchema> & { _id: mongoose.Types.ObjectId };
export type IDelivery = InferSchemaType<typeof deliverySchema> & { _id: mongoose.Types.ObjectId };

export const Announcement: Model<IAnnouncement> =
  (mongoose.models.Announcement as Model<IAnnouncement>) ??
  mongoose.model<IAnnouncement>("Announcement", announcementSchema);
export const AnnouncementDelivery: Model<IDelivery> =
  (mongoose.models.AnnouncementDelivery as Model<IDelivery>) ??
  mongoose.model<IDelivery>("AnnouncementDelivery", deliverySchema);

/* ---------------- content ---------------- */

export interface AnnouncementContent {
  subject: string;
  title: string;
  /** Paragraphs split by a blank line; `{name}` becomes the customer's name. */
  body: string;
  buttonLabel: string;
  /** A path on the site ("/?category=…") or an https link. */
  buttonUrl: string;
}

export interface Audience {
  kind: AudienceKind;
  type?: AudienceType | undefined;
}

export class AnnouncementError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** The button's absolute link, or "" for no button. Throws on a link we won't send. */
export function buttonHref(c: Pick<AnnouncementContent, "buttonLabel" | "buttonUrl">): string {
  const label = c.buttonLabel.trim();
  const url = c.buttonUrl.trim();
  if (!label && !url) return "";
  if (!label || !url) throw new AnnouncementError("A button needs both a label and a link", "INVALID_BUTTON");
  if (url.startsWith("/") && !url.startsWith("//")) {
    const abs = siteUrl(url);
    if (!abs) throw new AnnouncementError("SITE_URL isn't set, so a site link can't be built", "NO_SITE_URL");
    return abs;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return parsed.toString();
  } catch {
    /* falls through */
  }
  throw new AnnouncementError("The button link must be a site path like /markets or an https:// link", "INVALID_BUTTON");
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const paragraphs = (body: string, name: string) =>
  body
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.trim().replace(/\{name\}/g, name))
    .filter(Boolean);

/*
 * The email's look: the site's dark shell and gold, as hex — mail apps
 * read no CSS variables. Kept to tables and inline styles, which every
 * client renders.
 */
const EMAIL = {
  page: "#0f0f0f",
  card: "#141414",
  line: "#222222",
  text: "#f2f2f2",
  muted: "#a3a3a3",
  gold: "#e2b43f",
  onGold: "#111111",
  font: "'Instrument Sans', -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
};

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/** The announcement as one customer gets it. `unsubscribeUrl` null = a preview or test (shown as a dead link). */
export function renderAnnouncement(c: AnnouncementContent, name: string, unsubscribeUrl: string | null): RenderedEmail {
  const href = buttonHref(c);
  const paras = paragraphs(c.body, name || "there");
  const unsub = unsubscribeUrl ?? "#";
  const button = href
    ? `<tr><td style="padding:8px 32px 32px"><a href="${esc(href)}" style="display:inline-block;background:${EMAIL.gold};color:${EMAIL.onGold};font-weight:600;font-size:15px;text-decoration:none;padding:12px 22px;border-radius:8px">${esc(c.buttonLabel.trim())}</a></td></tr>`
    : "";
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;background:${EMAIL.page}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${EMAIL.page};font-family:${EMAIL.font}">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 20px;font-size:17px;font-weight:700;color:${EMAIL.text}">World<span style="color:${EMAIL.gold}">Street</span> <span style="font-weight:500;color:${EMAIL.muted}">Predict</span></td></tr>
<tr><td style="background:${EMAIL.card};border:1px solid ${EMAIL.line};border-radius:12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="padding:32px 32px 8px;font-size:24px;line-height:1.25;font-weight:700;color:${EMAIL.text}">${esc(c.title.trim())}</td></tr>
${paras.map((p) => `<tr><td style="padding:8px 32px;font-size:15px;line-height:1.6;color:${EMAIL.text}">${esc(p).replace(/\n/g, "<br>")}</td></tr>`).join("\n")}
${button || `<tr><td style="padding:0 0 24px"></td></tr>`}
</table></td></tr>
<tr><td style="padding:20px 4px 0;font-size:12px;line-height:1.6;color:${EMAIL.muted}">You're getting this because you have a WorldStreet Predict account. We'll never ask for your password or PIN by email.<br><a href="${esc(unsub)}" style="color:${EMAIL.muted};text-decoration:underline">Unsubscribe from announcements</a></td></tr>
</table></td></tr></table>
</body></html>`;
  const text = [
    c.title.trim(),
    "",
    ...paras.flatMap((p) => [p, ""]),
    ...(href ? [`${c.buttonLabel.trim()}: ${href}`, ""] : []),
    "—",
    "You're getting this because you have a WorldStreet Predict account. We'll never ask for your password or PIN by email.",
    `Unsubscribe from announcements: ${unsub}`,
  ].join("\n");
  return { subject: c.subject.trim(), html, text };
}

/* ---------------- unsubscribe tokens ---------------- */

/** A key of its own, derived from a secret the API already holds — nothing new to configure. */
const tokenKey = () => createHash("sha256").update(`announcements-unsubscribe:${config.CLERK_SECRET_KEY}`).digest();
const sign = (authUserId: string) =>
  createHmac("sha256", tokenKey()).update(`unsub:v1:${authUserId}`).digest("base64url").slice(0, 32);

/** The customer's unsubscribe token: who they are, and proof we made it. Never expires. */
export function unsubscribeToken(authUserId: string): string {
  return `${Buffer.from(authUserId, "utf8").toString("base64url")}.${sign(authUserId)}`;
}

/** The customer a token names, or null when it isn't one of ours. */
export function readUnsubscribeToken(token: string): string | null {
  const [idPart, sig] = token.split(".");
  if (!idPart || !sig) return null;
  const authUserId = Buffer.from(idPart, "base64url").toString("utf8");
  if (!authUserId || authUserId.length > 200) return null;
  const expected = Buffer.from(sign(authUserId));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given) ? authUserId : null;
}

export const unsubscribeLink = (authUserId: string) =>
  siteUrl(`/unsubscribe?token=${encodeURIComponent(unsubscribeToken(authUserId))}`);
const oneClickLink = (authUserId: string) =>
  siteUrl(`/unsubscribe/one-click?token=${encodeURIComponent(unsubscribeToken(authUserId))}`);

/** Opt out (or back in). Unknown customers are a no-op; true when the token was good. */
export async function setOptOut(token: string, out: boolean): Promise<boolean> {
  const authUserId = readUnsubscribeToken(token);
  if (!authUserId) return false;
  await User.updateOne({ authUserId }, { $set: { announcementsOptOutAt: out ? new Date() : null } });
  return true;
}

/* ---------------- audience ---------------- */

const DAY_MS = 86_400_000;

/** The customers an audience names, before opt-outs and suspensions. */
async function audienceIds(a: Audience, now: number): Promise<Set<string> | "all"> {
  if (a.kind === "all") return "all";
  if (a.kind === "active30") {
    const ids: string[] = await Position.distinct("authUserId", { createdAt: { $gte: new Date(now - 30 * DAY_MS) } });
    return new Set(ids);
  }
  const type = a.type;
  if (!type) throw new AnnouncementError("Pick the type of market", "INVALID_AUDIENCE");
  if (type === "ours") {
    const eventIds: string[] = await WorldstreetEvent.distinct("eventId");
    return new Set<string>(await Position.distinct("authUserId", { eventId: { $in: eventIds } }));
  }
  // the type's words find the candidates; the classifier decides (a
  // narrower type's words win, as on every order)
  const pattern = pausedPattern(TYPE_WORDS[type as WordType])!;
  const ids = new Set<string>();
  const cursor = Position.find(
    {
      $or: [
        { marketType: type },
        { eventTitle: pattern },
        { eventSlug: pattern },
        { marketTitle: pattern },
      ],
    },
    { authUserId: 1, eventTitle: 1, eventSlug: 1, marketTitle: 1, marketType: 1 },
  )
    .lean()
    .cursor();
  for await (const p of cursor) {
    const t: MarketType = p.marketType ? (p.marketType as MarketType) : classifyMarket(p);
    if (t === type) ids.add(p.authUserId);
  }
  return ids;
}

interface Recipient {
  authUserId: string;
  email: string;
  name: string;
}

/** Who'd get it now: the audience, less opt-outs, suspended accounts and repeated addresses. */
export async function resolveAudience(a: Audience, now = Date.now()): Promise<Recipient[]> {
  const ids = await audienceIds(a, now);
  const users = await User.find(
    {
      ...(ids === "all" ? {} : { authUserId: { $in: [...ids] } }),
      suspendedAt: null,
      announcementsOptOutAt: null,
      email: { $regex: /@/ },
    },
    { authUserId: 1, email: 1, displayName: 1, username: 1 },
  ).lean();
  const seen = new Set<string>();
  const out: Recipient[] = [];
  for (const u of users) {
    const email = u.email.trim().toLowerCase();
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ authUserId: u.authUserId, email, name: (u.displayName || u.username || "").split(" ")[0] ?? "" });
  }
  return out;
}

export const audienceLabel = (a: { audience: string; audienceType?: string | null }) =>
  a.audience === "all"
    ? "Everyone"
    : a.audience === "active30"
      ? "Bet in the last 30 days"
      : `Bet on ${MARKET_TYPE_LABEL[(a.audienceType ?? "other") as MarketType]?.toLowerCase() ?? a.audienceType}`;

/* ---------------- sending ---------------- */

/** The sender's pacing, overridable only so the smoke test needn't wait minutes; production never sets these. */
function knob(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

const RESEND_EMAIL = "https://api.resend.com/emails";
const RESEND_BATCH = "https://api.resend.com/emails/batch";
const TIMEOUT_MS = 20_000;
/** Resend takes up to 100 emails a batch request. */
const BATCH_SIZE = 100;
/** One request a little over a second apart — Resend's default is 2 a second, shared with the alerts. */
const GAP_MS = knob("ANNOUNCE_GAP_MS", 1_200);
/** After Resend says "slow down" or is down, how long before trying again. */
const BACKOFF_MS = knob("ANNOUNCE_BACKOFF_MS", 60_000);
/** A claimed batch older than this was cut off mid-send (a restart); it's retried with its own key. */
const STALE_CLAIM_MS = knob("ANNOUNCE_STALE_MS", 5 * 60_000);
/** Resend keeps an idempotency key 24 hours; a batch claimed longer ago than that can't be retried safely. */
const IDEMPOTENCY_WINDOW_MS = 23 * 3_600_000;
const POLL_MS = knob("ANNOUNCE_POLL_MS", 15_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function announcementSender(): string {
  return config.CUSTOMER_EMAIL_FROM || config.ALERT_EMAIL_FROM;
}

export function isAnnouncementMailConfigured(): boolean {
  return Boolean(config.RESEND_API_KEY && announcementSender() && config.SITE_URL);
}

type SendResult = { ok: true } | { ok: false; retry: boolean; error: string };

async function resendPost(url: string, body: unknown, idempotencyKey?: string): Promise<SendResult> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 300);
    let message = text;
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? text;
    } catch {
      /* plain text */
    }
    return { ok: false, retry: res.status === 429 || res.status >= 500, error: `Resend ${res.status}: ${message}` };
  } catch (err) {
    return { ok: false, retry: true, error: `Resend unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function emailFor(c: AnnouncementContent, r: Pick<Recipient, "authUserId" | "email" | "name">) {
  const unsub = unsubscribeLink(r.authUserId);
  const oneClick = oneClickLink(r.authUserId);
  const mail = renderAnnouncement(c, r.name, unsub);
  return {
    from: announcementSender(),
    to: [r.email],
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
    headers: {
      ...(oneClick ? { "List-Unsubscribe": `<${oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}),
    },
  };
}

/** One test copy to the desk's own address. Throws when Resend refuses it. */
export async function sendTest(c: AnnouncementContent, to: string, log: FastifyBaseLogger): Promise<void> {
  if (!isAnnouncementMailConfigured()) {
    throw new AnnouncementError("Email isn't set up (RESEND_API_KEY, a sender and SITE_URL)", "MAIL_NOT_CONFIGURED");
  }
  const mail = renderAnnouncement(c, "there", null);
  const result = await resendPost(RESEND_EMAIL, {
    from: announcementSender(),
    to: [to],
    subject: `[Test] ${mail.subject}`,
    html: mail.html,
    text: mail.text,
  });
  if (!result.ok) {
    log.error({ error: result.error }, "announcement test rejected");
    throw new AnnouncementError(result.error, "MAIL_REJECTED");
  }
}

/** Queue an announcement to everyone in its audience and start sending. */
export async function createAnnouncement(
  c: AnnouncementContent,
  a: Audience,
  createdBy: string,
  recipients: Recipient[],
): Promise<IAnnouncement> {
  const doc = await Announcement.create({
    subject: c.subject.trim(),
    title: c.title.trim(),
    body: c.body.trim(),
    buttonLabel: c.buttonLabel.trim(),
    buttonUrl: c.buttonUrl.trim(),
    audience: a.kind,
    audienceType: a.kind === "type" ? (a.type ?? "") : "",
    recipients: recipients.length,
    createdBy,
    status: recipients.length > 0 ? "sending" : "sent",
    finishedAt: recipients.length > 0 ? null : new Date(),
  });
  for (let i = 0; i < recipients.length; i += 1_000) {
    await AnnouncementDelivery.insertMany(
      recipients.slice(i, i + 1_000).map((r) => ({
        announcementId: doc.announcementId,
        authUserId: r.authUserId,
        email: r.email,
        name: r.name,
      })),
      { ordered: false },
    ).catch((err: unknown) => {
      // a duplicate is the unique index doing its job; anything else is real
      if (!(err && typeof err === "object" && "code" in err && err.code === 11000)) throw err;
    });
  }
  kickSender();
  return doc;
}

/** Stop sending: what's still queued stays unsent. */
export async function stopAnnouncement(announcementId: string, by: string): Promise<IAnnouncement | null> {
  return Announcement.findOneAndUpdate(
    { announcementId, status: "sending" },
    { $set: { status: "stopped", stoppedBy: by, finishedAt: new Date() } },
    { returnDocument: "after" },
  );
}

async function refreshCounts(announcementId: string): Promise<void> {
  const rows = await AnnouncementDelivery.aggregate<{ _id: string; n: number }>([
    { $match: { announcementId } },
    { $group: { _id: "$status", n: { $sum: 1 } } },
  ]);
  const n = (s: string) => rows.find((r) => r._id === s)?.n ?? 0;
  const pending = n("queued") + n("sending");
  await Announcement.updateOne({ announcementId }, { $set: { sent: n("sent"), failed: n("failed") } });
  if (pending === 0) {
    await Announcement.updateOne(
      { announcementId, status: "sending" },
      { $set: { status: "sent", finishedAt: new Date() } },
    );
  }
}

/**
 * Claim the next batch: a stale batch first (cut off by a restart — it
 * goes again under its own key), else up to 100 queued rows under a new
 * key. Claims are per row and conditional, so two instances never take
 * the same row.
 */
async function claimBatch(announcementId: string, now: number): Promise<{ key: string; rows: IDelivery[] } | null> {
  const stale = await AnnouncementDelivery.findOne(
    { announcementId, status: "sending", claimedAt: { $lt: new Date(now - STALE_CLAIM_MS) } },
    { batchKey: 1, claimedAt: 1, firstClaimedAt: 1 },
  ).lean();
  if (stale) {
    if (now - (stale.firstClaimedAt ?? stale.claimedAt)!.getTime() > IDEMPOTENCY_WINDOW_MS) {
      // too old to retry without risking a second copy: count it failed
      await AnnouncementDelivery.updateMany(
        { batchKey: stale.batchKey, status: "sending" },
        { $set: { status: "failed", error: "Cut off mid-send and too old to retry safely" } },
      );
      return claimBatch(announcementId, now);
    }
    const claimed = await AnnouncementDelivery.updateMany(
      { batchKey: stale.batchKey, status: "sending", claimedAt: stale.claimedAt ?? null },
      { $set: { claimedAt: new Date(now) } },
    );
    if (claimed.modifiedCount > 0) {
      const rows = await AnnouncementDelivery.find({ batchKey: stale.batchKey, status: "sending" }).lean();
      return { key: stale.batchKey, rows };
    }
  }
  const candidates = await AnnouncementDelivery.find({ announcementId, status: "queued" }, { _id: 1 })
    .sort({ _id: 1 })
    .limit(BATCH_SIZE)
    .lean();
  if (candidates.length === 0) return null;
  const key = `${announcementId}:${randomUUID()}`;
  await AnnouncementDelivery.updateMany(
    { _id: { $in: candidates.map((c) => c._id) }, status: "queued" },
    { $set: { status: "sending", batchKey: key, claimedAt: new Date(now), firstClaimedAt: new Date(now) } },
  );
  const rows = await AnnouncementDelivery.find({ batchKey: key, status: "sending" }).lean();
  return rows.length > 0 ? { key, rows } : claimBatch(announcementId, now);
}

/** Send one claimed batch; returns false when Resend wants us to back off. */
async function sendBatch(a: IAnnouncement, batch: { key: string; rows: IDelivery[] }, log: FastifyBaseLogger): Promise<boolean> {
  const content: AnnouncementContent = {
    subject: a.subject,
    title: a.title,
    body: a.body,
    buttonLabel: a.buttonLabel ?? "",
    buttonUrl: a.buttonUrl ?? "",
  };
  const ids = batch.rows.map((r) => r._id);
  const result = await resendPost(
    RESEND_BATCH,
    batch.rows.map((r) => emailFor(content, r)),
    batch.key,
  );
  if (result.ok) {
    await AnnouncementDelivery.updateMany({ _id: { $in: ids } }, { $set: { status: "sent", sentAt: new Date() } });
    return true;
  }
  await Announcement.updateOne({ announcementId: a.announcementId }, { $set: { lastError: result.error } });
  if (result.retry) {
    // the rows stay claimed under this key and go again, as the same
    // request, once the claim goes stale
    log.warn({ announcementId: a.announcementId, error: result.error }, "announcement batch deferred");
    return false;
  }
  // refused outright (one bad address fails a batch): send each alone to find it
  log.warn({ announcementId: a.announcementId, error: result.error }, "announcement batch refused; sending one by one");
  for (const row of batch.rows) {
    await sleep(GAP_MS);
    const one = await resendPost(RESEND_EMAIL, emailFor(content, row), `${batch.key}:${row._id.toString()}`);
    if (one.ok) {
      await AnnouncementDelivery.updateOne({ _id: row._id }, { $set: { status: "sent", sentAt: new Date() } });
    } else if (one.retry) {
      return false; // the rest of the batch stays claimed and goes again
    } else {
      await AnnouncementDelivery.updateOne({ _id: row._id }, { $set: { status: "failed", error: one.error } });
    }
  }
  return true;
}

let running: Promise<void> | null = null;
let stopped = false;
let senderLog: FastifyBaseLogger | null = null;

/** Work through every announcement that's sending until none has anything left. */
async function drain(log: FastifyBaseLogger): Promise<void> {
  if (!isAnnouncementMailConfigured()) return;
  for (;;) {
    if (stopped) return;
    const active = await Announcement.find({ status: "sending" }).sort({ createdAt: 1 }).lean();
    if (active.length === 0) return;
    let progressed = false;
    for (const a of active) {
      if (stopped) return;
      const batch = await claimBatch(a.announcementId, Date.now());
      if (!batch) {
        await refreshCounts(a.announcementId);
        continue;
      }
      // the desk may have pressed Stop while this was being claimed
      const still = await Announcement.exists({ announcementId: a.announcementId, status: "sending" });
      if (!still) {
        await AnnouncementDelivery.updateMany(
          { batchKey: batch.key, status: "sending" },
          { $set: { status: "queued", batchKey: "", claimedAt: null } },
        );
        continue;
      }
      const ok = await sendBatch(a, batch, log);
      await refreshCounts(a.announcementId);
      if (!ok) {
        await sleep(BACKOFF_MS);
      } else {
        progressed = true;
        await sleep(GAP_MS);
      }
    }
    // nothing sendable right now (only batches waiting out a retry): the poll comes back
    if (!progressed) return;
  }
}

function runOnce(): void {
  if (running || stopped || !senderLog) return;
  const log = senderLog;
  running = drain(log)
    .catch((err: unknown) => log.error({ err }, "announcement sender failed"))
    .finally(() => {
      running = null;
    });
}

/** Start sending now rather than at the next poll. */
export function kickSender(): void {
  runOnce();
}

/** Starts the background sender (and resumes anything a restart cut off); returns the stop. */
export function startAnnouncementSender(log: FastifyBaseLogger): () => void {
  senderLog = log;
  stopped = false;
  const timer = setInterval(runOnce, POLL_MS);
  timer.unref();
  runOnce();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** The one-per-customer guarantee must exist before the first send can race it. */
export async function ensureAnnouncementIndexes(): Promise<void> {
  await Promise.all([Announcement.init(), AnnouncementDelivery.init()]);
}
