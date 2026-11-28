"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { ArrowPathIcon as RefreshCw, ChevronDownIcon as ChevronDown } from "@heroicons/react/24/outline";
import { isApiConfigured } from "@/lib/api-client";
import {
  fetchBookSettings,
  fetchCategories,
  previewReversal,
  updateBookSettings,
  useAdminResource,
  voidPausedMarkets,
  type CategoryRow,
  type CategoryState,
  type MarketTypeRule,
} from "@/lib/admin-api";
import { useAdminMoney } from "@/lib/admin-money";
import { showToast } from "@/lib/toast-store";
import { formatNaira } from "@/lib/format";
import { BTN_GHOST, BTN_PRIMARY, BTN_QUIET, Chip, FilterTabs, PageHeader, StatTile, StatTiles, type Tone } from "@/components/admin/kit";

/**
 * Markets → Categories: every kind of market and the words inside it,
 * most popular first — what's open, today's betting, the week's result —
 * with the three controls on each:
 *
 *  - Stop new bets: the row's words go on `stoppedTopics`. Listed, open
 *    bets settle as normal.
 *  - Close and refund: on `pausedTopics` — off the site, open bets
 *    refunded and each customer emailed. Asked first, with the count.
 *  - Resume: the words come off both lists. Bets reopen under the type's
 *    limits (Settings → Market types), which the confirmation spells out.
 *
 * The same lists Market controls edits, so the two pages always agree,
 * and the order route's checks are unchanged (services/api
 * trading/categories.ts).
 */

const STATE: Record<CategoryState, { label: string; tone: Tone }> = {
  live: { label: "Live", tone: "good" },
  stopped: { label: "No new bets", tone: "warning" },
  paused: { label: "Closed", tone: "danger" },
  partly: { label: "Partly shut", tone: "warning" },
};

type Filter = "all" | "live" | "shut";
type Action = "stop" | "close" | "resume";

const COLS = "minmax(0,1.8fr) 6.5rem 5.5rem 6rem minmax(0,1fr) minmax(0,1fr) minmax(0,15rem)";

const norm = (t: string) => t.trim().toLowerCase();

export function CategoriesDesk() {
  const [version, setVersion] = useState(0);
  const cats = useAdminResource(fetchCategories, true, version);
  const settings = useAdminResource(fetchBookSettings, true, version);
  const money = useAdminMoney();
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ row: CategoryRow; action: "close" | "resume"; openBets: number | null } | null>(null);

  if (!isApiConfigured()) return <p className="text-sm text-secondary">This desk needs the prediction API (NEXT_PUBLIC_API_URL).</p>;
  if (cats.errorCode === "FORBIDDEN") return <p className="text-sm text-secondary">Your account isn&rsquo;t an admin of the Local book.</p>;
  if (cats.errorStatus === 404) {
    return <p className="text-sm text-secondary">The API answering is older than this page — redeploy the API.</p>;
  }

  const data = cats.data;
  const lists = {
    paused: settings.data?.settings.pausedTopics ?? data?.pausedTopics ?? [],
    stopped: settings.data?.settings.stoppedTopics ?? data?.stoppedTopics ?? [],
  };
  const rules = settings.data?.settings.marketTypeRules;
  const refresh = () => setVersion((v) => v + 1);

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn't save. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const act = (row: CategoryRow, action: Action) => {
    const words = row.words.map(norm);
    if (action === "stop") {
      void run(`${row.key}:stop`, async () => {
        const next = [...new Set([...lists.stopped, ...words])];
        await updateBookSettings({ stoppedTopics: next });
        showToast(`No new bets on ${row.label.toLowerCase()}. Bets already placed stay open.`, "success");
      });
      return;
    }
    // close and resume are asked first
    void run(`${row.key}:${action}`, async () => {
      const openBets =
        action === "close"
          ? await previewReversal({ topics: words, sinceDays: null })
              .then((p) => p.openBets)
              .catch(() => null)
          : null;
      setConfirm({ row, action, openBets });
    });
  };

  const confirmClose = () => {
    if (!confirm) return;
    const { row, openBets } = confirm;
    const words = row.words.map(norm);
    void run(`${row.key}:close-go`, async () => {
      const next = [...new Set([...lists.paused, ...words])];
      const view = await updateBookSettings({ pausedTopics: next });
      setConfirm(null);
      if (openBets === 0) {
        showToast(`Closed ${row.label.toLowerCase()}. There were no open bets to refund.`, "success");
        return;
      }
      try {
        const res = await voidPausedMarkets({
          reason: `Paused topic: ${view.settings.pausedTopics.join(", ")}`,
          dryRun: false,
        });
        showToast(
          `Closed ${row.label.toLowerCase()}. ${res.positions} open bet${res.positions === 1 ? "" : "s"} refunded${
            res.emailed > 0 ? `, ${res.emailed} customer${res.emailed === 1 ? "" : "s"} emailed` : ""
          }.`,
          "success",
        );
      } catch {
        showToast(`Closed ${row.label.toLowerCase()}. Its open bets are refunded within about a minute.`, "success");
      }
    });
  };

  const confirmResume = () => {
    if (!confirm) return;
    const { row } = confirm;
    const words = new Set(row.words.map(norm));
    void run(`${row.key}:resume-go`, async () => {
      await updateBookSettings({
        pausedTopics: lists.paused.filter((t) => !words.has(norm(t))),
        stoppedTopics: lists.stopped.filter((t) => !words.has(norm(t))),
      });
      setConfirm(null);
      showToast(`${row.label} take bets again — live within about a minute.`, "success");
    });
  };

  const rows = (data?.rows ?? []).filter((r) =>
    filter === "all" ? true : filter === "live" ? r.state === "live" : r.state !== "live",
  );
  const totals = (data?.rows ?? []).reduce(
    (t, r) => ({
      open: t.open + (r.openMarkets ?? 0),
      betsToday: t.betsToday + r.betsToday,
      stakedToday: t.stakedToday + r.stakedTodayKobo,
      house7d: t.house7d + r.house7dKobo,
    }),
    { open: 0, betsToday: 0, stakedToday: 0, house7d: 0 },
  );
  const shut = (data?.rows ?? []).filter((r) => r.state !== "live").length;

  return (
    <div>
      <PageHeader
        eyebrow="Markets"
        title="Categories"
        lede="Every kind of market and the words inside it, most popular first. Stop new bets, close and refund, or resume a whole category — or one word of it."
        actions={
          <button type="button" onClick={refresh} className={BTN_GHOST}>
            <RefreshCw className={`size-3.5 ${cats.loading ? "animate-spin" : ""}`} aria-hidden />
            Refresh
          </button>
        }
      />

      <StatTiles>
        <StatTile label="Open on Bayse and ours" value={data ? totals.open.toLocaleString("en-US") : "—"} sub={data?.openListAt ? "Bayse list read in the last 5 min" : data ? "Bayse's list couldn't be read" : undefined} />
        <StatTile label="Bets today" value={data ? totals.betsToday.toLocaleString("en-US") : "—"} sub={data ? money.format(totals.stakedToday) : undefined} />
        <StatTile
          label="House, last 7 days"
          value={data ? money.formatHeadline(totals.house7d, { signed: true }) : "—"}
          tone={!data ? "neutral" : totals.house7d < 0 ? "danger" : "good"}
          sub="On bets settled this week"
        />
        <StatTile label="Shut categories" value={data ? String(shut) : "—"} tone={shut > 0 ? "warning" : "neutral"} sub="Stopped, closed or partly" />
      </StatTiles>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <FilterTabs
          label="Show"
          value={filter}
          onChange={setFilter}
          items={[
            { key: "all", label: "All", count: data?.rows.length },
            { key: "live", label: "Live", count: data?.rows.filter((r) => r.state === "live").length },
            { key: "shut", label: "Shut", count: shut, alert: true },
          ]}
        />
        <Link href="/admin/settings#market-types" className={BTN_QUIET}>
          Limits per type →
        </Link>
      </div>

      {error && <p className="mt-3 text-sm font-semibold text-no">{error}</p>}
      {cats.error && data && <p className="mt-3 text-sm font-semibold text-no">Couldn&rsquo;t refresh: {cats.error}</p>}

      {confirm && (
        <ConfirmBox
          confirm={confirm}
          rule={rules?.[confirm.row.type]}
          busy={busy !== null}
          onCancel={() => setConfirm(null)}
          onConfirm={confirm.action === "close" ? confirmClose : confirmResume}
        />
      )}

      {!data ? (
        cats.error ? (
          <p className="mt-4 text-sm font-semibold text-no">Couldn&rsquo;t load: {cats.error}</p>
        ) : (
          <div className="mt-4 flex flex-col gap-2" aria-busy="true" aria-label="Loading categories">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-14 animate-pulse rounded-md bg-element-2" />
            ))}
          </div>
        )
      ) : rows.length === 0 ? (
        <p className="mt-6 text-center text-sm text-secondary">Nothing here.</p>
      ) : (
        <div
          role="table"
          aria-label="Categories"
          className="mt-4 overflow-hidden rounded-xl border border-border bg-surface shadow-card"
          style={{ "--cols": COLS } as React.CSSProperties}
        >
          <div
            role="row"
            className="hidden gap-3 border-b border-border px-4 py-2 text-xs font-semibold text-tertiary lg:grid lg:[grid-template-columns:var(--cols)]"
          >
            <span role="columnheader">Category</span>
            <span role="columnheader">State</span>
            <span role="columnheader" className="text-right">Open now</span>
            <span role="columnheader" className="text-right">Bets today</span>
            <span role="columnheader" className="text-right">Staked today</span>
            <span role="columnheader" className="text-right">House 7 days</span>
            <span role="columnheader" className="text-right">Controls</span>
          </div>
          <div role="rowgroup" className="divide-y divide-border">
            {rows.map((r) => (
              <Fragment key={r.key}>
                <Row
                  row={r}
                  depth={0}
                  expanded={open === r.key}
                  onToggle={r.subs.length > 0 ? () => setOpen(open === r.key ? null : r.key) : undefined}
                  busy={busy}
                  onAct={act}
                  money={money}
                />
                {open === r.key &&
                  r.subs.map((s) => <Row key={s.key} row={s} depth={1} busy={busy} onAct={act} money={money} />)}
              </Fragment>
            ))}
          </div>
        </div>
      )}
      <p className="mt-3 text-xs text-tertiary">
        A market belongs to the first kind whose words appear in its title (player ratings before sports, say). Our
        own markets and everything else have no words, so no controls here — use Market controls on All open.
      </p>
    </div>
  );
}

function Row({
  row: r,
  depth,
  expanded = false,
  onToggle,
  busy,
  onAct,
  money,
}: {
  row: CategoryRow;
  depth: 0 | 1;
  expanded?: boolean;
  onToggle?: (() => void) | undefined;
  busy: string | null;
  onAct: (row: CategoryRow, action: Action) => void;
  money: ReturnType<typeof useAdminMoney>;
}) {
  const state = STATE[r.state];
  const hidden = (r.pausedMarkets ?? 0) + (r.stoppedMarkets ?? 0);
  const canAct = r.words.length > 0;
  const btn = (action: Action, label: string, className: string) => (
    <button
      type="button"
      disabled={busy !== null}
      onClick={() => onAct(r, action)}
      className={`${className} h-8 px-2.5 text-xs`}
    >
      {busy === `${r.key}:${action}` ? "…" : label}
    </button>
  );
  return (
    <div
      role="row"
      className={`grid grid-cols-2 gap-x-3 gap-y-1.5 px-4 py-3 text-sm lg:items-center lg:[grid-template-columns:var(--cols)] ${
        depth === 1 ? "bg-sunken" : ""
      }`}
    >
      <span role="cell" className="col-span-2 flex min-w-0 items-center gap-2 lg:col-span-1">
        {onToggle ? (
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            className="flex min-w-0 items-center gap-1.5 text-left font-semibold hover:text-accent-ink"
          >
            <ChevronDown className={`size-4 shrink-0 text-tertiary transition-transform ${expanded ? "" : "-rotate-90"}`} aria-hidden />
            <span className="truncate">{r.label}</span>
          </button>
        ) : (
          <span className={`min-w-0 truncate ${depth === 1 ? "pl-6 font-mono text-[13px]" : "pl-[1.375rem] font-semibold"}`}>
            {depth === 1 ? `“${r.label}”` : r.label}
          </span>
        )}
      </span>
      <span role="cell">
        <Chip tone={state.tone}>{state.label}</Chip>
      </span>
      <span role="cell" className="text-right tabular-nums">
        <span className="mr-1 text-xs text-tertiary lg:hidden">Open</span>
        {r.openMarkets === null ? "—" : r.openMarkets.toLocaleString("en-US")}
        {hidden > 0 && <span className="ml-1 text-xs text-tertiary">({hidden} shut)</span>}
      </span>
      <span role="cell" className="text-right tabular-nums">
        <span className="mr-1 text-xs text-tertiary lg:hidden">Today</span>
        {r.betsToday.toLocaleString("en-US")}
      </span>
      <span role="cell" className="text-right tabular-nums">
        <span className="mr-1 text-xs text-tertiary lg:hidden">Staked</span>
        {money.format(r.stakedTodayKobo)}
      </span>
      <span role="cell" className={`text-right font-semibold tabular-nums ${r.house7dKobo < 0 ? "text-no" : r.house7dKobo > 0 ? "text-yes" : "text-secondary"}`}>
        <span className="mr-1 text-xs font-normal text-tertiary lg:hidden">7 days</span>
        {money.formatSigned(r.house7dKobo)}
      </span>
      <span role="cell" className="col-span-2 flex flex-wrap justify-end gap-1.5 lg:col-span-1">
        {canAct ? (
          <>
            {r.state !== "live" && btn("resume", "Resume", BTN_GHOST)}
            {r.state !== "stopped" && r.state !== "paused" && btn("stop", "Stop new bets", BTN_GHOST)}
            {r.state !== "paused" && btn("close", "Close & refund", BTN_QUIET)}
          </>
        ) : (
          <span className="text-xs text-tertiary">—</span>
        )}
      </span>
    </div>
  );
}

const ruleLines = (rule: MarketTypeRule | undefined): string[] => {
  if (!rule) return [];
  const out: string[] = [];
  if (rule.extraSpreadBps) out.push(`${rule.extraSpreadBps / 100} extra points of margin on every price`);
  if (rule.maxStakeKobo) out.push(`${formatNaira(rule.maxStakeKobo)} most per bet`);
  if (rule.maxStakePerMarketKobo) out.push(`${formatNaira(rule.maxStakePerMarketKobo)} most per customer per market`);
  if (rule.maxDailyStakeKobo) out.push(`${formatNaira(rule.maxDailyStakeKobo)} most per customer per day`);
  if (rule.maxMarketLossKobo) out.push(`the house loses at most ${formatNaira(rule.maxMarketLossKobo)} on one market`);
  if (rule.maxDailyLossKobo) out.push(`and at most ${formatNaira(rule.maxDailyLossKobo)} a day on all of them — then they close until midnight`);
  if (rule.betWindowHours) out.push(`bets only in the first ${rule.betWindowHours} hour${rule.betWindowHours === 1 ? "" : "s"} of each count`);
  return out;
};

function ConfirmBox({
  confirm,
  rule,
  busy,
  onCancel,
  onConfirm,
}: {
  confirm: { row: CategoryRow; action: "close" | "resume"; openBets: number | null };
  rule: MarketTypeRule | undefined;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { row, action, openBets } = confirm;
  const words = row.words.map((w) => `“${w}”`).join(", ");
  const lines = ruleLines(rule);
  return (
    <div role="alertdialog" aria-label="Confirm" className="mt-4 rounded-xl border border-border-hover bg-surface p-4 shadow-card">
      {action === "close" ? (
        <>
          <p className="font-semibold">Close and refund {row.label.toLowerCase()}?</p>
          <p className="mt-1 text-sm text-secondary">
            Every market matching {words} leaves the site and takes no bets.{" "}
            {openBets === null
              ? "Its open bets are refunded and each customer is emailed."
              : openBets === 0
                ? "There are no open bets to refund."
                : `${openBets} open bet${openBets === 1 ? " is" : "s are"} refunded and each customer is emailed.`}{" "}
            Refunds can&rsquo;t be undone; reopening later doesn&rsquo;t bring the bets back.
          </p>
        </>
      ) : (
        <>
          <p className="font-semibold">Resume {row.label.toLowerCase()}?</p>
          <p className="mt-1 text-sm text-secondary">
            Markets matching {words} go back on the site and take bets
            {lines.length > 0 ? " under these limits:" : " under the book’s own limits — this type has none of its own."}
          </p>
          {lines.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-sm text-secondary">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-tertiary">Change them first in Settings → Market types if they&rsquo;re not right.</p>
        </>
      )}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className={BTN_GHOST}>
          Cancel
        </button>
        <button type="button" onClick={onConfirm} disabled={busy} className={BTN_PRIMARY}>
          {busy ? "Saving…" : action === "close" ? "Close and refund" : "Resume betting"}
        </button>
      </div>
    </div>
  );
}
