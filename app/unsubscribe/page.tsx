import type { Metadata } from "next";
import { Suspense } from "react";
import { UnsubscribeCard } from "@/components/unsubscribe-card";

export const metadata: Metadata = {
  title: "Unsubscribe | WorldStreet Predict",
  description: "Stop getting announcement emails from WorldStreet Predict.",
  robots: { index: false },
};

/**
 * Where the link at the foot of every announcement lands
 * (services/api announcements.ts). Nothing happens on opening it — a
 * link scanner can't unsubscribe anyone — the customer presses the
 * button, and can change their mind on the same page.
 */
export default function UnsubscribePage() {
  return (
    <main className="mx-auto w-full max-w-[1400px] px-4 pb-16 pt-10 sm:px-6 sm:pt-16">
      <Suspense fallback={<div className="mx-auto h-56 max-w-md animate-pulse rounded-xl bg-element-2" />}>
        <UnsubscribeCard />
      </Suspense>
    </main>
  );
}
