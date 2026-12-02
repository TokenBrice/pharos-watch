"use client";

import type { AdminMutationIntentExecution } from "./admin-mutation-intent";
import { Button } from "@/components/ui/button";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";

export interface AdminMutationReceiptMetadata {
  httpStatus: number | null;
  idempotentReplay: boolean | null;
  executionCertainty: string | null;
  idempotencyKey: string;
}

export function buildAdminMutationReceiptMetadata(
  execution: AdminMutationIntentExecution,
): AdminMutationReceiptMetadata {
  return {
    httpStatus: execution.httpStatus,
    idempotentReplay: execution.idempotentReplay,
    executionCertainty: execution.executionCertainty,
    idempotencyKey: execution.idempotencyKey,
  };
}

export function AdminMutationFeedback({
  execution,
  onRetrySame,
  onStartNew,
  newIntentLabel,
  unknownGuidance,
}: {
  execution: AdminMutationIntentExecution | undefined;
  onRetrySame: () => void;
  onStartNew: () => void;
  newIntentLabel?: string;
  unknownGuidance?: string;
}) {
  if (!execution || (execution.status !== "failed" && execution.status !== "unknown")) return null;
  const unknown = execution.status === "unknown";

  return (
    <div
      role={unknown ? "status" : "alert"}
      className={`space-y-2 rounded-md border px-3 py-2 text-xs ${
        unknown
          ? cn(SEVERITY_TONE_CLASS.caution.banner, "text-state-warn-ink")
          : cn(SEVERITY_TONE_CLASS.danger.banner, "text-state-danger-strong")
      }`}
    >
      <p className="font-medium">{unknown ? "Outcome unknown" : "Action failed"}</p>
      {unknown ? (
        <p>{unknownGuidance ?? "The mutation may have completed. Retry the same intent to reconcile its idempotency key before creating a new intent."}</p>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-2xs">
        <span>HTTP {execution.httpStatus ?? "no response"}</span>
        <span>attempt {execution.attempts}</span>
        <span>replay {execution.idempotentReplay == null ? "unknown" : execution.idempotentReplay ? "yes" : "no"}</span>
        <span>certainty {execution.executionCertainty ?? "unknown"}</span>
        <span className="break-all">intent {execution.idempotencyKey}</span>
      </div>
      {execution.warning ? <p>{execution.warning}</p> : null}
      {execution.output ? (
        <pre className={`max-h-40 overflow-auto rounded-sm p-2 ${unknown ? "bg-state-warn-solid/5" : "bg-state-danger-solid/5"}`}>
          {execution.output}
        </pre>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {unknown ? (
          <Button type="button" size="sm" variant="outline" className="min-h-11" onClick={onRetrySame}>
            Retry same intent
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant={unknown ? "destructive" : "outline"}
          className="min-h-11"
          onClick={onStartNew}
        >
          {newIntentLabel ?? (unknown ? "Start new intent" : "Try new intent")}
        </Button>
      </div>
    </div>
  );
}

export function AdminMutationReceipt({
  receipt,
  message,
}: {
  receipt: AdminMutationReceiptMetadata | null;
  message: string | null;
}) {
  if (!receipt || !message) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-md border border-state-positive bg-state-positive-subtle px-3 py-2 text-sm text-state-positive-strong"
    >
      <p>{message}</p>
      <p className="mt-1 font-mono text-2xs">
        HTTP {receipt.httpStatus ?? "unknown"} · replay{" "}
        {receipt.idempotentReplay == null ? "unknown" : receipt.idempotentReplay ? "yes" : "no"} · certainty{" "}
        {receipt.executionCertainty ?? "confirmed"} · intent {receipt.idempotencyKey}
      </p>
    </div>
  );
}
