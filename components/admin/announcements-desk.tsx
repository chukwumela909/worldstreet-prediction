"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowPathIcon as RefreshCw } from "@heroicons/react/24/outline";
import { isApiConfigured } from "@/lib/api-client";
import {
  fetchAnnouncements,
  previewAnnouncement,
  sendAnnouncement,
  stopAnnouncement,
  testAnnouncement,
  useAdminResource,
  type AnnouncementAudience,
  type AnnouncementContent,
  type AnnouncementPreview,
  type AnnouncementRecord,
  type AudienceKind,
} from "@/lib/admin-api";
import { ApiError } from "@/lib/api-client";
import { showToast } from "@/lib/toast-store";
import { BTN_GHOST, BTN_PRIMARY, BTN_QUIET, Chip, FilterTabs, PageHeader, adminName, ago, useNow, type Tone } from "@/components/admin/kit";

/**
 * Customers → Announcements: email customers — "Social media markets are
 * back", say. Write it (subject, headline, message, an optional button),
 * pick who gets it, preview it exactly as it lands, send yourself a test,
 * then send. The API sends in the background, once per customer, with an
 * unsubscribe link in every one (services/api announcements.ts); the
 * history below shows each send's progress.
 */

const EMPTY: AnnouncementContent = { subject: "", title: "", body: "", buttonLabel: "", buttonUrl: "" };

/** The first use, ready to edit. */
const SOCIAL_BACK: AnnouncementContent = {
  subject: "Social media markets are back on WorldStreet Predict",
  title: "Social media markets are back",
  body: [
    "Hi {name},",
    "You asked, and we listened — the social media markets are back. Predict how many posts your favourite accounts will make today, and back your call.",
    "Markets open at the start of each count and take predictions for the first couple of hours, so get in early.",
    "Thanks for being part of WorldStreet Predict.",
  ].join("\n\n"),
  buttonLabel: "See social markets",
  buttonUrl: "/",
};

const STATUS: Record<AnnouncementRecord["status"], { label: string; tone: Tone }> = {
  sending: { label: "Sending", tone: "warning" },
  sent: { label: "Sent", tone: "good" },
  stopped: { label: "Stopped", tone: "danger" },
};

const TEST_KEY = "ws-admin-announce-test-to";

const readTestTo = () => {
  try {
    return localStorage.getItem(TEST_KEY) ?? "";
  } catch {
    return "";
  }
};

/** The remembered address never changes under the page, so nothing to subscribe to. */
const noSubscribe = () => () => {};

const INPUT =
  "mt-1 h-10 w-full min-w-0 rounded-md border border-border bg-sunken px-3 text-sm font-medium outline-none placeholder:text-tertiary focus:border-accent";

export function AnnouncementsDesk() {
  const [version, setVersion] = useState(0);
  const list = useAdminResource(fetchAnnouncements, true, version);
  const [content, setContent] = useState<AnnouncementContent>(EMPTY);
  const [kind, setKind] = useState<AudienceKind>("all");
  const [type, setType] = useState("social");
  const [preview, setPreview] = useState<{ key: string; data: AnnouncementPreview } | null>(null);
  // what was typed, else the address remembered from last time
  const [typedTestTo, setTestTo] = useState<string | null>(null);
  const rememberedTestTo = useSyncExternalStore(noSubscribe, readTestTo, () => "");
  const testTo = typedTestTo ?? rememberedTestTo;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // a send in progress: keep its numbers moving
  const sending = list.data?.announcements.some((a) => a.status === "sending") ?? false;
  useEffect(() => {
    if (!sending) return;
    const t = setInterval(() => setVersion((v) => v + 1), 5_000);
    return () => clearInterval(t);
  }, [sending]);

  if (!isApiConfigured()) return <p className="text-sm text-secondary">This desk needs the prediction API (NEXT_PUBLIC_API_URL).</p>;
  if (list.errorCode === "FORBIDDEN") return <p className="text-sm text-secondary">Your account isn&rsquo;t an admin of the Local book.</p>;
  if (list.errorStatus === 404) {
    return <p className="text-sm text-secondary">The API answering is older than this page — redeploy the API.</p>;
  }

  const audience: AnnouncementAudience = kind === "type" ? { kind, type } : { kind };
  const draftKey = JSON.stringify([content, audience]);
  const fresh = preview?.key === draftKey ? preview.data : null;
  const complete = content.subject.trim() && content.title.trim() && content.body.trim();
  const configured = list.data?.configured ?? true;

  const edit = (patch: Partial<AnnouncementContent>) => {
    setContent((c) => ({ ...c, ...patch }));
    setConfirming(false);
  };

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Something went wrong. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const doPreview = () =>
    void run("preview", async () => {
      setPreview({ key: draftKey, data: await previewAnnouncement(content, audience) });
    });

  const doTest = () =>
    void run("test", async () => {
      const to = testTo.trim();
      try {
        localStorage.setItem(TEST_KEY, to);
      } catch {
        /* private window: just not remembered */
      }
      await testAnnouncement(content, to);
      showToast(`Test sent to ${to} — check the inbox (and spam).`, "success");
    });

  const doSend = () =>
    void run("send", async () => {
      if (!fresh) return;
      try {
        const res = await sendAnnouncement(content, audience, fresh.recipients);
        showToast(`Sending to ${res.announcement.recipients.toLocaleString("en-US")} customers.`, "success");
        setConfirming(false);
        setContent(EMPTY);
        setPreview(null);
        setVersion((v) => v + 1);
      } catch (err) {
        if (err instanceof ApiError && err.code === "AUDIENCE_CHANGED") {
          // the count moved since the preview: show the new one, ask again
          setConfirming(false);
          setPreview({ key: draftKey, data: await previewAnnouncement(content, audience) });
        }
        throw err;
      }
    });

  const doStop = (a: AnnouncementRecord) =>
    void run(`stop:${a.announcementId}`, async () => {
      await stopAnnouncement(a.announcementId);
      showToast("Stopped. Emails already sent can't be recalled.", "success");
      setVersion((v) => v + 1);
    });

  return (
    <div>
      <PageHeader
        eyebrow="Customers"
        title="Announcements"
        lede="Email customers about something new — like social media markets coming back. Preview it, send yourself a test, then send. Every email has an unsubscribe link."
        actions={
          <button type="button" onClick={() => edit(SOCIAL_BACK)} className={BTN_GHOST}>
            Start from “Social markets are back”
          </button>
        }
      />

      {!configured && (
        <p className="mt-4 rounded-md border border-border bg-warning-tint px-3 py-2 text-sm font-semibold text-warning">
          Email isn&rsquo;t set up on the API yet (RESEND_API_KEY, a sender address and SITE_URL) — you can write and
          preview, but nothing can be sent.
        </p>
      )}

      <div className="mt-6 grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* compose */}
        <section className="min-w-0 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
          <h2 className="text-lg font-semibold">Write it</h2>
          <div className="mt-3 flex flex-col gap-4">
            <label className="block text-sm font-semibold">
              Subject
              <input className={INPUT} maxLength={150} value={content.subject} onChange={(e) => edit({ subject: e.target.value })} placeholder="What the inbox shows" />
            </label>
            <label className="block text-sm font-semibold">
              Headline
              <input className={INPUT} maxLength={150} value={content.title} onChange={(e) => edit({ title: e.target.value })} placeholder="The big line at the top of the email" />
            </label>
            <label className="block text-sm font-semibold">
              Message
              <textarea
                className={`${INPUT} h-48 resize-y py-2 leading-relaxed`}
                maxLength={5_000}
                value={content.body}
                onChange={(e) => edit({ body: e.target.value })}
                placeholder={"Hi {name},\n\nA blank line starts a new paragraph."}
              />
              <span className="mt-1 block text-xs font-normal text-tertiary">
                A blank line starts a new paragraph. <code className="font-mono">{"{name}"}</code> becomes the customer&rsquo;s first name.
              </span>
            </label>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="block text-sm font-semibold">
                Button text <span className="font-normal text-tertiary">(optional)</span>
                <input className={INPUT} maxLength={40} value={content.buttonLabel} onChange={(e) => edit({ buttonLabel: e.target.value })} placeholder="See social markets" />
              </label>
              <label className="block text-sm font-semibold">
                Button link
                <input className={INPUT} maxLength={500} value={content.buttonUrl} onChange={(e) => edit({ buttonUrl: e.target.value })} placeholder="/ or https://…" />
              </label>
            </div>

            <div>
              <p className="text-sm font-semibold">Who gets it</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <FilterTabs
                  label="Audience"
                  value={kind}
                  onChange={(k) => {
                    setKind(k);
                    setConfirming(false);
                  }}
                  items={[
                    { key: "all", label: "Everyone" },
                    { key: "active30", label: "Bet in last 30 days" },
                    { key: "type", label: "Bet on…" },
                  ]}
                />
                {kind === "type" && (
                  <select
                    aria-label="Type of market"
                    value={type}
                    onChange={(e) => {
                      setType(e.target.value);
                      setConfirming(false);
                    }}
                    className="h-10 rounded-md border border-border bg-sunken px-3 text-sm font-medium outline-none focus:border-accent"
                  >
                    {(list.data?.audienceTypes ?? [{ type: "social", label: "Social media posts" }]).map((t) => (
                      <option key={t.type} value={t.type}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <p className="mt-1 text-xs text-tertiary">Unsubscribed and suspended customers are always left out.</p>
            </div>
          </div>

          {error && <p className="mt-4 text-sm font-semibold text-no">{error}</p>}

          <div className="mt-5 flex flex-col gap-3 border-t border-border pt-4">
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1 basis-56 text-sm font-semibold">
                Send a test to
                <input className={INPUT} type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@worldstreet…" />
              </label>
              <button type="button" onClick={doTest} disabled={!complete || !testTo.includes("@") || busy !== null || !configured} className={BTN_GHOST}>
                {busy === "test" ? "Sending…" : "Send test"}
              </button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" onClick={doPreview} disabled={!complete || busy !== null} className={BTN_GHOST}>
                {busy === "preview" ? "Checking…" : fresh ? "Preview again" : "Preview and count"}
              </button>
              {fresh && !confirming && (
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  disabled={busy !== null || fresh.recipients === 0 || !configured}
                  className={BTN_PRIMARY}
                >
                  Send to {fresh.recipients.toLocaleString("en-US")} customer{fresh.recipients === 1 ? "" : "s"}
                </button>
              )}
            </div>
            {fresh && confirming && (
              <div role="alertdialog" aria-label="Confirm send" className="rounded-md border border-border-hover bg-sunken p-3">
                <p className="text-sm font-semibold">
                  Email {fresh.recipients.toLocaleString("en-US")} customer{fresh.recipients === 1 ? "" : "s"} now?
                </p>
                <p className="mt-0.5 text-sm text-secondary">
                  &ldquo;{content.subject.trim()}&rdquo;. Once they&rsquo;re sent they can&rsquo;t be recalled — you can stop the rest
                  mid-way.
                </p>
                <div className="mt-2 flex justify-end gap-2">
                  <button type="button" onClick={() => setConfirming(false)} disabled={busy !== null} className={BTN_QUIET}>
                    Cancel
                  </button>
                  <button type="button" onClick={doSend} disabled={busy !== null} className={BTN_PRIMARY}>
                    {busy === "send" ? "Starting…" : "Yes, send it"}
                  </button>
                </div>
              </div>
            )}
            {!fresh && preview && <p className="text-xs text-tertiary">You changed it since the preview — preview again to send.</p>}
          </div>
        </section>

        {/* preview */}
        <section className="min-w-0 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-lg font-semibold">As it lands</h2>
            {fresh && (
              <span className="text-sm text-secondary">
                {fresh.recipients.toLocaleString("en-US")} customer{fresh.recipients === 1 ? "" : "s"} would get it
              </span>
            )}
          </div>
          {preview ? (
            <>
              <p className="mt-2 truncate text-sm">
                <span className="text-tertiary">Subject: </span>
                <span className="font-semibold">{preview.data.subject}</span>
              </p>
              <iframe
                title="Email preview"
                sandbox=""
                srcDoc={preview.data.html}
                className={`mt-3 h-[560px] w-full rounded-md border border-border ${fresh ? "" : "opacity-60"}`}
              />
              <p className="mt-2 text-xs text-tertiary">Shown with the name &ldquo;Ada&rdquo;. The unsubscribe link is live in the real email.</p>
            </>
          ) : (
            <p className="mt-6 rounded-md border border-dashed border-border px-4 py-16 text-center text-sm text-secondary">
              Write it and press <span className="font-semibold">Preview and count</span> to see the email and how many customers it reaches.
            </p>
          )}
        </section>
      </div>

      <History
        items={list.data?.announcements ?? null}
        loading={list.loading}
        error={list.error}
        busy={busy}
        onRefresh={() => setVersion((v) => v + 1)}
        onStop={doStop}
      />
    </div>
  );
}

function History({
  items,
  loading,
  error,
  busy,
  onRefresh,
  onStop,
}: {
  items: AnnouncementRecord[] | null;
  loading: boolean;
  error: string | null;
  busy: string | null;
  onRefresh: () => void;
  onStop: (a: AnnouncementRecord) => void;
}) {
  const now = useNow();
  return (
    <section className="mt-6 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Sent</h2>
        <button type="button" onClick={onRefresh} className={BTN_QUIET}>
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
          Refresh
        </button>
      </div>
      {error && !items ? (
        <p className="mt-3 text-sm font-semibold text-no">Couldn&rsquo;t load: {error}</p>
      ) : !items ? (
        <div className="mt-3 h-16 animate-pulse rounded-md bg-element-2" aria-busy="true" />
      ) : items.length === 0 ? (
        <p className="py-6 text-center text-sm text-secondary">Nothing sent yet.</p>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {items.map((a) => {
            const st = STATUS[a.status];
            const done = a.sent + a.failed;
            const pct = a.recipients > 0 ? Math.round((done / a.recipients) * 100) : 100;
            return (
              <li key={a.announcementId} className="flex min-w-0 flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-semibold">{a.subject}</span>
                    <Chip tone={st.tone}>{st.label}</Chip>
                  </p>
                  <p className="mt-0.5 text-xs text-tertiary">
                    {a.audienceLabel} · {now ? ago(a.createdAt, now) : ""} · by {adminName(a.createdBy)}
                    {a.status === "stopped" && a.stoppedBy ? ` · stopped by ${adminName(a.stoppedBy)}` : ""}
                  </p>
                  {a.lastError && a.status === "sending" && (
                    <p className="mt-0.5 text-xs font-semibold text-warning">Waiting to retry: {a.lastError}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  <div className="text-right text-sm tabular-nums">
                    <span className="font-semibold">{a.sent.toLocaleString("en-US")}</span>
                    <span className="text-tertiary"> / {a.recipients.toLocaleString("en-US")} sent</span>
                    {a.failed > 0 && <span className="ml-2 font-semibold text-no">{a.failed} failed</span>}
                    {a.status === "sending" && (
                      <div className="mt-1 h-1.5 w-40 overflow-hidden rounded-full bg-element-2">
                        <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                  {a.status === "sending" && (
                    <button type="button" onClick={() => onStop(a)} disabled={busy !== null} className={BTN_GHOST}>
                      {busy === `stop:${a.announcementId}` ? "Stopping…" : "Stop"}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
