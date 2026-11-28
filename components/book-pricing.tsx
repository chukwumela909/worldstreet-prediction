"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { BookPricing } from "@/lib/book-pricing";
import { useMyMaxStakeKobo } from "@/lib/naira-wallet";
import {
  DEFAULT_MAX_STAKE_KOBO,
  DEFAULT_MIN_STAKE_KOBO,
  isNearCertain,
  quoteKobo,
  quoteMultiplier,
  typeMaxStakeKobo,
  type QuoteEvent,
} from "@/lib/book";

/**
 * Hands the API's pricing parameters (lib/book-pricing.ts, loaded by the
 * root layout) to every client component that quotes a price or takes
 * a stake. Null — no API configured, an API too old to publish them, or
 * one that errored — means international trading is off and Local
 * markets quote at their raw price.
 */
const PricingContext = createContext<BookPricing | null>(null);

export function BookPricingProvider({
  pricing,
  children,
}: {
  pricing: BookPricing | null;
  children: ReactNode;
}) {
  return <PricingContext.Provider value={pricing}>{children}</PricingContext.Provider>;
}

/**
 * Book quotes bound to the API's current pricing — see lib/book.ts. The
 * one price path: every buy button, payout multiple and stake form
 * reads its numbers from here.
 *
 * `quoteKobo` / `quoteMultiplier` take the outcome's auto-rise as an
 * optional third argument: the bet slip and the market page's outcome
 * rows read it from useMarketRises (lib/use-market-rises.ts) and pass
 * it; cards and lists leave it out and show the base price. The fourth,
 * the market's own title, settles its type (lib/market-types.ts) where
 * the event's titles alone don't — the slip and outcome rows pass it.
 *
 * `international` is true only while the API's admin switch is on; with
 * it off an international outcome has no quote (0) and its multiple is
 * Polymarket's own. `autoAdjusting` is true while the API publishes an
 * auto-adjusting spread — the only time rises are worth fetching. The
 * stake limits are the API's, or its defaults (₦100–₦50,000) when it
 * published none; the maximum is the signed-in customer's own when their
 * stake level gives them less (GET /v1/wallet/ngn), so the slip shows and
 * clamps to it up front instead of the bet being refused.
 */
export function useQuote() {
  const pricing = useContext(PricingContext);
  const myMaxStakeKobo = useMyMaxStakeKobo();
  return useMemo(
    () => ({
      quoteKobo: (event: QuoteEvent, price: string, riseBps = 0, marketTitle?: string) =>
        quoteKobo(event, price, pricing, riseBps, marketTitle),
      quoteMultiplier: (event: QuoteEvent, price: string, riseBps = 0, marketTitle?: string) =>
        quoteMultiplier(event, price, pricing, riseBps, marketTitle),
      /** Off sale: priced above the desk's ceiling, almost decided. */
      nearCertain: (event: QuoteEvent, price: string, riseBps = 0, marketTitle?: string) =>
        isNearCertain(event, price, pricing, riseBps, marketTitle),
      /**
       * The most one bet on this market may stake: the limit below, or the
       * market type's own cap when that's lower (the API scales the type's
       * cap by the customer's stake level too, and says so if it bites).
       */
      maxStakeFor: (event: QuoteEvent, marketTitle?: string) => {
        const cap = typeMaxStakeKobo(event, pricing, marketTitle);
        const max = Math.min(
          pricing?.maxStakeKobo ?? DEFAULT_MAX_STAKE_KOBO,
          myMaxStakeKobo ?? Number.POSITIVE_INFINITY,
        );
        return cap > 0 ? Math.min(max, cap) : max;
      },
      international: pricing?.internationalTrading === true,
      autoAdjusting: (pricing?.autoSpreadStepKobo ?? 0) > 0,
      minStakeKobo: pricing?.minStakeKobo ?? DEFAULT_MIN_STAKE_KOBO,
      maxStakeKobo: Math.min(
        pricing?.maxStakeKobo ?? DEFAULT_MAX_STAKE_KOBO,
        myMaxStakeKobo ?? Number.POSITIVE_INFINITY,
      ),
    }),
    [pricing, myMaxStakeKobo],
  );
}
