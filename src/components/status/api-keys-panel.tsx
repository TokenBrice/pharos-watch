"use client";

import { useEffect, useRef, useState } from "react";
import type { ApiKeyCreateResponse, ApiKeyEmailDeliveryCreateResponse, ApiKeyEmailDeliveryStatus, ApiKeyMutationResponse, ApiKeyRotateResponse, ApiKeySummary } from "@pharos/contracts/api-keys";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { RefreshCw } from "lucide-react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { focusElement } from "@/lib/focus-element";
import { useApiKeyAuditLog, useApiKeyEmailDeliveries, useApiKeys } from "@/hooks/admin-api-hooks";
import {
  buildApiKeyExpiryWindow,
  buildApiKeyInventoryView,
  buildCreateApiKeyPayload,
  buildEditableKeyState,
  buildUpdateApiKeyPayload,
  DEFAULT_CREATE_KEY_STATE,
} from "@/lib/api-key-admin-view-model";
import type {
  CreateKeyState,
  EditableKeyState,
} from "@/lib/api-key-admin-view-model";
import { useApiKeyInventoryController } from "@/hooks/use-api-key-inventory-controller";
import {
  AdminMutationFeedback,
  AdminMutationReceipt,
  buildAdminMutationReceiptMetadata,
  type AdminMutationReceiptMetadata,
} from "./admin-mutation-feedback";
import {
  type AdminMutationIntentExecution,
  type AdminMutationIntentMode,
  useAdminMutationIntents,
} from "./admin-mutation-intent";
import {
  ApiKeyInventoryControls,
  ApiKeyInventoryPagination,
  ApiKeyInventorySummary,
  ApiKeyTable,
} from "./api-keys-panel-inventory";
import { ApiKeyDetailEditor, CreateApiKeyForm } from "./api-keys-panel-editor";
import {
  TokenRevealDialog,
  TokenUnavailableReplayDialog,
} from "./api-keys-panel-dialogs";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";
import { STATUS_PANEL_SHELL_CLASS } from "@/components/status/page-primitives";
import { formatStatusTimestamp } from "@/lib/status/dashboard-presentation";
import { StatusPill } from "./severity-pill";

const EMPTY_KEYS: readonly ApiKeySummary[] = [];
const CREATE_LANE = "api-key:create";
const CREATE_EMAIL_LANE = "api-key:create-email";
const EMAIL_OUTCOME_GUIDANCE = "The action may have completed. Inspect the Email deliveries list before starting a new intent. You can retry the same intent to check its outcome.";
const supersessionNote = (warning: ApiKeyEmailDeliveryCreateResponse["warning"]) => warning === "supersession_failed"
  ? " Earlier pickup codes for this key could not be revoked and may still work; revoke them under Email deliveries."
  : "";

const DELIVERY_STATUS_CLASS: Record<ApiKeyEmailDeliveryStatus, string> = {
  pending: SEVERITY_TONE_CLASS.sky.pill,
  redeemed: SEVERITY_TONE_CLASS.ok.pill,
  expired: SEVERITY_TONE_CLASS.neutral.pill,
  revoked: SEVERITY_TONE_CLASS.neutral.pill,
  stale: SEVERITY_TONE_CLASS.caution.pill,
};

type LifecycleAction = "rotate" | "rotate-email" | "deactivate";

interface PendingLifecycleAction {
  action: LifecycleAction;
  apiKey: ApiKeySummary;
}

interface RevealedToken {
  label: string;
  token: string;
  laneKey: string;
  execution: AdminMutationIntentExecution;
}

interface TokenRecovery {
  label: string;
  apiKey: ApiKeySummary;
  recovery: string;
  origin: HTMLElement | null;
  execution: AdminMutationIntentExecution;
}

function updateLane(keyId: number): string {
  return `api-key:update:${keyId}`;
}

function lifecycleLane(action: LifecycleAction, keyId: number): string {
  return `api-key:${action}:${keyId}`;
}

export function ApiKeysPanel() {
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
  const [pendingLifecycle, setPendingLifecycle] = useState<PendingLifecycleAction | null>(null);
  const [revealedToken, setRevealedToken] = useState<RevealedToken | null>(null);
  const [tokenRecovery, setTokenRecovery] = useState<TokenRecovery | null>(null);
  const [mountedAtSeconds] = useState(() => Math.floor(Date.now() / 1000));
  const createTriggerRef = useRef<HTMLButtonElement>(null);
  const detailPanelRef = useRef<HTMLElement>(null);
  const inventoryWorkbenchRef = useRef<HTMLDivElement>(null);
  const selectionOriginRef = useRef<HTMLButtonElement | null>(null);
  const lifecycleOriginRef = useRef<HTMLElement | null>(null);
  const tokenOriginRef = useRef<HTMLElement | null>(null);

  const keys = data?.keys ?? EMPTY_KEYS;
  const nowSeconds = data?.generatedAt ?? mountedAtSeconds;
  const {
    changeExpiryPreset,
    changeInventoryPage,
    changeInventoryPageSize,
    expiryPreset,
    filterOptions,
    inventoryQuery,
    inventoryView,
    keySummary,
    resetInventoryView,
    selectedDraft,
    selectedKey,
    selectedKeyId,
    setDrafts,
    setSelectedKeyId,
    updateInventoryQuery,
    updateSelectedDraft,
  } = useApiKeyInventoryController(keys, nowSeconds);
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
    const laneKey = email ? CREATE_EMAIL_LANE : CREATE_LANE;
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
        setReceipt({ receipt: buildAdminMutationReceiptMetadata(execution), message: `Pickup sent to ${delivery.email} for ${delivery.keyName}.${supersessionNote(warning)}` });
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
    const laneKey = updateLane(apiKey.id);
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

  function requestLifecycle(action: LifecycleAction, apiKey: ApiKeySummary, origin: HTMLElement) {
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
    const laneKey = lifecycleLane(action, apiKey.id);
    const execution = await runIntent({
      laneKey,
      mode,
      buildRequest: () => ({
        laneKey,
        path: action === "rotate-email" ? API_PATHS.apiKeyEmailDeliveries()
          : action === "rotate" ? API_PATHS.apiKeyRotate(apiKey.id) : API_PATHS.apiKeyDeactivate(apiKey.id),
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
        setReceipt({ receipt: buildAdminMutationReceiptMetadata(execution), message: `Rotation pickup sent to ${delivery.email} for ${delivery.keyName}.${supersessionNote(warning)}` });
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

  const pendingLane = pendingLifecycle ? lifecycleLane(pendingLifecycle.action, pendingLifecycle.apiKey.id) : null;
  const pendingExecution = pendingLane ? executions[pendingLane] : undefined;
  const pendingBusy = pendingExecution?.requestInFlight === true;
  // Uses the deliveries list only when the operator already loaded it.
  const deactivateOwner = pendingLifecycle?.action === "deactivate"
    ? pendingLifecycle.apiKey.ownerEmail?.trim().toLowerCase()
    : undefined;
  const pendingIssuePickups = deactivateOwner
    ? (deliveriesQuery.data?.deliveries ?? []).filter((delivery) =>
      delivery.purpose === "issue" && delivery.status === "pending" && delivery.email === deactivateOwner).length
    : 0;

  return (
    <Card className="min-w-0 max-w-full">
      <CardHeader>
        <CardTitle as="h3" className="text-base">API Keys</CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 space-y-5">
        {!isLoading && !error ? <ApiKeyInventorySummary items={keySummary} /> : null}

        {!isLoading && !error ? (
          <div className={cn("flex flex-wrap items-center justify-between gap-3 rounded-lg px-3 py-2", STATUS_PANEL_SHELL_CLASS)}>
            <div>
              <h3 id="api-key-inventory-heading" className="text-sm font-medium text-foreground">
                Key inventory
              </h3>
              <p className="text-xs text-muted-foreground">
                Scan keys first; open create or edit only when you need to mutate credentials.
              </p>
            </div>
            <Button
              ref={createTriggerRef}
              size="sm"
              className="min-h-11"
              variant={isCreateOpen ? "default" : "outline"}
              onClick={() => setIsCreateOpen((value) => !value)}
            >
              {isCreateOpen ? "Creating key" : "Create read key"}
            </Button>
          </div>
        ) : null}

        {isCreateOpen ? (
          <div className="space-y-3">
            <CreateApiKeyForm
              busyAction={createBusyAction}
              state={createState}
              onChange={(patch) => setCreateState((previous) => ({ ...previous, ...patch }))}
              onCreate={() => void runCreate("start")}
              onCreateEmail={() => void runCreate("start", "create-email")}
            />
            <AdminMutationFeedback
              execution={executions[CREATE_LANE]}
              onRetrySame={() => void runCreate("retry")}
              onStartNew={() => void runCreate("new")}
              newIntentLabel="Start new create intent"
            />
            <AdminMutationFeedback
              execution={executions[CREATE_EMAIL_LANE]}
              onRetrySame={() => void runCreate("retry", "create-email")}
              onStartNew={() => void runCreate("new", "create-email")}
              newIntentLabel="Start new pickup email intent"
              unknownGuidance={EMAIL_OUTCOME_GUIDANCE}
            />
          </div>
        ) : null}

        <AdminMutationReceipt receipt={receipt?.receipt ?? null} message={receipt?.message ?? null} />

        {errorMessage ? (
          <div
            role="alert"
            className={cn("rounded-lg border p-3 text-sm", SEVERITY_TONE_CLASS.danger.pill)}
          >
            {errorMessage}
          </div>
        ) : null}

        {isLoading ? (
          <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
            Loading API keys...
          </div>
        ) : null}
        {!isLoading && error ? (
          <div
            role="alert"
            className={cn("space-y-3 rounded-lg border p-3 text-sm", SEVERITY_TONE_CLASS.danger.pill)}
          >
            <p>{error.message}</p>
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              variant="outline"
              onClick={() => void refreshInventory()}
              disabled={isFetching}
              aria-busy={isFetching}
            >
              <RefreshCw className={isFetching ? "animate-spin" : ""} aria-hidden="true" />
              Retry API key inventory
            </Button>
          </div>
        ) : null}

        {!isLoading && !error ? (
          <div
            ref={inventoryWorkbenchRef}
            role="region"
            tabIndex={-1}
            aria-labelledby="api-key-inventory-heading"
            className="space-y-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ApiKeyInventoryControls
              query={inventoryQuery}
              expiryPreset={expiryPreset}
              options={filterOptions}
              onQueryChange={updateInventoryQuery}
              onExpiryPresetChange={changeExpiryPreset}
              onReset={resetInventoryView}
            />
            <ApiKeyTable
              keys={inventoryView.keys}
              nowSeconds={nowSeconds}
              busyKeyId={busyKeyId}
              selectedKeyId={selectedKeyId}
              emptyMessage={keys.length === 0 ? "No API keys created yet." : "No keys match the current view."}
              onSelect={selectKey}
              onDeactivate={(apiKey) => requestLifecycle("deactivate", apiKey, document.activeElement as HTMLElement)}
              onRotate={(apiKey) => requestLifecycle("rotate", apiKey, document.activeElement as HTMLElement)}
            />
            <ApiKeyInventoryPagination
              page={inventoryView.page}
              pageSize={inventoryView.pageSize}
              totalPages={inventoryView.totalPages}
              totalItems={inventoryView.totalItems}
              totalInventoryItems={inventoryView.totalInventoryItems}
              firstItemNumber={inventoryView.firstItemNumber}
              lastItemNumber={inventoryView.lastItemNumber}
              onPageChange={changeInventoryPage}
              onPageSizeChange={changeInventoryPageSize}
            />

            {selectedKey && selectedDraft ? (
              <section
                id={`api-key-detail-panel-${selectedKey.id}`}
                ref={detailPanelRef}
                tabIndex={-1}
                aria-labelledby={`api-key-detail-${selectedKey.id}`}
                className="min-w-0 space-y-3 border-t border-border pt-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <ApiKeyDetailEditor
                  apiKey={selectedKey}
                  draft={selectedDraft}
                  nowSeconds={nowSeconds}
                  isBusy={busyKeyId === selectedKey.id}
                  auditEntries={auditQuery.data?.entries ?? []}
                  auditError={auditQuery.error}
                  auditLoading={auditQuery.isLoading}
                  auditFetching={auditQuery.isFetching}
                  onDraftChange={updateSelectedDraft}
                  onSave={() => void runUpdate(selectedKey, selectedDraft, "start")}
                  onDeactivate={() =>
                    requestLifecycle("deactivate", selectedKey, document.activeElement as HTMLElement)
                  }
                  onRotate={() => requestLifecycle("rotate", selectedKey, document.activeElement as HTMLElement)}
                  onRotateEmail={() => requestLifecycle("rotate-email", selectedKey, document.activeElement as HTMLElement)}
                  onClose={closeKeyDetails}
                  onRetryAudit={() => void auditQuery.refetch()}
                />
                <AdminMutationFeedback
                  execution={executions[updateLane(selectedKey.id)]}
                  onRetrySame={() => void runUpdate(selectedKey, selectedDraft, "retry")}
                  onStartNew={() => void runUpdate(selectedKey, selectedDraft, "new")}
                  newIntentLabel="Start new update intent"
                />
              </section>
            ) : null}
          </div>
        ) : null}

        <DisclosurePanel
          variant="plain"
          open={deliveriesOpen}
          onToggle={(event) => setDeliveriesOpen(event.currentTarget.open)}
          className={cn("rounded-lg px-3", STATUS_PANEL_SHELL_CLASS)}
          summary="Email deliveries"
          summaryClassName="flex w-full items-center justify-between py-3 text-sm font-medium text-foreground"
          contentClassName="mt-0 space-y-2 pb-3"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">All redeemable pickups plus the latest 100 deliveries</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={deliveriesQuery.isFetching}
                onClick={() => void deliveriesQuery.refetch()}
              >
                Refresh deliveries
              </Button>
            </div>
            {deliveriesQuery.isLoading ? <p role="status" className="text-sm">Loading email deliveries…</p> : null}
            {deliveriesQuery.error ? <p role="alert" className="text-sm text-state-danger-strong">{deliveriesQuery.error.message}</p> : null}
            {deliveriesQuery.data?.deliveries.length === 0 ? (
              <p className="text-sm text-muted-foreground">No email deliveries yet.</p>
            ) : null}
            <ul className="divide-y divide-border/60">
              {deliveriesQuery.data?.deliveries.map((delivery) => {
                const execution = executions[`api-key:revoke-email:${delivery.id}`];
                const deliveryNowSeconds = deliveriesQuery.data?.generatedAt ?? nowSeconds;
                const revocable =
                  delivery.revokedAt == null && delivery.redeemedAt == null && delivery.expiresAt > deliveryNowSeconds;
                return (
                  <li key={delivery.id} className="space-y-2 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <p className="break-words text-sm font-medium">{delivery.keyName}</p>
                        <p className="break-words text-xs text-muted-foreground">
                          {delivery.email} · {delivery.purpose === "rotate" ? "Rotation" : "Issuance"} · {delivery.plan.replaceAll("_", " ")}
                          {" · Expires "}{formatStatusTimestamp(delivery.expiresAt)}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusPill className={cn("border", DELIVERY_STATUS_CLASS[delivery.status])}>
                          {delivery.status === "revoked" && delivery.revokeReason
                            ? `revoked · ${delivery.revokeReason}`
                            : delivery.status}
                        </StatusPill>
                        {revocable ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`Revoke delivery for ${delivery.keyName} to ${delivery.email}`}
                            disabled={execution?.requestInFlight || execution?.status === "unknown"}
                            onClick={() => void runDeliveryRevocation(delivery.id, "start")}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    {revocable || execution ? (
                      <AdminMutationFeedback
                        execution={execution}
                        onRetrySame={() => void runDeliveryRevocation(delivery.id, "retry")}
                        onStartNew={() => void runDeliveryRevocation(delivery.id, "new")}
                        newIntentLabel="Start new revoke intent"
                        unknownGuidance={EMAIL_OUTCOME_GUIDANCE}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
        </DisclosurePanel>

        <Dialog
          open={pendingLifecycle != null}
          onOpenChange={(open) => {
            if (!open && !pendingBusy) closeLifecycleDialog();
          }}
        >
          <DialogContent
            showCloseButton={!pendingBusy}
            onEscapeKeyDown={(event) => {
              if (pendingBusy) event.preventDefault();
            }}
            onInteractOutside={(event) => {
              if (pendingBusy) event.preventDefault();
            }}
          >
            {pendingLifecycle ? (
              <>
                <DialogHeader>
                  <DialogTitle>
                    {pendingLifecycle.action === "rotate-email" ? "Rotate API key via email"
                      : pendingLifecycle.action === "rotate" ? "Rotate API key" : "Deactivate API key"}
                  </DialogTitle>
                  <DialogDescription>
                    {pendingLifecycle.apiKey.name} · ID {pendingLifecycle.apiKey.id} ·{" "}
                    <span className="font-mono">{pendingLifecycle.apiKey.maskedToken}</span>
                  </DialogDescription>
                </DialogHeader>
                {pendingLifecycle.action === "rotate-email" ? (
                  <p className="text-sm text-muted-foreground">
                    Send a pickup code to {pendingLifecycle.apiKey.ownerEmail}. The current key keeps authenticating until
                    the holder redeems the code. It stops working within about 5 seconds after pickup.
                  </p>
                ) : (
                <dl className="grid gap-3 text-sm">
                  <div>
                    <dt className="font-medium text-foreground">Risk</dt>
                    <dd className="text-muted-foreground">
                      {pendingLifecycle.action === "rotate" ? "High" : "Moderate"} · live credential mutation
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Exact effect</dt>
                    <dd className="text-muted-foreground">
                      {pendingLifecycle.action === "rotate"
                        ? "Replaces the secret and prefix immediately. The current token stops authenticating; name, owner, tier, plan, limit, active state, and expiry are preserved."
                        : "Sets this key inactive immediately. Requests using its current token will be rejected; metadata and audit history remain."}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-foreground">Recovery</dt>
                    <dd className="text-muted-foreground">
                      {pendingLifecycle.action === "rotate"
                        ? "Save the one-time replacement token. If it is lost, rotate again; the token being replaced cannot be restored."
                        : "Set isActive=true through the audited API-key update endpoint, or create a replacement key if reactivation is inappropriate."}
                    </dd>
                  </div>
                </dl>
                )}
                {pendingIssuePickups > 0 ? (
                  <p className="text-sm text-state-warn-strong">
                    {pendingIssuePickups} pending issuance pickup{pendingIssuePickups === 1 ? "" : "s"} for{" "}
                    {pendingLifecycle.apiKey.ownerEmail} can still mint a new key after deactivation. Revoke pending
                    pickups under Email deliveries.
                  </p>
                ) : null}
                <AdminMutationFeedback
                  execution={pendingExecution}
                  onRetrySame={() => void runLifecycle("retry")}
                  onStartNew={() => void runLifecycle("new")}
                  newIntentLabel={pendingLifecycle.action === "rotate-email" ? "Start new rotation email intent" : `Start new ${pendingLifecycle.action} intent`}
                  unknownGuidance={pendingLifecycle.action === "rotate-email"
                    ? "The email may have been sent. Close this dialog and inspect Email deliveries before starting a new intent. You can reopen it and retry the same intent."
                    : undefined}
                />
                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={closeLifecycleDialog}
                    disabled={pendingBusy}
                  >
                    Cancel
                  </Button>
                  {pendingExecution?.status !== "failed" && pendingExecution?.status !== "unknown" ? (
                    <Button
                      type="button"
                      className="min-h-11"
                      variant={pendingLifecycle.action === "rotate" ? "destructive" : "default"}
                      disabled={pendingBusy}
                      aria-busy={pendingBusy}
                      onClick={() => void runLifecycle("start")}
                    >
                      {pendingBusy
                        ? "Working..."
                        : pendingLifecycle.action === "rotate-email" ? "Send rotation pickup"
                          : `Confirm ${pendingLifecycle.action} of ${pendingLifecycle.apiKey.name} (ID ${pendingLifecycle.apiKey.id})`}
                    </Button>
                  ) : null}
                </DialogFooter>
              </>
            ) : null}
          </DialogContent>
        </Dialog>

        {revealedToken ? (
          <TokenRevealDialog
            key={revealedToken.execution.intentId}
            revealedToken={{
              label: revealedToken.label,
              token: revealedToken.token,
              idempotencyKey: revealedToken.execution.idempotencyKey,
              idempotentReplay: revealedToken.execution.idempotentReplay,
              executionCertainty: revealedToken.execution.executionCertainty,
            }}
            onClose={closeTokenDialog}
          />
        ) : null}

        {tokenRecovery ? (
          <TokenUnavailableReplayDialog
            key={tokenRecovery.execution.intentId}
            label={tokenRecovery.label}
            apiKey={tokenRecovery.apiKey}
            recovery={tokenRecovery.recovery}
            idempotencyKey={tokenRecovery.execution.idempotencyKey}
            idempotentReplay={tokenRecovery.execution.idempotentReplay}
            executionCertainty={tokenRecovery.execution.executionCertainty}
            onRotate={rotateRecoveredKey}
            onClose={closeTokenRecovery}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
