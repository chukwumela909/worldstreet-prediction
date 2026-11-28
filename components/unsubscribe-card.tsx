"use client";

import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { API_BASE } from "@/lib/auth-config";

/**
 * The unsubscribe page's card: one button to stop announcements, and one
 * to take it back. Only announcements stop — emails about the customer's
 * own money and support replies still come.
 */

type State = "ready" | "busy" | "out" | "in" | "error";

async function post(path: string, token: string): Promise<boolean> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return res.ok;
}

export function UnsubscribeCard() {
  const token = useSearchParams().get("token")?.trim() ?? "";
  const [state, setState] = useState<State>("ready");

  const run = async (path: string, done: State) => {
    setState("busy");
    try {
      setState((await post(path, token)) ? done : "error");
    } catch {
      setState("error");
    }
  };

  const valid = token.length >= 10 && Boolean(API_BASE);

  return (
    <div className="mx-auto max-w-md rounded-xl border border-border bg-surface p-6 text-center shadow-card">
      {!valid ? (
        <>
          <h1 className="text-xl font-semibold">This link isn&rsquo;t complete</h1>
          <p className="mt-2 text-sm text-secondary">
            Open the unsubscribe link from the email again, or contact support and we&rsquo;ll do it for you.
          </p>
        </>
      ) : state === "out" ? (
        <>
          <h1 className="text-xl font-semibold">You&rsquo;re unsubscribed</h1>
          <p className="mt-2 text-sm text-secondary">
            We won&rsquo;t send you announcements any more. You&rsquo;ll still get emails about your own account and
            money.
          </p>
          <button
            type="button"
            onClick={() => void run("/v1/unsubscribe/undo", "in")}
            className="mt-5 inline-flex h-10 items-center rounded-sm border border-border px-4 text-sm font-semibold text-secondary hover:border-border-hover hover:text-primary"
          >
            I changed my mind — keep sending
          </button>
        </>
      ) : state === "in" ? (
        <>
          <h1 className="text-xl font-semibold">You&rsquo;re subscribed again</h1>
          <p className="mt-2 text-sm text-secondary">We&rsquo;ll keep you posted on new markets.</p>
          <Link
            href="/"
            className="pressable mt-5 inline-flex h-10 items-center rounded-sm bg-accent px-4 text-sm font-semibold text-on-accent hover:bg-accent-hover"
          >
            See the markets
          </Link>
        </>
      ) : (
        <>
          <h1 className="text-xl font-semibold">Stop announcement emails?</h1>
          <p className="mt-2 text-sm text-secondary">
            These are our emails about new markets and features. Emails about your own account and money will still
            come.
          </p>
          {state === "error" && (
            <p className="mt-3 text-sm font-semibold text-no">That didn&rsquo;t work — try again, or contact support.</p>
          )}
          <button
            type="button"
            disabled={state === "busy"}
            onClick={() => void run("/v1/unsubscribe", "out")}
            className="pressable mt-5 inline-flex h-10 items-center rounded-sm bg-accent px-4 text-sm font-semibold text-on-accent hover:bg-accent-hover disabled:opacity-40"
          >
            {state === "busy" ? "Unsubscribing…" : "Unsubscribe"}
          </button>
        </>
      )}
    </div>
  );
}
