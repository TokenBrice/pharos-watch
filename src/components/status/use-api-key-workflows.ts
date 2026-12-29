"use client";

import { useEffect, useRef, useState } from "react";
import type {
  ApiKeyCreateResponse,
  ApiKeyEmailDeliveryCreateResponse,
  ApiKeyMutationResponse,
  ApiKeyRotateResponse,
  ApiKeySummary,
} from "@pharos/contracts/api-keys";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { focusElement } from "@/lib/focus-element";
import { useApiKeyAuditLog, useApiKeyEmailDeliveries, useApiKeys } from "@/hooks/admin-api-hooks";
import {
  buildApiKeyExpiryWindow,
  buildApiKeyInventoryView,
  buildCreateApiKeyPayload,
  buildEditableKeyState,
  buildUpdateApiKeyPayload,
  DEFAULT_CREATE_KEY_STATE,
  type CreateKeyState,
  type EditableKeyState,
} from "@/lib/api-key-admin-view-model";
import { useApiKeyInventoryController } from "@/hooks/use-api-key-inventory-controller";
import {
  buildAdminMutationReceiptMetadata,
  type AdminMutationReceiptMetadata,
} from "./admin-mutation-feedback";
import {
  type AdminMutationIntentExecution,
  type AdminMutationIntentMode,
  useAdminMutationIntents,
} from "./admin-mutation-intent";

const EMPTY_KEYS: readonly ApiKeySummary[] = [];

export const API_KEY_CREATE_LANE = "api-key:create";
export const API_KEY_CREATE_EMAIL_LANE = "api-key:create-email";

export type ApiKeyLifecycleAction = "rotate" | "rotate-email" | "deactivate";

export interface PendingApiKeyLifecycleAction {
  action: ApiKeyLifecycleAction;
  apiKey: ApiKeySummary;
}

export interface RevealedApiKeyToken {
  label: string;
  token: string;
  laneKey: string;
  execution: AdminMutationIntentExecution;
}

export interface ApiKeyTokenRecovery {
  label: string;
  apiKey: ApiKeySummary;
  recovery: string;
  origin: HTMLElement | null;
  execution: AdminMutationIntentExecution;
}

export function apiKeyUpdateLane(keyId: number): string {
  return `api-key:update:${keyId}`;
}

function apiKeyLifecycleLane(action: ApiKeyLifecycleAction, keyId: number): string {
  return `api-key:${action}:${keyId}`;
}

function supersessionNote(warning: ApiKeyEmailDeliveryCreateResponse["warning"]): string {
  return warning === "supersession_failed"
    ? " Earlier pickup codes for this key could not be revoked and may still work; revoke them under Email deliveries."
    : "";
}

export function useApiKeyWorkflows() {
  const { data, error, isLoading, isFetching, refetch } = useApiKeys();
  const { executions, runIntent, clear } = useAdminMutationIntents();
  const [createState, setCreateState] = useState<CreateKeyState>(DEFAULT_CREATE_KEY_STATE);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [deliveriesOpen, setDeliveriesOpen] = useState(false);
  const deliveriesQuery = useApiKeyEmailDeliveries({ enabled: deliveriesOpen });
  const [busyKeyId, setBusyKeyId] = useState<number | null>(null);
  const [createBusyAction, setCreateBusyAction] = useState<"create" | "create-email" | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ receipt: AdminMutationReceiptMetadata; message: string } | null>(null);
  const [pendingLifecycle, setPendingLifecycle] = useState<PendingApiKeyLifecycleAction | null>(null);
  const [revealedToken, setRevealedToken] = useState<RevealedApiKeyToken | null>(null);
  const [tokenRecovery, setTokenRecovery] = useState<ApiKeyTokenRecovery | null>(null);
  const [mountedAtSeconds] = useState(() => Math.floor(Date.now() / 1000));

  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const detailPanelRef = useRef<HTMLElement>(null);
  const inventoryWorkbenchRef = useRef<HTMLDivElement>(null);
  const selectionOriginRef = useRef<HTMLButtonElement | null>(null);
  const lifecycleOriginRef = useRef<HTMLElement | null>(null);
  const tokenOriginRef = useRef<HTMLElement | null>(null);

  const keys = data?.keys ?? EMPTY_KEYS;
  const nowSeconds = data?.generatedAt ?? mountedAtSeconds;
  const inventory = useApiKeyInventoryController(keys, nowSeconds);
  const {
    expiryPreset,
    inventoryQuery,
    selectedKey,
    selectedKeyId,
    setDrafts,
    setSelectedKeyId,
  } = inventory;
  const auditQuery = useApiKeyAuditLog(selectedKey?.id ?? null);
  const selectedKeyIdOnPage = selectedKey?.id ?? null;

  const reconcileStateRef = useRef({ inventoryQuery, expiryPreset, selectedKeyId, keys, nowSeconds });
  useEffect(() => {
    reconcileStateRef.current = { inventoryQuery, expiryPreset, selectedKeyId, keys, nowSeconds };
  }, [expiryPreset, inventoryQuery, keys, nowSeconds, selectedKeyId]);

  useEffect(() => {
    if (selectedKeyIdOnPage != null) detailPanelRef.current?.focus();
  }, [selectedKeyIdOnPage]);

  function selectKey(apiKey: ApiKeySummary, origin: HTMLButtonElement) {
    if (selectedKeyId === apiKey.id) {
      setSelectedKeyId(null);
      return;
    }
    selectionOriginRef.current = origin;
    setSelectedKeyId(apiKey.id);
  }

  function closeKeyDetails() {
    const origin = selectionOriginRef.current;
    setSelectedKeyId(null);
    focusElement(origin);
  }

  async function refreshInventory() {
    const result = await refetch();
    return result?.data;
  }

  function revealToken(
    execution: AdminMutationIntentExecution,
    response: ApiKeyCreateResponse | ApiKeyRotateResponse,
    action: "created" | "rotated",
    origin: HTMLElement | null,
  ) {
    const label = `${action === "created" ? "Created" : "Rotated"} ${response.key.name}`;
    const token = typeof response.token === "string" && response.token.trim().length > 0 ? response.token : null;
    if (!token) {
      const replayResponse = response as typeof response & {
        recovery?: unknown;
        tokenUnavailableOnReplay?: unknown;
      };
      setTokenRecovery({
        label,
        apiKey: response.key,
        recovery:
          typeof replayResponse.recovery === "string"
            ? replayResponse.recovery
            : "The plaintext token was not returned. Rotate this identified key to issue a replacement token before using it.",
        origin,
        execution,
      });
      return;
    }
    tokenOriginRef.current = origin;
    setRevealedToken({
      label,
      token,
      laneKey: execution.laneKey,
      execution,
    });
  }

  async function refreshDeliveries() {
    setDeliveriesOpen(true);
    await deliveriesQuery.refetch();
  }

  async function runCreate(mode: AdminMutationIntentMode, action: "create" | "create-email" = "create") {
    const email = action === "create-email";
    const laneKey = email ? API_KEY_CREATE_EMAIL_LANE : API_KEY_CREATE_LANE;
    setErrorMessage(null);
    setReceipt(null);
    const execution = await runIntent({
      laneKey,
      mode,
      buildRequest: () => {
        const payload = buildCreateApiKeyPayload(createState);
        return {
          laneKey,
          path: email ? API_PATHS.apiKeyEmailDeliveries() : API_PATHS.apiKeys(),
          body: email ? { ...payload, purpose: "issue", ownerEmail: createState.ownerEmail.trim() } : payload,
        };
      },
      setBusy: (busy) => setCreateBusyAction(busy ? action : null),
      onError: setErrorMessage,
    });
    if (email && execution) {
      if (execution.status === "succeeded") {
        const { delivery, warning } = execution.data as ApiKeyEmailDeliveryCreateResponse;
        setReceipt({
          receipt: buildAdminMutationReceiptMetadata(execution),
          message: `Pickup sent to ${delivery.email} for ${delivery.keyName}.${supersessionNote(warning)}`,
        });
        setCreateState(DEFAULT_CREATE_KEY_STATE);
        setIsCreateOpen(false);
      }
      await refreshDeliveries();
      return;
    }
    if (execution?.status !== "succeeded") return;

    try {
      revealToken(execution, execution.data as ApiKeyCreateResponse, "created", createTriggerRef.current);
      setCreateState(DEFAULT_CREATE_KEY_STATE);
      setIsCreateOpen(false);
      await refreshInventory();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Created API key token could not be shown");
    }
  }

  async function runUpdate(apiKey: ApiKeySummary, draft: EditableKeyState, mode: AdminMutationIntentMode) {
    const laneKey = apiKeyUpdateLane(apiKey.id);
    setErrorMessage(null);
    setReceipt(null);
    const execution = await runIntent({
      laneKey,
      mode,
      buildRequest: () => ({
        laneKey,
        path: API_PATHS.apiKeyUpdate(apiKey.id),
        body: buildUpdateApiKeyPayload(draft),
      }),
      setBusy: (busy) => setBusyKeyId(busy ? apiKey.id : null),
      onError: setErrorMessage,
    });
    if (execution?.status !== "succeeded") return;

    const response = execution.data as ApiKeyMutationResponse;
    setDrafts((previous) => ({ ...previous, [apiKey.id]: buildEditableKeyState(response.key) }));
    setReceipt({
      receipt: buildAdminMutationReceiptMetadata(execution),
      message: `Updated ${response.key.name}.`,
    });
    const refreshedInventory = await refreshInventory();
    const latest = reconcileStateRef.current;
    const reconciledKeys =
      refreshedInventory?.keys ?? latest.keys.map((key) => (key.id === response.key.id ? response.key : key));
    const refreshedNowSeconds = refreshedInventory?.generatedAt ?? latest.nowSeconds;
    const refreshedView = buildApiKeyInventoryView(reconciledKeys, refreshedNowSeconds, {
      ...latest.inventoryQuery,
      expiryWindow: buildApiKeyExpiryWindow(latest.expiryPreset, refreshedNowSeconds),
    });
    const selectedKeyIsRendered = refreshedView.keys.some((key) => key.id === apiKey.id);
    if (latest.selectedKeyId === apiKey.id) {
      if (!selectedKeyIsRendered) {
        setSelectedKeyId(null);
        selectionOriginRef.current = null;
        focusElement(inventoryWorkbenchRef.current);
      } else {
        await auditQuery.refetch();
      }
    }
  }

  function requestLifecycle(action: ApiKeyLifecycleAction, apiKey: ApiKeySummary, origin: HTMLElement) {
    setErrorMessage(null);
    setReceipt(null);
    lifecycleOriginRef.current = origin;
    setPendingLifecycle({ action, apiKey });
  }

  function closeLifecycleDialog() {
    const origin = lifecycleOriginRef.current;
    setPendingLifecycle(null);
    focusElement(origin);
  }

  async function runLifecycle(mode: AdminMutationIntentMode) {
    if (!pendingLifecycle) return;
    const { action, apiKey } = pendingLifecycle;
    const laneKey = apiKeyLifecycleLane(action, apiKey.id);
    const execution = await runIntent({
      laneKey,
      mode,
      buildRequest: () => ({
        laneKey,
        path: action === "rotate-email"
          ? API_PATHS.apiKeyEmailDeliveries()
          : action === "rotate"
            ? API_PATHS.apiKeyRotate(apiKey.id)
            : API_PATHS.apiKeyDeactivate(apiKey.id),
        body: action === "rotate-email"
          ? {
              purpose: "rotate",
              apiKeyId: apiKey.id,
              ...(apiKey.ownerEmail ? { expectedOwnerEmail: apiKey.ownerEmail } : {}),
              expectedKeyPrefix: apiKey.keyPrefix,
            }
          : undefined,
      }),
      setBusy: (busy) => setBusyKeyId(busy ? apiKey.id : null),
    });
    if (action === "rotate-email" && execution) {
      if (execution.status === "succeeded") {
        const { delivery, warning } = execution.data as ApiKeyEmailDeliveryCreateResponse;
        setReceipt({
          receipt: buildAdminMutationReceiptMetadata(execution),
          message: `Rotation pickup sent to ${delivery.email} for ${delivery.keyName}.${supersessionNote(warning)}`,
        });
        closeLifecycleDialog();
      }
      await refreshDeliveries();
      return;
    }
    if (execution?.status !== "succeeded") return;

    if (action === "rotate") {
      try {
        revealToken(execution, execution.data as ApiKeyRotateResponse, "rotated", lifecycleOriginRef.current);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Rotated API key token could not be shown");
      }
    } else {
      const response = execution.data as ApiKeyMutationResponse;
      setReceipt({
        receipt: buildAdminMutationReceiptMetadata(execution),
        message: `Deactivated ${response.key.name}.`,
      });
    }
    setPendingLifecycle(null);
    await refreshInventory();
    if (selectedKeyId === apiKey.id) await auditQuery.refetch();
  }

  async function runDeliveryRevocation(deliveryId: string, mode: AdminMutationIntentMode) {
    setReceipt(null);
    const laneKey = `api-key:revoke-email:${deliveryId}`;
    const execution = await runIntent({
      laneKey,
      mode,
      buildRequest: () => ({ laneKey, path: API_PATHS.apiKeyEmailDeliveryRevoke(), body: { deliveryId } }),
    });
    if (execution?.status === "succeeded") {
      setReceipt({ receipt: buildAdminMutationReceiptMetadata(execution), message: "Email delivery revoked." });
    }
    if (execution) await refreshDeliveries();
  }

  function closeTokenDialog() {
    if (!revealedToken) return;
    const origin = tokenOriginRef.current;
    setReceipt({
      receipt: buildAdminMutationReceiptMetadata(revealedToken.execution),
      message: `${revealedToken.label}; one-time token closed.`,
    });
    clear(revealedToken.laneKey);
    setRevealedToken(null);
    focusElement(origin);
  }

  function closeTokenRecovery() {
    if (!tokenRecovery) return;
    const origin = tokenRecovery.origin;
    setReceipt({
      receipt: buildAdminMutationReceiptMetadata(tokenRecovery.execution),
      message: `${tokenRecovery.label}; one-time token was unavailable on replay.`,
    });
    clear(tokenRecovery.execution.laneKey);
    setTokenRecovery(null);
    focusElement(origin);
  }

  function rotateRecoveredKey() {
    if (!tokenRecovery) return;
    lifecycleOriginRef.current = tokenRecovery.origin;
    setReceipt(null);
    setPendingLifecycle({ action: "rotate", apiKey: tokenRecovery.apiKey });
    setTokenRecovery(null);
  }

  const pendingLane = pendingLifecycle ? apiKeyLifecycleLane(pendingLifecycle.action, pendingLifecycle.apiKey.id) : null;
  const pendingExecution = pendingLane ? executions[pendingLane] : undefined;
  const pendingBusy = pendingExecution?.requestInFlight === true;
  // Uses the deliveries list only when the operator already loaded it.
  const deactivateOwner = pendingLifecycle?.action === "deactivate"
    ? pendingLifecycle.apiKey.ownerEmail?.trim().toLowerCase()
    : undefined;
  const pendingIssuePickups = deactivateOwner
    ? (deliveriesQuery.data?.deliveries ?? []).filter((delivery) =>
        delivery.purpose === "issue" && delivery.status === "pending" && delivery.email === deactivateOwner,
      ).length
    : 0;

  return {
    keys,
    nowSeconds,
    error,
    isLoading,
    isFetching,
    executions,
    inventory,
    auditQuery,
    deliveriesQuery,
    deliveriesOpen,
    setDeliveriesOpen,
    createState,
    setCreateState,
    isCreateOpen,
    setIsCreateOpen,
    busyKeyId,
    createBusyAction,
    errorMessage,
    receipt,
    pendingLifecycle,
    pendingExecution,
    pendingBusy,
    pendingIssuePickups,
    revealedToken,
    tokenRecovery,
    createTriggerRef,
    detailPanelRef,
    inventoryWorkbenchRef,
    selectKey,
    closeKeyDetails,
    refreshInventory,
    runCreate,
    runUpdate,
    requestLifecycle,
    closeLifecycleDialog,
    runLifecycle,
    runDeliveryRevocation,
    closeTokenDialog,
    closeTokenRecovery,
    rotateRecoveredKey,
  };
}
