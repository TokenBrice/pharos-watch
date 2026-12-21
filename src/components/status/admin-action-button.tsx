"use client";

import { useLayoutEffect, useState } from "react";
import type { StatusPageAction } from "@shared/lib/api-endpoints";
import {
  type AdminActionExecution,
  useAdminActionDialog,
} from "@/components/status/admin-action-execution-provider";
import { Button } from "@/components/ui/button";
import type { ActionReadinessCheck } from "@/lib/status/admin-ops-insights";

interface AdminActionButtonProps {
  action: StatusPageAction;
  buttonClassName?: string;
  buttonLabel?: string;
  fullWidth?: boolean;
  initialDryRun?: boolean;
  readinessChecks?: readonly ActionReadinessCheck[];
  onFinished?: (execution: AdminActionExecution) => void;
}

const EMPTY_READINESS_CHECKS: readonly ActionReadinessCheck[] = [];

export function AdminActionButton({
  action,
  buttonClassName,
  buttonLabel,
  fullWidth = true,
  initialDryRun,
  readinessChecks,
  onFinished,
}: AdminActionButtonProps) {
  const { execution, openDialog, getReadinessSource, registerReadiness, unregisterReadiness } =
    useAdminActionDialog(action.path);
  const loading = execution?.requestInFlight === true;
  const [readinessToken] = useState(() => Symbol("admin-action-readiness"));
  const effectiveChecks = readinessChecks ?? EMPTY_READINESS_CHECKS;

  useLayoutEffect(() => {
    registerReadiness(action.path, readinessToken, effectiveChecks);
  }, [action.path, effectiveChecks, readinessToken, registerReadiness]);

  useLayoutEffect(() => {
    return () => {
      unregisterReadiness(action.path, readinessToken);
    };
  }, [action.path, readinessToken, unregisterReadiness]);

  return (
    <Button
      type="button"
      variant={action.destructive ? "destructive" : "outline"}
      size="sm"
      className={`min-h-11 ${fullWidth ? "w-full" : ""}${buttonClassName ? ` ${buttonClassName}` : ""}`.trim()}
      disabled={loading}
      aria-busy={loading}
      data-execution-status={execution?.status ?? "idle"}
      onClick={(event) => {
        registerReadiness(action.path, readinessToken, effectiveChecks);
        openDialog({
          action,
          initialDryRun,
          readinessChecks,
          readinessSource: getReadinessSource(action.path),
          onFinished,
          returnFocus: event.currentTarget,
        });
      }}
    >
      {loading ? "Running..." : (buttonLabel ?? action.label)}
    </Button>
  );
}
