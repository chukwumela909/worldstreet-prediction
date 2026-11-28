/**
 * Announcements: the email as rendered (escaped, with its button and
 * unsubscribe link), the signed unsubscribe token, who an audience
 * reaches (opt-outs, suspensions and repeated addresses left out), and
 * the background sender — every recipient exactly once, in batches with
 * an idempotency key, resumed after a cut-off batch under the same key,
 * backing off when Resend says slow down, and isolating one bad address.
 * Resend is answered by a stub; the database is in memory.
 *
 *   npx tsx scripts/announcements-smoke.mts
 */
process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://placeholder";
process.env.CLERK_PUBLISHABLE_KEY = "pk_test_ZmFrZS5jbGVyay5hY2NvdW50cy5kZXYk";
process.env.CLERK_SECRET_KEY = "sk_test_fake";
process.env.SETTLEMENT_POLL_SECONDS = "0";
process.env.RESEND_API_KEY = "re_test_fake";
process.env.CUSTOMER_EMAIL_FROM = "WorldStreet <news@example.test>";
process.env.SITE_URL = "https://predict.example.test";
// pace the sender for a test, not for Resend
process.env.ANNOUNCE_GAP_MS = "5";
process.env.ANNOUNCE_BACKOFF_MS = "50";
process.env.ANNOUNCE_STALE_MS = "200";
process.env.ANNOUNCE_POLL_MS = "100";

import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

const ann = await import("../src/announcements.js");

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
const throwsCode = (fn: () => unknown): string => {
  try {
    fn();
    return "ok";
  } catch (err) {
    return err instanceof ann.AnnouncementError ? err.code : String(err);
  }
};

/* ---------------- no database needed ---------------- */
console.log("the email");
const content = {
  subject: "Social media markets are back",
  title: "They're <back>",
  body: "Hi {name},\n\nPredict the posts.\nLine two.\n\n<script>alert(1)</script>",
  buttonLabel: "See social markets",
  buttonUrl: "/?category=social",
};
const mail = ann.renderAnnouncement(content, "Ada", "https://predict.example.test/unsubscribe?token=abc");
check("the headline is escaped", mail.html.includes("They&#39;re &lt;back&gt;"));
check("{name} becomes the name", mail.html.includes("Hi Ada,") && mail.text.includes("Hi Ada,"));
check("a script in the body is only text", !mail.html.includes("<script>") && mail.html.includes("&lt;script&gt;"));
check("a single line break is kept", mail.html.includes("Predict the posts.<br>Line two."));
check("the button links to the site", mail.html.includes('href="https://predict.example.test/?category=social"'));
check("the unsubscribe link is in both parts", mail.html.includes("unsubscribe?token=abc") && mail.text.includes("unsubscribe?token=abc"));
check("no button when none is given", !ann.renderAnnouncement({ ...content, buttonLabel: "", buttonUrl: "" }, "", null).html.includes("border-radius:8px\">"));
check("a javascript: link is refused", throwsCode(() => ann.buttonHref({ buttonLabel: "x", buttonUrl: "javascript:alert(1)" })) === "INVALID_BUTTON");
check("plain http is refused", throwsCode(() => ann.buttonHref({ buttonLabel: "x", buttonUrl: "http://example.com" })) === "INVALID_BUTTON");
check("a label with no link is refused", throwsCode(() => ann.buttonHref({ buttonLabel: "x", buttonUrl: "" })) === "INVALID_BUTTON");
check("an https link is fine", ann.buttonHref({ buttonLabel: "x", buttonUrl: "https://wa.me/123" }) === "https://wa.me/123");

console.log("unsubscribe token");
const tok = ann.unsubscribeToken("user_abc");
check("a token names its customer", ann.readUnsubscribeToken(tok) === "user_abc");
check("a tampered token is refused", ann.readUnsubscribeToken(`${tok.split(".")[0]}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`) === null);
const other = ann.unsubscribeToken("user_xyz");
check("one customer's signature doesn't fit another", ann.readUnsubscribeToken(`${tok.split(".")[0]}.${other.split(".")[1]}`) === null);
check("garbage is refused", ann.readUnsubscribeToken("not-a-token") === null);

/* ---------------- with a database ---------------- */
const mongod = await MongoMemoryServer.create();
await mongoose.connect(mongod.getUri(), { dbName: "test" });
const { User } = await import("../src/models.js");
const { Position, WorldstreetEvent, ensureTradingIndexes } = await import("../src/trading/models.js");
await ensureTradingIndexes();
await ann.ensureAnnouncementIndexes();

const log = { info() {}, warn() {}, error() {} } as unknown as import("fastify").FastifyBaseLogger;

// customers: 230 ordinary, plus the ones an audience must leave out
const users = Array.from({ length: 230 }, (_, i) => ({
  authUserId: `u${i}`,
  email: `u${i}@example.test`,
  username: `user${i}`,
  displayName: `User ${i}`,
}));
await User.insertMany([
  ...users,
  { authUserId: "out", email: "out@example.test", username: "out", displayName: "Out", announcementsOptOutAt: new Date() },
  { authUserId: "susp", email: "susp@example.test", username: "susp", displayName: "Susp", suspendedAt: new Date() },
  { authUserId: "dup", email: "U1@example.test", username: "dup", displayName: "Dup" },
  { authUserId: "bad", email: "bad@example.test", username: "bad", displayName: "Bad" },
]);
let pk = 0;
const position = (authUserId: string, eventTitle: string, extra: Record<string, unknown> = {}) => ({
  authUserId,
  eventId: `ev-${eventTitle}`,
  marketId: `m-${eventTitle}`,
  outcomeId: "o1",
  outcomeLabel: "Yes",
  eventSlug: eventTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  eventTitle,
  marketTitle: "Yes",
  stakeKobo: 10_000,
  priceKobo: 5_000,
  shares: 2,
  potentialPayoutKobo: 20_000,
  idempotencyKey: `ann-pos-${++pk}`,
  ...extra,
});
const ours = await WorldstreetEvent.create({ slug: "our-market", title: "Our market", status: "open", createdBy: "admin" });
await Position.insertMany([
  position("u2", "Channels TV Number of X Posts Today?"), // unstamped: classified from the title
  position("u3", "Pop Base Number of X Posts Today?", { marketType: "social" }),
  position("u4", "Bellingham 7.4+ Sofascore Rating vs Valencia?"), // ratings, not sports or social
  position("out", "Arise Number of X Posts Today?"),
  position("u5", "Our market", { eventId: ours.eventId }),
  position("u6", "RMA vs ALA", { createdAt: new Date(Date.now() - 40 * 86_400_000) }),
]);

console.log("audience");
const everyone = await ann.resolveAudience({ kind: "all" });
check("everyone: 231 (230 + bad), less opted-out, suspended and a repeated address", everyone.length === 231, everyone.length);
check("…the opted-out customer isn't there", !everyone.some((r) => r.authUserId === "out"));
check("…emails are lowercased once each", everyone.filter((r) => r.email === "u1@example.test").length === 1);
const social = await ann.resolveAudience({ kind: "type", type: "social" });
check("bet on social: stamped and unstamped bets, opt-out left out", social.map((r) => r.authUserId).sort().join() === "u2,u3", social);
const ratings = await ann.resolveAudience({ kind: "type", type: "ratings" });
check("bet on ratings: the narrower type wins", ratings.map((r) => r.authUserId).join() === "u4");
const ourAud = await ann.resolveAudience({ kind: "type", type: "ours" });
check("bet on our own markets", ourAud.map((r) => r.authUserId).join() === "u5");
const active = await ann.resolveAudience({ kind: "active30" });
check("bet in 30 days leaves out an older bettor", !active.some((r) => r.authUserId === "u6") && active.length === 4, active.length);
check("the first name is used", everyone.find((r) => r.authUserId === "u7")?.name === "User");

/* ---------------- sending ---------------- */
type Sent = { url: string; key: string | null; emails: { to: string[]; subject: string; headers?: Record<string, string> }[] };
const calls: Sent[] = [];
let mode: "ok" | "slow-once" | "bad-address" = "ok";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = new Headers(init?.headers);
  const body = JSON.parse(String(init?.body ?? "null")) as unknown;
  const emails = (Array.isArray(body) ? body : [body]) as Sent["emails"];
  calls.push({ url, key: headers.get("Idempotency-Key"), emails });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (mode === "slow-once") {
    mode = "ok";
    return json({ message: "Too many requests" }, 429);
  }
  if (mode === "bad-address" && emails.some((e) => e.to[0] === "bad@example.test")) {
    return json({ message: "Invalid `to` field" }, 422);
  }
  return json({ data: emails.map((_, i) => ({ id: `msg_${calls.length}_${i}` })) });
}) as typeof fetch;

async function waitFor(announcementId: string, ms = 20_000) {
  const until = Date.now() + ms;
  for (;;) {
    const a = await ann.Announcement.findOne({ announcementId }).lean();
    if (a && a.status !== "sending") return a;
    if (Date.now() > until) return a;
    await new Promise((r) => setTimeout(r, 50));
  }
}

console.log("sending");
const stop = ann.startAnnouncementSender(log);
mode = "slow-once";
const doc = await ann.createAnnouncement(content, { kind: "all" }, "smoke", everyone.filter((r) => r.authUserId !== "bad"));
const done = await waitFor(doc.announcementId);
check("it finishes as sent", done?.status === "sent", done);
check("230 sent, none failed", done?.sent === 230 && done?.failed === 0, done);
const batchCalls = calls.filter((c) => c.url.endsWith("/emails/batch"));
const delivered = batchCalls.slice(1).flatMap((c) => c.emails.map((e) => e.to[0])); // the first was refused (429)
check("every customer exactly once", delivered.length === 230 && new Set(delivered).size === 230, delivered.length);
check("batches of at most 100", batchCalls.every((c) => c.emails.length <= 100));
check("each batch carries an idempotency key", batchCalls.every((c) => Boolean(c.key)));
check("the refused batch went again under the same key", batchCalls[0]!.key === batchCalls.find((c, i) => i > 0 && c.emails[0]?.to[0] === batchCalls[0]!.emails[0]?.to[0])?.key);
check("each email has the one-click unsubscribe header", batchCalls[1]!.emails.every((e) => e.headers?.["List-Unsubscribe"]?.includes("/unsubscribe/one-click?token=")));

console.log("a bad address");
calls.length = 0;
mode = "bad-address";
const two = await ann.createAnnouncement(content, { kind: "all" }, "smoke", [
  { authUserId: "u10", email: "u10@example.test", name: "U" },
  { authUserId: "bad", email: "bad@example.test", name: "B" },
  { authUserId: "u11", email: "u11@example.test", name: "U" },
]);
const twoDone = await waitFor(two.announcementId);
check("the good ones still go, the bad one fails", twoDone?.sent === 2 && twoDone?.failed === 1, twoDone);
check("…found by sending one at a time", calls.filter((c) => c.url.endsWith("/emails")).length === 3);
mode = "ok";

console.log("a batch cut off by a restart");
calls.length = 0;
stop();
const three = await ann.createAnnouncement(content, { kind: "all" }, "smoke", [
  { authUserId: "u20", email: "u20@example.test", name: "U" },
  { authUserId: "u21", email: "u21@example.test", name: "U" },
]);
// as if a previous process claimed them and died mid-send
await ann.AnnouncementDelivery.updateMany(
  { announcementId: three.announcementId },
  { $set: { status: "sending", batchKey: "crashed-key", claimedAt: new Date(Date.now() - 60_000), firstClaimedAt: new Date(Date.now() - 60_000) } },
);
const stop2 = ann.startAnnouncementSender(log);
const threeDone = await waitFor(three.announcementId);
check("resumed and sent", threeDone?.status === "sent" && threeDone?.sent === 2, threeDone);
check("…under the batch's own key, so Resend can't send it twice", calls.some((c) => c.key === "crashed-key"));

console.log("stop");
stop2();
const four = await ann.createAnnouncement(content, { kind: "all" }, "smoke", everyone.slice(0, 5));
const stopped = await ann.stopAnnouncement(four.announcementId, "smoke");
check("a sending announcement stops", stopped?.status === "stopped");
check("…and can't be stopped twice", (await ann.stopAnnouncement(four.announcementId, "smoke")) === null);
const stop3 = ann.startAnnouncementSender(log);
await new Promise((r) => setTimeout(r, 300));
check("nothing of it goes after the stop", (await ann.AnnouncementDelivery.countDocuments({ announcementId: four.announcementId, status: "sent" })) === 0);
stop3();

console.log("unsubscribing");
check("a good token opts out", await ann.setOptOut(ann.unsubscribeToken("u7"), true));
check("…and they're left out of the next audience", !(await ann.resolveAudience({ kind: "all" })).some((r) => r.authUserId === "u7"));
check("…undo puts them back", (await ann.setOptOut(ann.unsubscribeToken("u7"), false)) && (await ann.resolveAudience({ kind: "all" })).some((r) => r.authUserId === "u7"));
check("a bad token does nothing", !(await ann.setOptOut("bogus.token", true)));

console.log("test send");
calls.length = 0;
await ann.sendTest(content, "desk@example.test", log);
check("one email, to the desk only, marked [Test]", calls.length === 1 && calls[0]!.emails[0]!.to.join() === "desk@example.test" && calls[0]!.emails[0]!.subject.startsWith("[Test]"));

console.log(`\n${passed} passed, ${failed} failed`);

await mongoose.disconnect();
await mongod.stop();
process.exit(failed > 0 ? 1 : 0);
