"use client";

import { useRef, useState, type FormEvent } from "react";
import type { ApiKeyPickupRedeemResponse } from "@pharos/contracts/api-keys";
import {
  API_ACCESS_TELEGRAM_URL,
  API_ACCESS_X_URL,
  API_KEY_EMAIL_DELIVERY_OPEN,
  buildPublicApiCurlCommand,
} from "@shared/lib/public-api-contract";
import { IssuedTokenPanel } from "@/components/api-access/issued-token-panel";
import { beginPendingApiKeyIssuance } from "@/components/api-access/pending-api-key-recovery";
import { Button } from "@/components/ui/button";
import { useIssuedTokenControls } from "@/hooks/use-issued-token-controls";
import { ApiKeyPickupError, redeemApiKeyPickup } from "@/lib/key-pickup-client";

const PAUSED_MESSAGE = "API key pickup is paused. Contact Pharos for help getting your key.";

function describePickupError(error: unknown): string {
  if (error instanceof ApiKeyPickupError) {
    if (error.reason === "delivery_paused") return PAUSED_MESSAGE;
    if (error.reason === "pickup_outcome_unknown") {
      return "We could not confirm whether this pickup completed. Try submitting the code once more; if it reports invalid or expired, contact Pharos for a replacement key.";
    }
    if (error.status === 429) return `Too many pickup attempts. Try again in ${error.retryAfterSec ?? 60} seconds.`;
    if (error.status === 400 || error.status === 413) {
      return "This pickup code is invalid, expired or already used. Check the code in your most recent email or ask Pharos for a new one.";
    }
  }
  return "Key pickup is temporarily unavailable. Try again in a moment or contact Pharos for help.";
}

export function KeyPickupClient() {
  const [code, setCode] = useState("");
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<ApiKeyPickupRedeemResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestInFlight = useRef(false);
  const { retainIssuedToken, ...controls } = useIssuedTokenControls(issued?.token ?? null, issuing);

  async function retrieveKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!API_KEY_EMAIL_DELIVERY_OPEN || !code.trim() || requestInFlight.current || issued) return;
    requestInFlight.current = true;
    setIssuing(true);
    setError(null);
    const finishIssuance = beginPendingApiKeyIssuance();
    try {
      const result = await redeemApiKeyPickup({ code });
      retainIssuedToken(result.token);
      setIssued(result);
      setCode("");
    } catch (error) {
      setError(describePickupError(error));
    } finally {
      finishIssuance();
      requestInFlight.current = false;
      setIssuing(false);
    }
  }

  if (issued) {
    const { key, token } = issued;
    return (
      <div className="pharos-card-shell p-4 sm:p-5">
        <h2 className="text-lg font-semibold">{key.name}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          <span className="capitalize">{key.plan.replaceAll("_", " ")}</span>
          {" · "}{key.rateLimitPerMinute.toLocaleString()} requests/min
          {" · "}{key.monthlyRequestQuota == null ? "No monthly quota" : `${key.monthlyRequestQuota.toLocaleString()} requests/month`}
        </p>
        <IssuedTokenPanel
          {...controls}
          token={token}
          keyPrefix={key.keyPrefix}
          expiresAt={key.expiresAt}
          curlCommand={buildPublicApiCurlCommand({ tokenReference: token, includeAcceptHeader: true })}
          onceCopy="The API key is shown once. Save it before leaving this page."
        />
      </div>
    );
  }

  return (
    <div className="pharos-card-shell space-y-4 p-4 sm:p-5">
      {API_KEY_EMAIL_DELIVERY_OPEN ? (
        <form method="post" className="space-y-3" onSubmit={retrieveKey} aria-busy={issuing}>
          <label htmlFor="pickup-code" className="block text-sm font-medium">Pickup code</label>
          <input
            id="pickup-code"
            type="text"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            required
            disabled={issuing}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            className="pharos-focus-ring min-h-11 w-full max-w-sm rounded-md border border-input bg-background px-3 font-mono text-sm"
          />
          <div>
            <Button type="submit" className="min-h-11" disabled={issuing || !code.trim()}>
              {issuing ? "Retrieving API key…" : "Retrieve API key"}
            </Button>
          </div>
        </form>
      ) : <p role="status" className="text-sm">{PAUSED_MESSAGE}</p>}
      {error ? <p role="alert" className="text-sm text-state-danger-strong">{error}</p> : null}
      <p className="border-t border-border/60 pt-3 text-sm text-muted-foreground">
        Need help? Contact{" "}
        <a href={API_ACCESS_TELEGRAM_URL} className="pharos-prose-link">@TokenBrice on Telegram</a>
        {" or "}
        <a href={API_ACCESS_X_URL} className="pharos-prose-link">@PharosWatch on X</a>.
      </p>
    </div>
  );
}
