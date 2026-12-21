"use client";

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { sha256Hex } from "@shared/lib/sha256";
import { AdminActionExecutionDialog } from "@/components/status/admin-action-execution-dialog";
import type {
  AdminActionDialogRequest,
  AdminActionDialogState,
  AdminActionExecution,
  AdminActionExecutionController,
  AdminActionExecutionRequest,
  AdminActionReadinessSource,
  AdminMutationExecution,
} from "@/components/status/admin-action-execution-types";
import {
  createAdminMutationIdempotencyKey,
  useAdminMutationController,
} from "@/components/status/admin-mutation-intent";
import { focusElement } from "@/lib/focus-element";
import type { ActionReadinessCheck } from "@/lib/status/admin-ops-insights";
export type {
  AdminActionDialogRequest,
  AdminActionDialogState,
  AdminActionExecution,
  AdminActionExecutionController,
  AdminActionExecutionRequest,
  AdminActionReadinessSource,
} from "@/components/status/admin-action-execution-types";

const EMPTY_READINESS_CHECKS: readonly ActionReadinessCheck[] = [];
const UNMOUNTED_READINESS_CHECKS: readonly ActionReadinessCheck[] = [
  {
    id: "fresh-status-view",
    label: "Dashboard data",
    state: "blocked",
    detail: "The triggering control unmounted before execution; close and reopen this action after refreshing status.",
  },
];

interface ProviderReadinessChannel {
  source: AdminActionReadinessSource;
  snapshot: readonly ActionReadinessCheck[];
  listeners: Set<() => void>;
  unmounted: boolean;
}

function createProviderReadinessChannel(onEmptyUnmount: () => void): ProviderReadinessChannel {
  const channel: ProviderReadinessChannel = {
    source: {
      getSnapshot: () => channel.snapshot,
      subscribe: (listener) => {
        channel.listeners.add(listener);
        return () => {
          channel.listeners.delete(listener);
          if (channel.unmounted && channel.listeners.size === 0) onEmptyUnmount();
        };
      },
    },
    snapshot: EMPTY_READINESS_CHECKS,
    listeners: new Set(),
    unmounted: false,
  };
  return channel;
}

function publishChannelSnapshot(channel: ProviderReadinessChannel, nextSnapshot: readonly ActionReadinessCheck[]) {
  if (channel.snapshot === nextSnapshot) return;
  channel.snapshot = nextSnapshot;
  channel.listeners.forEach((listener) => listener());
}

interface AdminActionExecutionContextValue extends AdminActionExecutionController {
  openDialog: (request: AdminActionDialogRequest) => void;
  getReadinessSource: (token: symbol) => AdminActionReadinessSource;
  registerReadiness: (token: symbol, checks: readonly ActionReadinessCheck[]) => void;
  unregisterReadiness: (token: symbol) => void;
}

const AdminActionExecutionContext = createContext<AdminActionExecutionContextValue | null>(null);

function getAdminActionExecutionKey(request: AdminActionExecutionRequest): string {
  return `${request.action.path}\u0000${request.scopeKey}`;
}

function getAdminActionMutationRequest(request: AdminActionExecutionRequest) {
  return {
    path: request.requestPath,
    method: request.requestMethod,
  };
}

function decorateAdminActionExecution(
  execution: AdminMutationExecution<AdminActionExecutionRequest>,
  request: AdminActionExecutionRequest,
): AdminActionExecution {
  return {
    ...execution,
    idempotencyKeyHash: sha256Hex(execution.idempotencyKey),
    action: request.action,
    executionKey: execution.laneKey,
    requestPath: request.requestPath,
    requestMethod: request.requestMethod,
    scopeKey: request.scopeKey,
    scopeLabel: request.scopeLabel,
  };
}

export function AdminActionExecutionProvider({
  children,
  createIdempotencyKey = createAdminMutationIdempotencyKey,
}: {
  children: ReactNode;
  createIdempotencyKey?: () => string;
}) {
  const controller = useAdminMutationController<AdminActionExecutionRequest, AdminActionExecution>({
    getLaneKey: getAdminActionExecutionKey,
    getMutationRequest: getAdminActionMutationRequest,
    decorateExecution: decorateAdminActionExecution,
    createIdempotencyKey,
  });
  const nextDialogIdRef = useRef(0);
  const readinessChannelsRef = useRef(new Map<symbol, ProviderReadinessChannel>());
  const [dialogRequest, setDialogRequest] = useState<AdminActionDialogState | null>(null);

  const getOrCreateReadinessChannel = useCallback((token: symbol): ProviderReadinessChannel => {
    let channel = readinessChannelsRef.current.get(token);
    if (!channel) {
      channel = createProviderReadinessChannel(() => {
        readinessChannelsRef.current.delete(token);
      });
      readinessChannelsRef.current.set(token, channel);
    }
    return channel;
  }, []);

  const getReadinessSource = useCallback(
    (token: symbol): AdminActionReadinessSource => getOrCreateReadinessChannel(token).source,
    [getOrCreateReadinessChannel],
  );

  const registerReadiness = useCallback(
    (token: symbol, checks: readonly ActionReadinessCheck[]) => {
      const channel = getOrCreateReadinessChannel(token);
      channel.unmounted = false;
      publishChannelSnapshot(channel, checks);
    },
    [getOrCreateReadinessChannel],
  );

  const unregisterReadiness = useCallback((token: symbol) => {
    const channel = readinessChannelsRef.current.get(token);
    if (!channel) return;
    channel.unmounted = true;
    // Invalidate live readiness for the dialog bound to this specific control
    // token, even if a sibling control for the same action remains mounted.
    publishChannelSnapshot(channel, UNMOUNTED_READINESS_CHECKS);
    if (channel.listeners.size === 0) readinessChannelsRef.current.delete(token);
  }, []);

  const openDialog = useCallback((request: AdminActionDialogRequest) => {
    nextDialogIdRef.current += 1;
    setDialogRequest({ ...request, dialogId: nextDialogIdRef.current });
  }, []);

  const value: AdminActionExecutionContextValue = {
    current: controller.current,
    executions: controller.executions,
    execute: controller.runCurrentOrCreate,
    retry: controller.retrySame,
    startNew: controller.startNew,
    openDialog,
    getReadinessSource,
    registerReadiness,
    unregisterReadiness,
  };

  return (
    <AdminActionExecutionContext.Provider value={value}>
      {children}
      {dialogRequest && (
        <AdminActionExecutionDialog
          key={dialogRequest.dialogId}
          request={dialogRequest}
          controller={value}
          onClose={() => {
            const returnFocus = dialogRequest.returnFocus;
            setDialogRequest(null);
            focusElement(returnFocus);
          }}
        />
      )}
    </AdminActionExecutionContext.Provider>
  );
}

function useAdminActionExecutionContext(): AdminActionExecutionContextValue {
  const context = useContext(AdminActionExecutionContext);
  if (!context) {
    throw new Error("Admin action controls must be rendered inside AdminActionExecutionProvider");
  }
  return context;
}

export function useAdminActionExecutions(): readonly AdminActionExecution[] {
  return useAdminActionExecutionContext().executions;
}

export function useAdminActionDialog(actionPath: string) {
  const context = useAdminActionExecutionContext();
  return {
    execution: context.executions.find((candidate) => candidate.action.path === actionPath),
    openDialog: context.openDialog,
    getReadinessSource: context.getReadinessSource,
    registerReadiness: context.registerReadiness,
    unregisterReadiness: context.unregisterReadiness,
  };
}
