import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireAdmin } from "../admin-auth.js";
import {
  Announcement,
  AnnouncementError,
  AUDIENCE_KINDS,
  AUDIENCE_TYPES,
  audienceLabel,
  createAnnouncement,
  isAnnouncementMailConfigured,
  renderAnnouncement,
  resolveAudience,
  sendTest,
  setOptOut,
  stopAnnouncement,
  type Audience,
  type AnnouncementContent,
} from "../announcements.js";
import { ApiError } from "../errors.js";
import { MARKET_TYPE_LABEL } from "../trading/market-types.js";

/**
 * Announcements (announcements.ts): the desk composes, previews, tests
 * and sends; customers unsubscribe with the token in every email.
 */

const content = z.object({
  subject: z.string().trim().min(1).max(150),
  title: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5_000),
  buttonLabel: z.string().trim().max(40).default(""),
  buttonUrl: z.string().trim().max(500).default(""),
});
const audience = z.object({
  kind: z.enum(AUDIENCE_KINDS),
  type: z.enum(AUDIENCE_TYPES).optional(),
});
const draft = z.object({ content, audience });

const toApiError = (err: unknown): never => {
  if (err instanceof AnnouncementError) {
    throw new ApiError(err.code === "MAIL_REJECTED" ? 502 : 400, err.message, err.code);
  }
  throw err;
};

const asContent = (c: z.infer<typeof content>): AnnouncementContent => c;
const asAudience = (a: z.infer<typeof audience>): Audience => {
  if (a.kind === "type" && !a.type) throw new ApiError(400, "Pick the type of market", "INVALID_AUDIENCE");
  return a.kind === "type" ? { kind: "type", type: a.type } : { kind: a.kind };
};

const view = (a: InstanceType<typeof Announcement> | Record<string, unknown>) => {
  const o = ("toObject" in a && typeof a.toObject === "function" ? a.toObject() : a) as Record<string, unknown>;
  return {
    announcementId: o.announcementId,
    subject: o.subject,
    title: o.title,
    body: o.body,
    buttonLabel: o.buttonLabel,
    buttonUrl: o.buttonUrl,
    audience: o.audience,
    audienceType: o.audienceType,
    audienceLabel: audienceLabel(o as { audience: string; audienceType?: string }),
    status: o.status,
    recipients: o.recipients,
    sent: o.sent,
    failed: o.failed,
    lastError: o.lastError,
    createdBy: o.createdBy,
    stoppedBy: o.stoppedBy,
    createdAt: o.createdAt,
    finishedAt: o.finishedAt,
  };
};

export const announcementRoutes: FastifyPluginAsync = async (rawApp) => {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  /** Past announcements, newest first, and whether email is set up. */
  app.get("/admin/announcements", async (request) => {
    await requireAdmin(request);
    const list = await Announcement.find().sort({ createdAt: -1 }).limit(50).lean();
    return {
      success: true,
      data: {
        configured: isAnnouncementMailConfigured(),
        audienceTypes: AUDIENCE_TYPES.map((type) => ({ type, label: MARKET_TYPE_LABEL[type] })),
        announcements: list.map(view),
      },
    };
  });

  /** How many it would reach now, and the email as the first of them would see it. Writes nothing. */
  app.post("/admin/announcements/preview", { schema: { body: draft } }, async (request) => {
    await requireAdmin(request);
    const c = asContent(request.body.content);
    const recipients = await resolveAudience(asAudience(request.body.audience));
    try {
      const mail = renderAnnouncement(c, "Ada", null);
      return { success: true, data: { recipients: recipients.length, ...mail } };
    } catch (err) {
      return toApiError(err);
    }
  });

  /** One copy to the desk's own address, marked [Test]. */
  app.post(
    "/admin/announcements/test",
    {
      schema: { body: z.object({ content, to: z.string().trim().email().max(200) }) },
      config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
    },
    async (request) => {
      const actor = await requireAdmin(request);
      try {
        await sendTest(asContent(request.body.content), request.body.to, request.log);
      } catch (err) {
        return toApiError(err);
      }
      request.log.info({ actor: actor.label }, "announcement test sent");
      return { success: true, data: { sent: true } };
    },
  );

  /**
   * Send it. `expectedRecipients` is the count the desk was shown: if the
   * audience has changed since, nothing goes and the new count comes back
   * to confirm.
   */
  app.post(
    "/admin/announcements",
    {
      schema: { body: draft.extend({ expectedRecipients: z.number().int().min(0) }) },
      config: { rateLimit: { max: 5, timeWindow: "10 minutes" } },
    },
    async (request) => {
      const actor = await requireAdmin(request);
      if (!isAnnouncementMailConfigured()) {
        throw new ApiError(400, "Email isn't set up (RESEND_API_KEY, a sender and SITE_URL)", "MAIL_NOT_CONFIGURED");
      }
      const c = asContent(request.body.content);
      const a = asAudience(request.body.audience);
      try {
        renderAnnouncement(c, "", null); // the button link is checked here
      } catch (err) {
        return toApiError(err);
      }
      const recipients = await resolveAudience(a);
      if (recipients.length !== request.body.expectedRecipients) {
        throw new ApiError(409, `The audience is now ${recipients.length} customers — check and send again`, "AUDIENCE_CHANGED", {
          recipients: recipients.length,
        });
      }
      if (recipients.length === 0) throw new ApiError(400, "Nobody is in this audience", "EMPTY_AUDIENCE");
      const doc = await createAnnouncement(c, a, actor.label, recipients);
      request.log.info({ actor: actor.label, announcementId: doc.announcementId, recipients: recipients.length }, "announcement sending");
      return { success: true, data: { announcement: view(doc) } };
    },
  );

  /** Stop one that's sending; what's left stays unsent. */
  app.post(
    "/admin/announcements/:id/stop",
    { schema: { params: z.object({ id: z.string().uuid() }) } },
    async (request) => {
      const actor = await requireAdmin(request);
      const doc = await stopAnnouncement(request.params.id, actor.label);
      if (!doc) throw new ApiError(409, "That announcement isn't sending", "NOT_SENDING");
      return { success: true, data: { announcement: view(doc) } };
    },
  );

  /* ---------------- customers ---------------- */

  const tokenBody = z.object({ token: z.string().min(10).max(400) });
  const unsubLimit = { rateLimit: { max: 30, timeWindow: "1 minute" } };

  /** The link in every announcement (and mail apps' one-click button, through the web). */
  app.post("/unsubscribe", { schema: { body: tokenBody }, config: unsubLimit }, async (request) => {
    if (!(await setOptOut(request.body.token, true))) {
      throw new ApiError(400, "That unsubscribe link isn't valid", "INVALID_TOKEN");
    }
    return { success: true, data: { subscribed: false } };
  });

  /** Changed their mind on the same page. */
  app.post("/unsubscribe/undo", { schema: { body: tokenBody }, config: unsubLimit }, async (request) => {
    if (!(await setOptOut(request.body.token, false))) {
      throw new ApiError(400, "That unsubscribe link isn't valid", "INVALID_TOKEN");
    }
    return { success: true, data: { subscribed: true } };
  });
};
