"use client";

import { useState } from "react";
import { ChevronDownIcon as ChevronDown } from "@heroicons/react/24/outline";
import {
  updateBookSettings,
  type BookSettingsState,
  type MarketTypeRule,
  type MarketTypeRules,
  type SettingLimit,
} from "@/lib/admin-api";
import { formatNaira } from "@/lib/format";
import { MARKET_TYPES, MARKET_TYPE_HINT, MARKET_TYPE_LABEL } from "@/lib/market-types";
import { showToast } from "@/lib/toast-store";
import { BTN_GHOST, Chip } from "@/components/admin/kit";

/**
 * Settings → Market types: limits for one kind of market on top of the
 * book's own, the tighter winning (services/api trading/type-limits.ts).
 * Every field is 0 for off. Saved on its own — only the fields changed go
 * — through PUT /admin/settings, with the same audit trail.
 */

type Field = keyof MarketTypeRule;

interface FieldSpec {
  key: Field;
  label: string;
  unit: "points" | "naira" | "hours";
  hint: string;
}

const FIELDS: FieldSpec[] = [
  {
    key: "extraSpreadBps",
    label: "Extra margin",
    unit: "points",
    hint: "Added to the book's margin on every price of this type. 8 points on top of the base 2 sells a 50% side at ₦60.",
  },
  {
    key: "maxStakeKobo",
    label: "Most per bet",
    unit: "naira",
    hint: "Reduced and restricted customers get their share of it.",
  },
  {
    key: "maxStakePerMarketKobo",
    label: "Most per customer per market",
    unit: "naira",
    hint: "All their bets on one market together.",
  },
  {
    key: "maxDailyStakeKobo",
    label: "Most per customer per day",
    unit: "naira",
    hint: "Across every market of this type — the brake on betting the same thing again and again. Resets at midnight.",
  },
  {
    key: "maxMarketLossKobo",
    label: "House loss limit per market",
    unit: "naira",
    hint: "A market stops taking bets that add to the house's worst case past this. Bets on the other side still go through.",
  },
  {
    key: "maxDailyLossKobo",
    label: "House loss limit per day",
    unit: "naira",
    hint: "Today's settled losses plus the worst case on open bets, for the whole type. Once reached, every market of the type closes until midnight.",
  },
  {
    key: "betWindowHours",
    label: "Bet window",
    unit: "hours",
    hint: "Count markets take bets only this many hours into their count. One that doesn't say when its count runs takes none.",
  },
];

/** API units → what the input shows. */
function toText(f: FieldSpec, v: number): string {
  if (f.unit === "points") return String(v / 100);
  if (f.unit === "naira") return String(v / 100);
  return String(v);
}

/** The input's text → API units, or an error. */
function parse(f: FieldSpec, text: string, limit: SettingLimit | undefined): { value: number } | { error: string } {
  const t = text.trim().replace(/,/g, "");
  if (t === "") return { value: 0 };
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return { error: "A number, 0 or more" };
  const value = f.unit === "hours" ? n : Math.round(n * 100);
  if (f.unit === "hours" && !Number.isInteger(n)) return { error: "Whole hours" };
  if (limit && (value < limit.min || value > limit.max)) {
    return { error: `From ${show(f, limit.min)} to ${show(f, limit.max)}` };
  }
  return { value };
}

/** A value in words: "+8 points", "₦2,000", "2 hours", "Off". */
export function show(f: Pick<FieldSpec, "unit">, v: number): string {
  if (v === 0) return "Off";
  if (f.unit === "points") return `+${v / 100} point${v === 100 ? "" : "s"}`;
  if (f.unit === "hours") return `${v} hour${v === 1 ? "" : "s"}`;
  return formatNaira(v);
}

/** One rule as a line of chips' text. */
function summary(rule: MarketTypeRule | undefined): string[] {
  if (!rule) return [];
  const out: string[] = [];
  if (rule.extraSpreadBps) out.push(show({ unit: "points" }, rule.extraSpreadBps));
  if (rule.maxStakeKobo) out.push(`${formatNaira(rule.maxStakeKobo)} a bet`);
  if (rule.maxDailyStakeKobo) out.push(`${formatNaira(rule.maxDailyStakeKobo)} a day`);
  if (rule.maxDailyLossKobo) out.push(`loss ≤ ${formatNaira(rule.maxDailyLossKobo)}/day`);
  if (rule.betWindowHours) out.push(`first ${rule.betWindowHours}h of the count`);
  return out;
}

/** "Social media posts: most per bet ₦2,000 → ₦3,000; bet window 2 → 3 hours" — for the change history. */
export function describeRuleChange(from: unknown, to: unknown): string {
  const a = (from ?? {}) as MarketTypeRules;
  const b = (to ?? {}) as MarketTypeRules;
  const parts: string[] = [];
  for (const type of MARKET_TYPES) {
    const moved = FIELDS.filter((f) => (a[type]?.[f.key] ?? 0) !== (b[type]?.[f.key] ?? 0)).map(
      (f) => `${f.label.toLowerCase()} ${show(f, a[type]?.[f.key] ?? 0)} → ${show(f, b[type]?.[f.key] ?? 0)}`,
    );
    if (moved.length > 0) parts.push(`${MARKET_TYPE_LABEL[type]}: ${moved.join("; ")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "no change";
}

export function MarketTypesCard({
  state,
  onSaved,
}: {
  state: BookSettingsState;
  onSaved: (next: BookSettingsState) => void;
}) {
  const rules = state.settings.marketTypeRules;
  const [open, setOpen] = useState<string | null>("social");
  const [edits, setEdits] = useState<Record<string, Partial<Record<Field, string>>>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!rules) return null; // an API from before market types

  // what changed, what's invalid
  const patch: Record<string, Partial<MarketTypeRule>> = {};
  const errors: Record<string, Partial<Record<Field, string>>> = {};
  let changes = 0;
  for (const [type, fields] of Object.entries(edits)) {
    for (const [key, text] of Object.entries(fields) as [Field, string][]) {
      const spec = FIELDS.find((f) => f.key === key)!;
      const parsed = parse(spec, text, state.ruleLimits?.[key]);
      if ("error" in parsed) {
        (errors[type] ??= {})[key] = parsed.error;
      } else if (parsed.value !== (rules[type]?.[key] ?? 0)) {
        (patch[type] ??= {})[key] = parsed.value;
        changes += 1;
      }
    }
  }
  const invalid = Object.values(errors).reduce((n, e) => n + Object.keys(e).length, 0);

  const save = async () => {
    if (pending || changes === 0 || invalid > 0) return;
    setPending(true);
    setError(null);
    try {
      const next = await updateBookSettings({ marketTypeRules: patch });
      onSaved(next);
      setEdits({});
      showToast("Market types saved — live within about a minute", "success");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn't save. Try again.");
    } finally {
      setPending(false);
    }
  };

  return (
    <section
      id="market-types"
      className="mt-4 scroll-mt-24 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5"
    >
      <h2 className="text-lg font-semibold">Market types</h2>
      <p className="mt-0.5 text-sm text-secondary">
        Limits for one kind of market, on top of the book&rsquo;s own — the tighter one wins. 0 is off.
        The type comes from words in the market&rsquo;s title (see Markets → Categories).
      </p>

      <ul className="mt-3 divide-y divide-border rounded-md border border-border">
        {MARKET_TYPES.map((type) => {
          const rule = rules[type];
          const chips = summary(rule);
          const isOpen = open === type;
          const typeEdits = edits[type] ?? {};
          const typeChanged = Boolean(patch[type]);
          return (
            <li key={type}>
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => setOpen(isOpen ? null : type)}
                className="flex w-full min-w-0 items-center gap-3 px-3 py-3 text-left hover:bg-element"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold">{MARKET_TYPE_LABEL[type]}</span>
                    {typeChanged && <Chip tone="warning">Unsaved</Chip>}
                  </span>
                  <span className="mt-1 flex flex-wrap gap-1.5">
                    {chips.length > 0 ? (
                      chips.map((c) => <Chip key={c}>{c}</Chip>)
                    ) : (
                      <span className="text-xs text-tertiary">The book&rsquo;s own limits</span>
                    )}
                  </span>
                </span>
                <ChevronDown
                  className={`size-4 shrink-0 text-tertiary transition-transform ${isOpen ? "rotate-180" : ""}`}
                />
              </button>
              {isOpen && (
                <div className="border-t border-border px-3 pb-4 pt-3">
                  <p className="text-xs text-tertiary">{MARKET_TYPE_HINT[type]}</p>
                  <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                    {FIELDS.map((f) => {
                      const saved = rule?.[f.key] ?? 0;
                      const text = typeEdits[f.key] ?? toText(f, saved);
                      const err = errors[type]?.[f.key];
                      const id = `rule-${type}-${f.key}`;
                      return (
                        <div key={f.key} className="min-w-0">
                          <label htmlFor={id} className="text-sm font-semibold">
                            {f.label}
                          </label>
                          <div
                            className={`mt-1 flex h-10 items-center gap-2 rounded-md border bg-sunken px-3 focus-within:border-accent ${
                              err ? "border-no" : "border-border"
                            }`}
                          >
                            {f.unit === "naira" && <span className="text-sm text-tertiary">₦</span>}
                            <input
                              id={id}
                              inputMode="decimal"
                              value={text}
                              onChange={(e) =>
                                setEdits((all) => ({
                                  ...all,
                                  [type]: { ...all[type], [f.key]: e.target.value },
                                }))
                              }
                              className="w-full min-w-0 bg-transparent text-sm font-medium tabular-nums outline-none"
                            />
                            <span className="shrink-0 text-xs text-tertiary">
                              {f.unit === "points" ? "points" : f.unit === "hours" ? "hours" : ""}
                            </span>
                          </div>
                          <p className={`mt-1 text-xs ${err ? "font-semibold text-no" : "text-tertiary"}`}>
                            {err ?? f.hint}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 text-sm font-medium text-secondary">
          {invalid > 0 ? (
            <span className="font-semibold text-no">Fix the marked field{invalid === 1 ? "" : "s"} first.</span>
          ) : changes > 0 ? (
            `${changes} unsaved change${changes === 1 ? "" : "s"}`
          ) : (
            "No unsaved changes"
          )}
          {error && <span className="mt-1 block font-semibold text-no">{error}</span>}
        </p>
        <div className="flex gap-2">
          {Object.keys(edits).length > 0 && (
            <button type="button" onClick={() => setEdits({})} className={BTN_GHOST} disabled={pending}>
              Discard
            </button>
          )}
          {/* the page's one gold button is the main form's Save */}
          <button type="button" onClick={() => void save()} className={BTN_GHOST} disabled={pending || changes === 0 || invalid > 0}>
            {pending ? "Saving…" : "Save market types"}
          </button>
        </div>
      </div>
    </section>
  );
}
