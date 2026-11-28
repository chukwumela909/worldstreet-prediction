"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { ChevronDownIcon as ChevronDown } from "@heroicons/react/24/outline";
import { fetchProfitByType, useAdminResource, type ProfitByType, type TypeProfitRow } from "@/lib/admin-api";
import { useAdminMoney } from "@/lib/admin-money";
import { FilterTabs } from "@/components/admin/kit";

/**
 * Today → "Where we make and lose money": settled bets by market type
 * (services/api trading/pnl.ts getProfitByType) — the house's result on
 * each, worst first, and a tap to see who's winning on it. The answer to
 * "is it working?" after a limit changes: watch the type's row for a week.
 */

type WindowKey = "last7Days" | "last30Days" | "allTime";

const WINDOWS: { key: WindowKey; label: string }[] = [
  { key: "last7Days", label: "7 days" },
  { key: "last30Days", label: "30 days" },
  { key: "allTime", label: "All time" },
];

const COLS = "minmax(0,1.6fr) 5rem 6rem minmax(0,1fr) minmax(0,1fr) minmax(0,1fr) 1.5rem";

export function TypeProfit({ reloadKey = 0 }: { reloadKey?: number }) {
  const resource = useAdminResource(fetchProfitByType, true, reloadKey);
  const [win, setWin] = useState<WindowKey>("last7Days");
  const [open, setOpen] = useState<string | null>(null);
  const money = useAdminMoney();

  // an API from before types: the card just isn't there
  if (resource.errorStatus === 404) return null;

  return (
    <section className="mt-6 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">Where we make and lose money</h2>
          <p className="mt-0.5 text-sm text-secondary">
            Settled bets by kind of market. Green, the house made money; red, it lost.
          </p>
        </div>
        <FilterTabs label="Period" items={WINDOWS} value={win} onChange={setWin} />
      </div>

      {resource.error && !resource.data ? (
        <p className="mt-4 text-sm font-semibold text-no">Couldn&rsquo;t load: {resource.error}</p>
      ) : !resource.data ? (
        <div className="mt-4 flex flex-col gap-2" aria-busy="true" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-10 animate-pulse rounded-md bg-element-2" />
          ))}
        </div>
      ) : (
        <Table data={resource.data} win={win} open={open} setOpen={setOpen} money={money} />
      )}
    </section>
  );
}

function Table({
  data,
  win,
  open,
  setOpen,
  money,
}: {
  data: ProfitByType;
  win: WindowKey;
  open: string | null;
  setOpen: (type: string | null) => void;
  money: ReturnType<typeof useAdminMoney>;
}) {
  // worst first: what needs looking at leads
  const rows = [...data[win]].sort((a, b) => a.houseKobo - b.houseKobo);
  if (rows.length === 0) {
    return <p className="py-6 text-center text-sm text-secondary">No settled bets in this period.</p>;
  }
  const total = rows.reduce(
    (t, r) => ({ staked: t.staked + r.stakedKobo, paid: t.paid + r.paidKobo, house: t.house + r.houseKobo, bets: t.bets + r.bets }),
    { staked: 0, paid: 0, house: 0, bets: 0 },
  );

  return (
    <div
      role="table"
      aria-label="House result by market type"
      className="mt-4 overflow-hidden rounded-md border border-border"
      style={{ "--cols": COLS } as React.CSSProperties}
    >
      <div
        role="row"
        className="hidden gap-3 border-b border-border bg-sunken px-3 py-2 text-xs font-semibold text-tertiary md:grid md:[grid-template-columns:var(--cols)]"
      >
        <span role="columnheader">Kind of market</span>
        <span role="columnheader" className="text-right">Bets</span>
        <span role="columnheader" className="text-right">Customers</span>
        <span role="columnheader" className="text-right">Staked</span>
        <span role="columnheader" className="text-right">Paid out</span>
        <span role="columnheader" className="text-right">House</span>
        <span role="columnheader" />
      </div>
      <div role="rowgroup" className="divide-y divide-border">
        {rows.map((r) => (
          <Fragment key={r.type}>
            <Row row={r} open={open === r.type} onToggle={() => setOpen(open === r.type ? null : r.type)} money={money} />
            {open === r.type && <Winners winners={data.topWinners[r.type] ?? []} money={money} />}
          </Fragment>
        ))}
        <div
          role="row"
          className="grid grid-cols-2 gap-x-3 gap-y-1 bg-sunken px-3 py-2.5 text-sm font-semibold md:items-center md:[grid-template-columns:var(--cols)]"
        >
          <span role="cell">Total</span>
          <span role="cell" className="text-right tabular-nums">{total.bets.toLocaleString("en-US")}</span>
          <span role="cell" className="hidden md:block" />
          <span role="cell" className="hidden text-right tabular-nums md:block">{money.format(total.staked)}</span>
          <span role="cell" className="hidden text-right tabular-nums md:block">{money.format(total.paid)}</span>
          <span role="cell" className={`col-span-2 text-right tabular-nums md:col-span-1 ${total.house < 0 ? "text-no" : "text-yes"}`}>
            {money.formatSigned(total.house)}
          </span>
          <span role="cell" className="hidden md:block" />
        </div>
      </div>
    </div>
  );
}

function Row({
  row: r,
  open,
  onToggle,
  money,
}: {
  row: TypeProfitRow;
  open: boolean;
  onToggle: () => void;
  money: ReturnType<typeof useAdminMoney>;
}) {
  return (
    <div role="row" className="relative grid grid-cols-2 gap-x-3 gap-y-1 px-3 py-2.5 text-sm hover:bg-element md:items-center md:[grid-template-columns:var(--cols)]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-label={`${r.label}: who's winning`}
        className="absolute inset-0 z-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      />
      <span role="cell" className="pointer-events-none col-span-2 min-w-0 truncate font-semibold md:col-span-1">
        {r.label}
      </span>
      <span role="cell" className="pointer-events-none text-right tabular-nums text-secondary md:text-primary">
        <span className="mr-1 text-xs text-tertiary md:hidden">Bets</span>
        {r.bets.toLocaleString("en-US")}
      </span>
      <span role="cell" className="pointer-events-none text-right tabular-nums text-secondary md:text-primary">
        <span className="mr-1 text-xs text-tertiary md:hidden">Customers</span>
        {r.customers.toLocaleString("en-US")}
      </span>
      <span role="cell" className="pointer-events-none text-right tabular-nums">
        <span className="mr-1 text-xs text-tertiary md:hidden">Staked</span>
        {money.format(r.stakedKobo)}
      </span>
      <span role="cell" className="pointer-events-none text-right tabular-nums">
        <span className="mr-1 text-xs text-tertiary md:hidden">Paid</span>
        {money.format(r.paidKobo)}
      </span>
      <span
        role="cell"
        className={`pointer-events-none col-span-2 text-right font-semibold tabular-nums md:col-span-1 ${r.houseKobo < 0 ? "text-no" : "text-yes"}`}
      >
        <span className="mr-1 text-xs font-normal text-tertiary md:hidden">House</span>
        {money.formatSigned(r.houseKobo)}
      </span>
      <span role="cell" className="pointer-events-none hidden justify-end md:flex">
        <ChevronDown className={`size-4 text-tertiary transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </span>
    </div>
  );
}

function Winners({ winners, money }: { winners: ProfitByType["topWinners"][string]; money: ReturnType<typeof useAdminMoney> }) {
  return (
    <div role="row" className="bg-sunken px-3 py-3">
      <p className="text-xs font-semibold text-tertiary">Up most on it, last 30 days</p>
      {winners.length === 0 ? (
        <p className="mt-1 text-sm text-secondary">Nobody is up on it.</p>
      ) : (
        <ol className="mt-2 flex flex-col gap-1.5">
          {winners.map((w, i) => (
            <li key={w.authUserId} className="flex min-w-0 items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">
                <span className="mr-2 tabular-nums text-tertiary">{i + 1}.</span>
                {w.username ? (
                  <Link
                    href={`/admin/customers?search=${encodeURIComponent(w.username)}`}
                    className="font-semibold text-accent-ink hover:underline"
                  >
                    @{w.username}
                  </Link>
                ) : (
                  <span className="font-semibold">Unknown customer</span>
                )}
                <span className="ml-2 text-xs text-tertiary">
                  {w.bets} bet{w.bets === 1 ? "" : "s"}
                </span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-no">{money.formatSigned(w.resultKobo)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
